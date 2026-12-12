import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { ensureOptimStreamBelowNormalPriority } from './FfmpegCpuBudget'

const MAX_DIAGNOSTIC_BYTES = 4 * 1024 * 1024
const PROCESS_TIME_LIMIT_MS = 30 * 60 * 1_000
const TERMINATION_TIME_LIMIT_MS = 5_000
let terminationFailure: OptimStreamTerminationError | undefined

export class OptimStreamTerminationError extends Error {
  constructor(cause: unknown) {
    super('Media process termination could not be confirmed; do not continue this run', { cause })
    this.name = 'OptimStreamTerminationError'
  }
}

export class MediaProcessExitError extends Error {
  constructor(readonly code: number | null, readonly signal: NodeJS.Signals | null, readonly stdout: string, readonly stderr: string,
    readonly invocation?: { binary: string; args: readonly string[]; cwd?: string; wallMs: number }) {
    super('Media process exited with ' + (signal ?? code) + (stderr ? ': ' + stderr : ''))
    this.name = 'MediaProcessExitError'
  }
}

/** Diagnostics indicating infrastructure failure, never candidate-local rejection evidence. */
export function hasMediaInfrastructureFailure(diagnostics: string): boolean {
  return /no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(diagnostics)
}

export function isMediaDecodeFailure(error: unknown): error is MediaProcessExitError {
  return error instanceof MediaProcessExitError && error.code !== null &&
    !hasMediaInfrastructureFailure(error.stderr) &&
    /invalid data found|error while decoding|error submitting a packet|corrupt(?:ed)? (?:frame|packet)|invalid nal unit|invalid frame/i.test(error.stderr)
}

type MediaProcessMonitoring = {
  onStdout?: (chunk: Buffer, heartbeat: () => void) => void
  inactivityTimeoutMs?: number
  stderrTailBytes?: number
  /** External tools that spawn ordinary children need a dedicated Unix process group. */
  processGroup?: boolean
}

/** Run a media child without a shell. For opted-in Unix groups, require both leader close and group disappearance. */
export function runOptimStreamMediaProcess(binary: string, args: readonly string[], signal?: AbortSignal, cwd?: string, monitoring: MediaProcessMonitoring = {}): Promise<{ stdout: string; stderr: string }> {
  if (terminationFailure) throw terminationFailure
  const { inactivityTimeoutMs, onStdout, stderrTailBytes, processGroup } = monitoring
  if (processGroup && process.platform === 'win32') throw new Error('External process-group supervision requires Unix; Windows Job Object qualification is pending')
  if (inactivityTimeoutMs !== undefined && (!onStdout || !Number.isSafeInteger(inactivityTimeoutMs) || inactivityTimeoutMs <= 0)) {
    throw new Error('An FFmpeg progress watchdog requires a positive interval and a progress reader')
  }
  const deadline = inactivityTimeoutMs === undefined ? AbortSignal.timeout(PROCESS_TIME_LIMIT_MS) : undefined
  const lifetime = signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline
  lifetime?.throwIfAborted()
  const startedAt = performance.now()
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd, windowsHide: true, detached: processGroup === true })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let bytes = 0
    let failure: { reason: unknown } | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let stderrTail = Buffer.alloc(0)
    let escalationTimer: ReturnType<typeof setTimeout> | undefined
    let groupPoll: ReturnType<typeof setInterval> | undefined
    let settled = false

    const cleanup = () => {
      clearTimeout(stopTimer)
      clearTimeout(idleTimer)
      clearTimeout(escalationTimer)
      clearInterval(groupPoll)
      abortListener?.[Symbol.dispose]()
    }
    const unconfirmed = (reason: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      terminationFailure = new OptimStreamTerminationError(reason)
      reject(terminationFailure)
    }
    // Negative PID addresses the isolated process group, not every process
    // on the host. ESRCH is the only affirmative absence receipt.
    const signalGroup = (signal: NodeJS.Signals | 0) => {
      if (!child.pid) return false
      try { process.kill(-child.pid, signal); return true }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
        unconfirmed(error)
        return true
      }
    }
    const stop = (reason: unknown) => {
      if (settled || stopTimer) return
      failure ??= { reason }
      clearTimeout(idleTimer)
      // The OS may not confirm process termination, e.g. a driver stall.
      // Never start another measurement or release scratch in that case.
      stopTimer = setTimeout(() => unconfirmed(reason), TERMINATION_TIME_LIMIT_MS)
      if (processGroup) {
        // Allow the launcher to reap descendants before hard escalation.
        escalationTimer = setTimeout(() => signalGroup('SIGKILL'), TERMINATION_TIME_LIMIT_MS / 2)
        signalGroup('SIGTERM')
      } else child.kill('SIGKILL')
    }
    if (child.pid !== undefined) void ensureOptimStreamBelowNormalPriority(child.pid).catch(error => {
      if (!settled) stop(error)
    })
    const abortListener = lifetime && addAbortListener(lifetime, () => stop(lifetime.reason === deadline?.reason
      ? new DOMException('Media process exceeded its 30-minute hard limit', 'TimeoutError') : lifetime.reason))
    const heartbeat = () => {
      if (failure || inactivityTimeoutMs === undefined) return
      if (idleTimer) idleTimer.refresh()
      else idleTimer = setTimeout(() => stop(new Error('FFmpeg stopped advancing its output timeline')), inactivityTimeoutMs)
    }
    heartbeat()
    const collect = (stream: Buffer[]) => (chunk: Buffer) => {
      if (failure) return
      bytes += chunk.length
      if (bytes > MAX_DIAGNOSTIC_BYTES) stop(new Error('Media process diagnostics exceeded 4 MiB'))
      else stream.push(chunk)
    }
    child.stdout.on('data', onStdout ? (chunk: Buffer) => {
      if (failure) return
      try { onStdout(chunk, heartbeat) }
      catch (error) { stop(error) }
    } : collect(stdout))
    child.stderr.on('data', stderrTailBytes === undefined ? collect(stderr) : (chunk: Buffer) => {
      if (!failure) stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-stderrTailBytes)
    })
    child.once('error', error => {
      // On failed spawn there is no live process. After kill, keep waiting for close.
      failure ??= { reason: error }
    })
    child.once('close', (code, exitSignal) => {
      if (settled) return
      const finish = () => {
        if (settled) return
        settled = true
        cleanup()
        if (failure) { reject(failure.reason); return }
        const output = { stdout: Buffer.concat(stdout).toString(), stderr: (stderrTailBytes === undefined ? Buffer.concat(stderr) : stderrTail).toString() }
        if (code === 0) resolve(output)
        else reject(new MediaProcessExitError(code, exitSignal, output.stdout, output.stderr,
          { binary, args: [...args], cwd, wallMs: performance.now() - startedAt }))
      }
      if (!processGroup || !signalGroup(0)) { finish(); return }
      if (settled) return
      // A leader that exits while its group remains is not successful.
      stop(new Error('External media launcher exited with descendants still running'))
      if (!settled) groupPoll = setInterval(() => {
        if (!signalGroup(0)) finish()
      }, 25)
    })
  })
}
