import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'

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
  constructor(readonly code: number | null, readonly signal: NodeJS.Signals | null, readonly stdout: string, readonly stderr: string) {
    super('Media process exited with ' + (signal ?? code) + (stderr ? ': ' + stderr : ''))
    this.name = 'MediaProcessExitError'
  }
}

export function isMediaDecodeFailure(error: unknown): error is MediaProcessExitError {
  return error instanceof MediaProcessExitError && error.code !== null &&
    !/no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(error.stderr) &&
    /invalid data found|error while decoding|error submitting a packet|corrupt(?:ed)? (?:frame|packet)|invalid nal unit|invalid frame/i.test(error.stderr)
}

type MediaProcessMonitoring = {
  onStdout?: (chunk: Buffer, heartbeat: () => void) => void
  inactivityTimeoutMs?: number
  stderrTailBytes?: number
}

/** Run a direct media child, with no shell or interactive stdin. Do not release its files before close. */
export function runOptimStreamMediaProcess(binary: string, args: readonly string[], signal?: AbortSignal, cwd?: string, monitoring: MediaProcessMonitoring = {}): Promise<{ stdout: string; stderr: string }> {
  if (terminationFailure) throw terminationFailure
  const { inactivityTimeoutMs, onStdout, stderrTailBytes } = monitoring
  if (inactivityTimeoutMs !== undefined && (!onStdout || !Number.isSafeInteger(inactivityTimeoutMs) || inactivityTimeoutMs <= 0)) {
    throw new Error('An FFmpeg progress watchdog requires a positive interval and a progress reader')
  }
  const deadline = inactivityTimeoutMs === undefined ? AbortSignal.timeout(PROCESS_TIME_LIMIT_MS) : undefined
  const lifetime = signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline
  lifetime?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd, windowsHide: true })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let bytes = 0
    let failure: { reason: unknown } | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let stderrTail = Buffer.alloc(0)

    const stop = (reason: unknown) => {
      if (failure) return
      failure = { reason }
      clearTimeout(idleTimer)
      // The OS may not return an exit notification, e.g. a driver or filesystem stall.
      // That case is a fatal infrastructure error, not a candidate rejection or a retry.
      stopTimer = setTimeout(() => {
        abortListener?.[Symbol.dispose]()
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
        terminationFailure = new OptimStreamTerminationError(reason)
        reject(terminationFailure)
      }, TERMINATION_TIME_LIMIT_MS)
      child.kill('SIGKILL')
    }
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
      clearTimeout(stopTimer)
      clearTimeout(idleTimer)
      abortListener?.[Symbol.dispose]()
      if (failure) { reject(failure.reason); return }
      const output = { stdout: Buffer.concat(stdout).toString(), stderr: (stderrTailBytes === undefined ? Buffer.concat(stderr) : stderrTail).toString() }
      if (code === 0) resolve(output)
      else reject(new MediaProcessExitError(code, exitSignal, output.stdout, output.stderr))
    })
  })
}
