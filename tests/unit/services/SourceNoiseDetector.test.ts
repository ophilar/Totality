import { describe, expect, it, vi } from 'vitest'
import { detectSourceNoise, parseSourceNoiseMetadata, parseLibaomNoiseUpdates } from '@main/services/SourceNoiseDetector'
import { MediaProcessExitError, runOptimStreamMediaProcess } from '@main/services/transcoding/OptimStreamMediaProcess'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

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
      failure: { startMs: 5000, exitCode: 1, detail: "No such filter: 'bitplanenoise'" },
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

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('reads native metadata from clean and noisy lossless clips at both depths', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'optimstream-noise-panel-'))
  const runner = { async run(binary: string, args: string[], signal?: AbortSignal) {
    const { stdout, stderr } = await runOptimStreamMediaProcess(binary, args, signal)
    return stdout + stderr
  } }
  try {
    for (const depth of [8, 10] as const) {
      const pixelFormat = depth === 8 ? 'yuv420p' : 'yuv420p10le'
      for (const generator of ['color=c=gray:size=128x128:rate=24', 'testsrc2=size=128x128:rate=24']) {
        const scores: number[] = []
        for (const noisy of [false, true]) {
          const file = path.join(directory, 'clip.mkv')
          await runner.run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
            generator + (noisy ? ',noise=alls=12:allf=t+u' : ''),
            '-t', '3', '-pix_fmt', pixelFormat, '-c:v', 'ffv1', file])
          const result = await detectSourceNoise(runner, 'ffmpeg', file, {
            width: 128, height: 128, durationMs: 3000, index: 0, pixelFormat,
          })
          expect(result.status, JSON.stringify(result)).toBe('complete')
          const frames = result.windows.flatMap(window => window.frames)
          expect(frames).toHaveLength(12)
          // 10-bit control is an 8-bit test pattern expanded losslessly, so
          // compare its corresponding bit plane, not the padded low bits.
          scores.push(frames.reduce((sum, frame) => sum + frame.y[depth - 8], 0) / frames.length)
        }
        expect(scores[1]).toBeGreaterThan(scores[0])
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 120_000)

it('requires complete upstream update evidence, including flat-block counts, not just a table', () => {
  const output = (statuses: number[]) => statuses.map(status =>
    'Num flat blocks 12\nUpdating noise model...\nDone noise model update, status = ' + status).join('\n')
  expect(parseLibaomNoiseUpdates(output([0, 3, 0, 0]), 4)).toEqual({
    complete: true, updateStatuses: [0, 3, 0, 0], flatBlocks: [12, 12, 12, 12],
  })
  for (const statuses of [[0], [0, 2, 0, 0], [0, 4, 0, 0]]) expect(parseLibaomNoiseUpdates(output(statuses), 4).complete).toBe(false)
  expect(parseLibaomNoiseUpdates('', 4).complete).toBe(false)
})

it('uses the shared measurement window and first-video mapping without inventing an absolute stream index', async () => {
  const run = vi.fn(async (_binary: string, _args: string[], _signal?: AbortSignal) => metadata(8, 4))
  const video = { width: 128, height: 128, durationMs: 10000, pixelFormat: 'yuv420p' }
  const result = await detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', video, undefined, undefined,
    { startsMs: [734, 5125], primaryVideo: true })
  expect(result.status).toBe('complete')
  expect(result.windows.map(window => window.startMs)).toEqual([734, 5125])
  expect(run.mock.calls.map(([, args]) => args[args.indexOf('-ss') + 1])).toEqual(['0.734', '5.125'])
  expect(run.mock.calls.every(([, args]) => args[args.indexOf('-map') + 1] === '0:v:0')).toBe(true)
  await expect(detectSourceNoise({ run }, 'ffmpeg', 'movie.mkv', video, undefined, undefined,
    { startsMs: [10000], primaryVideo: true })).rejects.toThrow('Invalid source noise sampling plan')
})
