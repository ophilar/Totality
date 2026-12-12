import { describe, expect, it } from 'vitest'
import { windowsBelowNormalPriorityCommand, withOptimStreamCpuBudget, withSingleThreadX265Pool } from '@main/services/transcoding/FfmpegCpuBudget'

describe('OptimStream FFmpeg CPU budget', () => {
  it('caps explicit, automatic and default pools without moving input/output arguments', () => {
    expect(withOptimStreamCpuBudget(['-cpucount', '64', '-threads', '1', '-i', 'a.mkv', '-threads:v', '0', '-filter_threads', '24', 'out.mkv'], 32))
      .toEqual(['-cpucount', '8', '-filter_complex_threads', '8', '-threads', '1', '-i', 'a.mkv', '-threads:v', '8', '-filter_threads', '8', 'out.mkv'])
  })
  it('assigns the shared BelowNormal Windows priority without changing FFmpeg arguments', () => {
    expect(windowsBelowNormalPriorityCommand(1234)).toContain('PriorityClass]::BelowNormal')
    expect(() => windowsBelowNormalPriorityCommand(0)).toThrow('Invalid Windows media process id')
  })
  it('respects a smaller host allowance and rejects malformed input', () => {
    expect(withOptimStreamCpuBudget(['-threads', '12', '-i', 'a', '-f', 'null', '-'], 4))
      .toEqual(['-cpucount', '4', '-filter_complex_threads', '4', '-filter_threads', '4', '-threads', '4', '-i', 'a', '-f', 'null', '-'])
    expect(() => withOptimStreamCpuBudget(['-threads', 'bad'], 4)).toThrow('Invalid FFmpeg thread count')
  })
  it('retains the x265 HDR tuple and does not create an overriding parameter group', () => {
    expect(withSingleThreadX265Pool(['-c:v', 'libx265', '-x265-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:pools=8', 'out.mkv']))
      .toEqual(['-c:v', 'libx265', '-x265-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:pools=1:frame-threads=1', 'out.mkv'])
  })
})
