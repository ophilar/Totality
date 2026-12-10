import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { FfmpegFullFileEncoder, type FullFileEncodingProgress } from '@main/services/transcoding/FullFileEncoder'
import { ChildProcessMeasurementRunner } from '@main/services/MeasuredOptimizationService'

describe('full-file staging adapter', () => {
  it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('encodes reserved and new stages, reports progress, and preserves existing files', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'optimstream-full-file-'))
    try {
      const source = path.join(directory, 'source.mkv')
      const reserved = path.join(directory, 'reserved.mkv')
      const fresh = path.join(directory, 'fresh.mkv')
      const collision = path.join(directory, 'collision.mkv')
      const runner = new ChildProcessMeasurementRunner()
      await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=12',
        '-t', '2', '-c:v', 'ffv1', '-threads', '1', source])
      await writeFile(reserved, '', { flag: 'wx' })
      await writeFile(collision, 'existing output', { flag: 'wx' })
      const template = ['-y', '-v', 'error', '-i', '<input>', '-map', '0:v:0', '-c:v', 'libx265',
        '-preset', 'ultrafast', '-crf', '24', '-threads', '1', '<output>']
      const backend = new FfmpegFullFileEncoder()
      const progress: FullFileEncodingProgress[] = []
      const request = { binary: 'ffmpeg', inputPath: source, template, durationMs: 2000,
        signal: AbortSignal.timeout(60_000), onProgress: (value: FullFileEncodingProgress) => progress.push(value) }
      expect(await backend.encode({ ...request, outputPath: reserved, outputMode: 'reserved' })).toBe(true)
      expect(await backend.encode({ ...request, outputPath: fresh, outputMode: 'new',
        inputArgs: ['-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm'] })).toBe(true)
      for (const output of [reserved, fresh]) {
        expect((await stat(output)).size).toBeGreaterThan(0)
        await runner.run('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-map', '0:v:0', '-f', 'null', '-'])
      }
      expect(progress.length).toBeGreaterThan(0)
      expect(progress.every(value => value.status === 'encoding' && value.percent <= 99.9)).toBe(true)
      await expect(backend.encode({ ...request, outputPath: collision, outputMode: 'new' })).rejects.toThrow('FFmpeg process failed')
      expect(await readFile(collision, 'utf8')).toBe('existing output')
      expect((await stat(source)).size).toBeGreaterThan(0)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 120_000)
})
