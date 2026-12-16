import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { FfmpegFullFileEncoder, type FullFileEncodingProgress } from '@main/services/transcoding/FullFileEncoder'
import { ChildProcessMeasurementRunner, MeasuredOptimizationService } from '@main/services/MeasuredOptimizationService'
import { TranscodeCommandFactory } from '@main/services/transcoding/TranscodeCommandFactory'
import { parseFFprobeOutput, type FFprobeOutput } from '@main/services/utils/ffprobeParser'
import { runOptimStreamMediaProcess } from '@main/services/transcoding/OptimStreamMediaProcess'
import { resolveOptimizationMetricBasis } from '@main/services/OptimizationMetricBasis'
import { applyPacketMetricsToAnalysis, scanFFprobePacketMetrics } from '@main/services/utils/ffprobePacketScanner'
import { verifyCompletedOutputMetadata, verifyCompletedOutputStreams } from '@main/services/transcoding/VerifyPlannedStreams'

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

  it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('preserves decoded SDR color tags through a short full-file 10-bit export and assessment', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'optimstream-sdr-export-'))
    try {
      const source = path.join(directory, 'source.mkv')
      const output = path.join(directory, 'output.mkv')
      const signal = AbortSignal.timeout(120_000)
      const runner = new ChildProcessMeasurementRunner()
      await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
        '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', source], signal)
      const probe = async (file: string) => JSON.parse((await runOptimStreamMediaProcess('ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], signal)).stdout) as FFprobeOutput
      const sourceAnalysis = parseFFprobeOutput(source, await probe(source))
      const options = { encoder: 'x265', targetCodec: 'hevc', preset: 'medium', crf: 24,
        measuredBitDepth: 10, optimizationMode: 'transcode', useGpu: false } as const
      const template = TranscodeCommandFactory.buildMeasuredCandidateTemplate(options, sourceAnalysis, '.mkv')
      expect(await new FfmpegFullFileEncoder().encode({ binary: 'ffmpeg', inputPath: source, outputPath: output,
        template, outputMode: 'new', durationMs: sourceAnalysis.durationMs, signal })).toBe(true)
      const outputAnalysis = parseFFprobeOutput(output, await probe(output))
      const complete = async (file: string, analysis: ReturnType<typeof parseFFprobeOutput>) =>
        applyPacketMetricsToAnalysis(analysis, await scanFFprobePacketMetrics('ffprobe', file, { signal }))
      const timingAnalysis = await complete(source, sourceAnalysis)
      const completedOutput = await complete(output, outputAnalysis)
      const streamPolicy = { sourceAnalysis, timingAnalysis, outputAnalysis: completedOutput,
        options, params: { encoder: 'x265', expectedAudioCount: 0, expectedSubtitleCount: 0 } }
      const verified = await verifyCompletedOutputStreams({ ...streamPolicy,
        runner, binary: 'ffmpeg', outputPath: output, signal })
      expect(verifyCompletedOutputMetadata(streamPolicy)).toEqual(verified)
      expect(verified.sourceVideoDurationMs).toBeGreaterThan(1900)
      const truncated = path.join(directory, 'truncated.mkv')
      await runner.run('ffmpeg', ['-v', 'error', '-i', output, '-t', '1', '-c', 'copy', truncated], signal)
      const truncatedAnalysis = await complete(truncated, parseFFprobeOutput(truncated, await probe(truncated)))
      expect(() => verifyCompletedOutputMetadata({ ...streamPolicy, outputAnalysis: truncatedAnalysis }))
        .toThrow('Output video duration does not match')
      await expect(verifyCompletedOutputStreams({ sourceAnalysis, timingAnalysis, outputAnalysis: truncatedAnalysis,
        options, params: { encoder: 'x265', expectedAudioCount: 0, expectedSubtitleCount: 0 },
        runner, binary: 'ffmpeg', outputPath: truncated, signal })).rejects.toThrow('Output video duration does not match')
      const reference = sourceAnalysis.video!
      const encoded = outputAnalysis.video!
      expect(reference.pixelFormat).toBe('yuv420p')
      expect(encoded.pixelFormat).toBe('yuv420p10le')
      for (const key of ['colorSpace', 'colorPrimaries', 'colorTransfer', 'colorRange'] as const)
        expect(encoded[key]).toBe(reference[key])
      expect(() => resolveOptimizationMetricBasis(encoded)).toThrow('SDR classification')
      const assessment = await new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, runner)
        .assessOutputQuality({ sourcePath: source, outputPath: output, outputDirectory: directory,
          durationMs: sourceAnalysis.durationMs, samplePositions: [.5], qualityProfile: 'balanced', signal }, 2)
      expect(assessment).toMatchObject({ evidenceKind: 'completed-output-assessment', frameCount: 24,
        metricBasis: { domain: 'sdr', colorEvidence: 'inferred' }, publicationQualified: false })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

})
