import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FfmpegFullFileEncoder, type FullFileEncodingProgress } from '@main/services/transcoding/FullFileEncoder'
import { buildMeasuredCandidateArgs, ChildProcessMeasurementRunner, MeasuredOptimizationService, createMeasurementReferenceCache } from '@main/services/MeasuredOptimizationService'

const toolsAvailable = ['ffmpeg', 'ffprobe'].every(binary => spawnSync(binary, ['-version'], { stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }).status === 0)

function run(binary: string, args: string[]): string {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  return result.stdout + result.stderr
}

function decodedTimestamps(filePath: string): number[] {
  return run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', filePath,
  ]).split(/\r?\n/).filter(line => line.trim()).map(line => Number(line.split(',')[0]))
}

describe.skipIf(!toolsAvailable)('direct-source measured video sampling (real FFmpeg)', () => {
  it('stops a live FFmpeg probe at its deadline instead of returning a score', async () => {
    const signal = AbortSignal.timeout(750)
    const runner = new ChildProcessMeasurementRunner()
    await expect(runner.run('ffmpeg', [
      '-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=96x72:rate=12', '-f', 'null', '-',
    ], signal)).rejects.toMatchObject({ name: 'TimeoutError' })
    await expect(runner.run('ffmpeg', ['-version'], AbortSignal.timeout(5_000))).resolves.toMatch(/^ffmpeg version/)
  })

  it('drives desktop encode progress from real FFmpeg and observes cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'totality-desktop-process-'))
    try {
      const encoder = new FfmpegFullFileEncoder()
      const progress: FullFileEncodingProgress[] = []
      const encode = (duration: string, signal: AbortSignal) => encoder.encode({
        binary: 'ffmpeg', inputPath: '-', outputPath: join(dir, 'output.mkv'), outputMode: 'reserved',
        template: ['-y', '-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=96x72:rate=12',
          '-t', duration, '-c:v', 'ffv1', '<output>'], durationMs: Number(duration) * 1000,
        onProgress: entry => progress.push(entry), signal,
      })
      await expect(encode('1', AbortSignal.timeout(6_000))).resolves.toBe(true)
      expect(progress.some(entry => entry.status === 'encoding' && entry.percent > 0)).toBe(true)
      await expect(encode('60', AbortSignal.timeout(800))).resolves.toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves the final frame of a 30-second 23.976 fps window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'totality-sample-boundary-'))
    try {
      const source = join(dir, 'source.mkv')
      const output = join(dir, 'sample.mkv')
      run('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi',
        '-i', 'testsrc2=size=96x72:rate=24000/1001:duration=40',
        '-c:v', 'mpeg4', '-q:v', '4', source,
      ])
      const window = { startSeconds: 8.0176, durationSeconds: 30 }
      run('ffmpeg', buildMeasuredCandidateArgs([
        '-y', '-v', 'error', '-i', '<input>', '-fps_mode', 'passthrough',
        '-c:v', 'mpeg4', '-q:v', '4', '<output>',
      ], source, output, window))
      const reference = run('ffmpeg', [
        '-hide_banner', '-nostats', '-v', 'info',
        '-ss', String(window.startSeconds), '-i', source,
        '-map', '0:v:0', '-vf', 'trim=duration=30,setpts=PTS-STARTPTS,showinfo',
        '-fps_mode', 'passthrough', '-t', '30', '-an', '-sn', '-f', 'null', '-',
      ])
      const expectedFrames = reference.split(/\r?\n/)
        .filter(line => /showinfo/.test(line) && /n:\s*\d+\s+pts:/.test(line)).length
      expect(expectedFrames).toBe(720)
      expect(decodedTimestamps(output)).toHaveLength(expectedFrames)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90000)

  it.each([false, true])('preserves non-keyframe B-frame windows and VFR=%s', vfr => {
    const dir = mkdtempSync(join(tmpdir(), 'totality-direct-source-'))
    try {
      const input = join(dir, 'source.mkv')
      const candidate = join(dir, 'candidate.mkv')
      run('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=24000/1001:duration=5',
        '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=5',
        ...(vfr ? ['-vf', 'select=not(eq(mod(n\\,7)\\,0))'] : []),
        '-fps_mode', 'passthrough', '-enc_time_base:v:0', '1:24000',
        '-c:v', 'mpeg4', '-bf', '2', '-g', '24', '-q:v', '4',
        '-c:a', 'aac', '-shortest', input,
      ])
      const window = { startSeconds: 0.73, durationSeconds: 1.7 }
      run('ffmpeg', buildMeasuredCandidateArgs([
        '-y', '-v', 'error', '-i', '<input>', '-fps_mode', 'passthrough',
        '-map', '0:v:0', '-map', '0:a:0',
        '-c:v', 'ffv1', '-threads', '1', '-c:a', 'copy', '<output>',
      ], input, candidate, window))
      const reference = run('ffmpeg', [
        '-hide_banner', '-nostats', '-v', 'info',
        '-ss', String(window.startSeconds), '-i', input,
        '-map', '0:v:0', '-vf', `trim=duration=${window.durationSeconds},setpts=PTS-STARTPTS,showinfo`,
        '-fps_mode', 'passthrough', '-t', String(window.durationSeconds), '-an', '-sn', '-f', 'null', '-',
      ])
      const expected = reference.split(/\r?\n/)
        .filter(line => /showinfo/.test(line) && /n:\s*\d+\s+pts:/.test(line))
        .map(line => Number(line.match(/\bpts_time:\s*([^\s]+)/)?.[1]))
      const actual = decodedTimestamps(candidate)
      expect(expected.length).toBeGreaterThan(20)
      expect(actual.length).toBe(expected.length)
      expect(run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', candidate]).trim()).toBe('')
      for (let index = 0; index < expected.length; index++) {
        expect(Math.abs((expected[index] - expected[0]) - (actual[index] - actual[0]))).toBeLessThanOrEqual(0.002)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90000)
})

describe.skipIf(!toolsAvailable)('verified lossless scoring reference reuse', () => {
  it.each(['yuv420p', 'yuv420p10le'] as const)('reuses the exact native frames for %s VFR sources', async pixelFormat => {
    const directory = mkdtempSync(join(tmpdir(), 'optimstream-reference-'))
    const cache = createMeasurementReferenceCache(directory)
    const source = join(directory, 'source.mkv')
    const runner = new ChildProcessMeasurementRunner()
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, runner)
    try {
      run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=24000/1001:duration=5',
        '-vf', 'select=not(eq(mod(n\\,7)\\,0)),format=' + pixelFormat + ',setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709', '-fps_mode', 'passthrough',
        '-c:v', 'ffv1', '-threads', '1', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', source])
      const window = { startSeconds: .73, durationSeconds: 1.7 }
      const expected = await service['inspectWindow']('ffmpeg', source, window)
      const file = await cache.get('exact-window', target => service.prepareVerifiedReferenceClip('ffmpeg', source, target, window, expected))
      expect(file).toBeTruthy()
      expect(await cache.get('exact-window', async () => { throw new Error('duplicate decode') })).toBe(file)
      expect(await service.prepareVerifiedReferenceClip('ffmpeg', source, join(directory, 'wrong.mkv'), window,
        { ...expected, frames: expected.frames + 1 })).toBe(false)
    } finally {
      await cache.dispose()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 120_000)
})
