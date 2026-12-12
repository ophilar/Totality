import { execFile } from 'node:child_process'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

export const OPTIMSTREAM_MAX_CPU_THREADS = 8

const executeFile = promisify(execFile)
let windowsAffinity: Promise<number | undefined> | undefined

function windowsPowerShellPath(): string {
  const root = process.env.SystemRoot
  if (!root || !path.isAbsolute(root)) throw new Error('Missing Windows system directory for OptimStream priority')
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function windowsBelowNormalPriorityCommand(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid Windows media process id')
  return [
    "$ErrorActionPreference = 'Stop'",
    `$process = [Diagnostics.Process]::GetProcessById(${pid})`,
    '$process.PriorityClass = [Diagnostics.ProcessPriorityClass]::BelowNormal',
    "if ($process.PriorityClass -ne [Diagnostics.ProcessPriorityClass]::BelowNormal) { throw 'Windows refused BelowNormal priority' }",
  ].join('; ')
}

/** Apply the shared Windows priority policy to every live FFmpeg process. */
export async function ensureOptimStreamBelowNormalPriority(pid: number): Promise<void> {
  if (process.platform !== 'win32') return
  await executeFile(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', windowsBelowNormalPriorityCommand(pid)], {
    windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
  })
}

/** Limit this Windows optimizer host before spawning any of its media children. */
export function ensureOptimStreamWindowsAffinity(): Promise<number | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined)
  if (!windowsAffinity) windowsAffinity = (async () => {
    const shell = windowsPowerShellPath()
    const command = [
      "$ErrorActionPreference = 'Stop'",
      `$parent = [Diagnostics.Process]::GetProcessById(${process.pid})`,
      '$allowed = $parent.ProcessorAffinity.ToInt64()',
      '$mask = [long]0; $count = 0',
      `for ($i = 0; $i -lt 64 -and $count -lt ${OPTIMSTREAM_MAX_CPU_THREADS}; $i++) {
        $bit = [long]1 -shl $i
        if (($allowed -band $bit) -ne 0) { $mask = $mask -bor $bit; $count++ }
      }`,
      "if ($count -eq 0) { throw 'Windows did not expose an available logical CPU' }",
      '$parent.ProcessorAffinity = [IntPtr]$mask',
      "if ($parent.ProcessorAffinity.ToInt64() -ne $mask) { throw 'Windows refused the logical CPU limit' }",
      '[Console]::WriteLine($count)',
    ].join('; ')
    const { stdout } = await executeFile(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
    })
    const count = Number(stdout.trim())
    if (!Number.isInteger(count) || count <= 0 || count > OPTIMSTREAM_MAX_CPU_THREADS) {
      throw new Error('Windows did not report a valid OptimStream logical CPU limit')
    }
    return count
  })().catch(error => {
    windowsAffinity = undefined
    throw new Error('Cannot verify the Windows CPU limit for OptimStream', { cause: error })
  })
  return windowsAffinity
}

/** Bound codec/filter threading in addition to the Windows host limit. */
export function withOptimStreamCpuBudget(args: readonly string[], available = availableParallelism()): string[] {
  const budget = Math.max(1, Math.min(OPTIMSTREAM_MAX_CPU_THREADS, available))
  const result: string[] = ['-cpucount', String(budget)]
  const threadOptions = /^-(?:threads(?::[^ ]+)?|filter_threads|filter_complex_threads)$/
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-cpucount') { i++; continue }
    if (threadOptions.test(arg)) {
      const requested = Number(args[++i])
      if (!Number.isInteger(requested) || requested < 0) throw new Error('Invalid FFmpeg thread count')
      result.push(arg, String(requested === 0 ? budget : Math.min(requested, budget)))
    } else {
      result.push(arg)
    }
  }
  if (args.includes('-i')) {
    for (const flag of ['-filter_threads', '-filter_complex_threads']) {
      if (!result.includes(flag)) result.splice(2, 0, flag, String(budget))
    }
  }
  return result
}

/** One x265 parameter argument. Do not overwrite colorimetry or other user evidence. */
export function withSingleThreadX265Pool(args: readonly string[]): string[] {
  const result = [...args]
  if (!result.includes('libx265')) return result
  const flag = result.lastIndexOf('-x265-params')
  if (flag < 0) {
    result.splice(-1, 0, '-x265-params', 'pools=1:frame-threads=1')
  } else {
    const current = result[flag + 1].split(':').filter(param => !/^(?:pools|frame-threads)=/.test(param))
    result[flag + 1] = [...current, 'pools=1', 'frame-threads=1'].join(':')
  }
  return result
}
