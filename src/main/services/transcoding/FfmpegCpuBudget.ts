import { availableParallelism } from 'node:os'

export const OPTIMSTREAM_MAX_CPU_THREADS = 8

/** A codec-level budget; the Windows diagnostic launcher additionally restricts affinity. */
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
