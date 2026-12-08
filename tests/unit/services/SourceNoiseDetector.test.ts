import { describe, expect, it, vi } from 'vitest'
import { detectSourceNoise, parseSourceNoiseMetadata } from '@main/services/SourceNoiseDetector'
import { MediaProcessExitError } from '@main/services/transcoding/OptimStreamMediaProcess'

function metadata(depth: 8 | 10, count = 2) {
  return Array.from({ length: count }, (_, frame) => [
    `frame:${frame} pts:${frame} pts_time:${frame / 24}`,
    ...Array.from({ length: depth }, (_, i) => [0, 1, 2].map(plane =>
      `lavfi.bitplanenoise.${plane}.${i + 1}=${plane === 0 ? '0.750000' : '0.000000'}`).join('\n')),
  ].join('\n')).join('\n')
}

describe('native FFmpeg source noise adapter', () => {
  it.each([8, 10] as const)('preserves every native %s-bit luma and chroma score', depth => {
    const frames = parseSourceNoiseMetadata(metadata(depth), depth)
    expect(frames).toHaveLength(2)
    expect(frames?.[0]).toEqual({ frame: 0, y: Array(depth).fill(0.75), u: Array(depth).fill(0), v: Array(depth).fill(0) })
  })
  it('rejects missing, duplicate, out-of-range and malformed evidence', () => {
    const valid = metadata(8)
    expect(parseSourceNoiseMetadata('', 8)).toBeUndefined()
    expect(parseSourceNoiseMetadata(valid.replace('lavfi.bitplanenoise.0.1=0.750000\n', ''), 8)).toBeUndefined()
    expect(parseSourceNoiseMetadata(valid + '\nlavfi.bitplanenoise.0.1=0.750000', 8)).toBeUndefined()
    expect(parseSourceNoiseMetadata(valid.replace('0.750000', '1.750000'), 8)).toBeUndefined()
    expect(parseSourceNoiseMetadata(valid.replace('0.750000', 'NaN'), 8)).toBeUndefined()
    expect(parseSourceNoiseMetadata(metadata(8, 5), 8)).toBeUndefined()
  })
  const video = { width: 1920, height: 1080, durationMs: 10000, pixelFormat: 'yuv420p10le', index: 2 }
  it('uses the installed FFmpeg, native format, exact stream, and bounded full-frame samples', async () => {
    const run = vi.fn(async (_binary: string, _args: string[], _signal?: AbortSignal) => metadata(10, 4))
    const result = await detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', video)
    expect(result).toMatchObject({ estimator: 'ffmpeg-bitplanenoise', bitDepth: 10, status: 'complete' })
    expect(result.windows.map(window => window.startMs)).toEqual([1000, 5000, 9000])
    expect(run).toHaveBeenCalledTimes(3)
    for (const [binary, args] of run.mock.calls) {
      expect(binary).toBe('ffmpeg')
      expect(args).toContain('-noauto_conversion_filters')
      expect(args[args.indexOf('-map') + 1]).toBe('0:2')
      expect(args[args.indexOf('-vf') + 1]).toContain('format=pix_fmts=yuv420p10le')
      expect(args[args.indexOf('-vf') + 1]).toContain('bitplanenoise=bitplane=10:filter=0')
      expect(args.slice(-3)).toEqual(['-f', 'null', '-'])
    }
  })
  it('retains observed windows and reports missing native filter explicitly', async () => {
    const run = vi.fn().mockResolvedValueOnce(metadata(10)).mockRejectedValueOnce(
      new MediaProcessExitError(1, null, '', "No such filter: 'bitplanenoise'"))
    expect(await detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', video)).toMatchObject({
      status: 'partial', reason: 'ffmpeg-bitplanenoise-unavailable', windows: [{ startMs: 1000 }],
    })
  })
  it('propagates cancellation without attempting a diagnostic', async () => {
    const run = vi.fn()
    const controller = new AbortController()
    controller.abort()
    await expect(detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', video, controller.signal)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
  it('reports unsupported formats without conversion or custom fallback', async () => {
    const run = vi.fn()
    expect(await detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', { ...video, pixelFormat: 'rgb24' })).toMatchObject({
      status: 'unavailable', reason: 'unsupported-native-pixel-format',
    })
    expect(run).not.toHaveBeenCalled()
  })
})

it('distinguishes short native windows from complete sampling', async () => {
  const run = vi.fn(async () => metadata(8, 2))
  const result = await detectSourceNoise({ run }, 'ffmpeg', 'short.mkv', {
    width: 128, height: 128, durationMs: 1000, pixelFormat: 'yuv420p', index: 0,
  })
  expect(result).toMatchObject({ status: 'partial', reason: 'short-native-noise-window' })
  expect(result.windows).toHaveLength(3)
})
