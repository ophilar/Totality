import { describe, expect, it } from 'vitest'
import { parseFfmpegFilterNames, requireFfmpegFilters } from '../../../src/main/services/transcoding/FfmpegFilterCapabilities'

describe('FFmpeg filter capabilities', () => {
  it('parses available filter names from FFmpeg output', () => {
    expect(parseFfmpegFilterNames(`Filters:\n T.. = Timeline support\n ... scale V->V Scale the input video\n ..C zscale V->V Scale and convert video\n .. libvmaf VV->V Calculate VMAF\n .. libplacebo N->V Apply GPU filters\n`)).toEqual(['scale', 'zscale', 'libvmaf', 'libplacebo'])
  })

  it('reports required filters absent from the selected FFmpeg build', () => {
    expect(() => requireFfmpegFilters('Filters:\n ... scale V->V Scale video', ['libvmaf', 'libplacebo']))
      .toThrow('FFmpeg is missing required filters: libvmaf, libplacebo')
  })
})

it('records the complete native build and checks an explicitly required release', async () => {
  const { ffmpegVersionEvidence } = await import('@main/services/transcoding/FfmpegFilterCapabilities')
  expect(ffmpegVersionEvidence('ffmpeg version 9.1.2-full_build Copyright', '9.1')).toBe('9.1.2-full_build')
  expect(ffmpegVersionEvidence('ffmpeg version 9.1 Copyright', '9.1')).toBe('9.1')
  expect(() => ffmpegVersionEvidence('ffmpeg version 7.1.5 Copyright', '9.1')).toThrow('Required FFmpeg 9.1')
  expect(() => ffmpegVersionEvidence('ffmpeg version 9.10 Copyright', '9.1')).toThrow('Required FFmpeg 9.1')
  expect(() => ffmpegVersionEvidence('ffmpeg version N-123456 Copyright', '9.1')).toThrow('Required FFmpeg 9.1')
})
