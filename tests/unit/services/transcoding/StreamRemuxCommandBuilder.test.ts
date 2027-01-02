import { describe, it, expect, vi } from 'vitest'
import { StreamRemuxCommandBuilder } from '../../../../src/main/services/transcoding/StreamRemuxCommandBuilder'
import { TranscodeCommandFactory } from '../../../../src/main/services/transcoding/TranscodeCommandFactory'
import { FfmpegFullFileEncoder } from '../../../../src/main/services/transcoding/FullFileEncoder'
import { runOptimStreamMediaProcess } from '../../../../src/main/services/transcoding/OptimStreamMediaProcess'
import type { FileAnalysisResult } from '../../../../src/main/services/MediaFileAnalyzer'
import type { TranscodeOptions } from '../../../../src/main/services/TranscodingService'

vi.mock('../../../../src/main/services/transcoding/OptimStreamMediaProcess', () => ({
  MediaProcessExitError: class extends Error {},
  runOptimStreamMediaProcess: vi.fn().mockResolvedValue({ stdout: '', stderr: '' })
}))
vi.mock('../../../../src/main/services/transcoding/FfmpegCpuBudget', () => ({
  ensureOptimStreamWindowsAffinity: vi.fn().mockResolvedValue(undefined),
  withOptimStreamCpuBudget: (args: string[]) => args
}))

const mockAnalysis: FileAnalysisResult = {
  success: true,
  filePath: '/media/movie.mkv',
  fileSize: 10_000_000_000,
  duration: 7200,
  containerFormat: 'matroska',
  video: {
    index: 0,
    codec: 'hevc',
    width: 3840,
    height: 2160,
    bitDepth: 10,
    pixelFormat: 'yuv420p10le'
  },
  audioTracks: [
    { index: 1, codec: 'truehd', language: 'eng', channels: 8, isDefault: true, hasObjectAudio: true },
    { index: 2, codec: 'ac3', language: 'spa', channels: 6, isDefault: false, hasObjectAudio: false },
    { index: 3, codec: 'ac3', language: 'fra', channels: 6, isDefault: false, hasObjectAudio: false }
  ],
  subtitleTracks: [
    { index: 4, codec: 'subrip', language: 'eng', isDefault: true, isForced: false },
    { index: 5, codec: 'subrip', language: 'spa', isDefault: false, isForced: false },
    { index: 6, codec: 'subrip', language: 'ger', isDefault: false, isForced: true }
  ]
}

describe('StreamRemuxCommandBuilder', () => {
  it('tags a verified Dolby Vision Profile 5 stream during MP4 remux', () => {
    const analysis: FileAnalysisResult = { ...mockAnalysis, video: { ...mockAnalysis.video!, hdrFormat: 'Dolby Vision', dolbyVisionProfile: 5 } }
    const args = new StreamRemuxCommandBuilder().buildFFmpegArgs('in.mkv', 'out.mp4', { optimizationMode: 'remux_only' }, analysis, '.mp4')
    expect(args).toContain('-tag:v')
    expect(args).toContain('dvh1')
    expect(args).toContain('-c:v')
    expect(args).toContain('copy')
  })

  it('keeps the resolved MP4 container semantics in the reviewed command template', () => {
    const analysis: FileAnalysisResult = { ...mockAnalysis, video: { ...mockAnalysis.video!, hdrFormat: 'Dolby Vision', dolbyVisionProfile: 5 } }
    const options: TranscodeOptions = { optimizationMode: 'remux_only', targetContainer: 'mp4' }
    const template = TranscodeCommandFactory.buildCommandTemplate(undefined, options, analysis, '.mp4')
    expect(template).toContain('dvh1')
    expect(template).toContain('+faststart')
    expect(template.at(-1)).toBe('<output>')
    expect(template).toContain('<input>')
    expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, options, { ...analysis, video: { ...analysis.video!, dolbyVisionProfile: undefined } }, '.mp4')).toThrow(/Profile 5/)
  })

  it('substitutes the factory output placeholder with the requested path including its extension', async () => {
    const template = TranscodeCommandFactory.buildCommandTemplate(undefined,
      { optimizationMode: 'remux_only', targetContainer: 'mp4' }, mockAnalysis, '.mp4')

    await new FfmpegFullFileEncoder().encode({
      binary: 'ffmpeg', inputPath: 'input.mkv', outputPath: 'output.mp4', template,
      outputMode: 'reserved'
    })

    const [, args] = vi.mocked(runOptimStreamMediaProcess).mock.calls.at(-1)!
    expect(args.at(-1)).toBe('output.mp4')
    expect(args).not.toContain('<output>')
    expect(args).toContain('+faststart')
  })

  it('rejects local video encoding and custom command arguments', () => {
    const source = { ...mockAnalysis, video: { ...mockAnalysis.video!, codec: 'h264' } }
    expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined,
      { optimizationMode: 'transcode', targetCodec: 'hevc', encoder: 'x265', crf: 22, preset: 'medium' }, source, '.mkv'))
      .toThrow('Local FFmpeg execution supports remux, stream copy, and audio conversion only')
    expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined,
      { optimizationMode: 'remux_only', customArgs: '-metadata title=Example' }, source, '.mkv'))
      .toThrow('Custom FFmpeg arguments are not supported for local stream-copy operations')
  })

  it('allows same-codec remux but rejects custom video encoder overrides', () => {
    const options: TranscodeOptions = { optimizationMode: 'remux_only', targetCodec: 'hevc' }
    expect(TranscodeCommandFactory.buildCommandTemplate(undefined, options, mockAnalysis, '.mkv')).toContain('copy')
    for (const customArgs of ['-c:v libx265', '-vcodec libx265', '-codec:0 libx265', '-c libx265', '-map 0:v']) {
      expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, { ...options, customArgs }, mockAnalysis, '.mkv')).toThrow('Custom FFmpeg arguments are not supported')
    }
    expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, { ...options, customArgs: '-metadata "title=Example"' }, mockAnalysis, '.mkv'))
      .toThrow('Custom FFmpeg arguments are not supported for local stream-copy operations')
  })

  it('refuses a Dolby Vision MP4 remux when profile evidence is absent', () => {
    const analysis: FileAnalysisResult = { ...mockAnalysis, video: { ...mockAnalysis.video!, hdrFormat: 'Dolby Vision' } }
    expect(() => new StreamRemuxCommandBuilder().buildFFmpegArgs('in.mkv', 'out.mp4', { optimizationMode: 'remux_only' }, analysis, '.mp4')).toThrow(/Profile 5/)
  })

  it('builds FFmpeg args with -c:v copy and stream mapping without re-encoding video', () => {
    const builder = new StreamRemuxCommandBuilder()
    const options: TranscodeOptions = {
      optimizationMode: 'remux_only',
      streamSelection: {
        audio: 'original-and-protected',
        originalLanguage: 'en',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['en']
      }
    }

    const args = builder.buildFFmpegArgs('/media/movie.mkv', '/media/movie_remux.mkv', options, mockAnalysis, '.mkv')

    expect(args[0]).toBe('-y')
    expect(args[1]).toBe('-i')
    expect(args[2]).toBe('/media/movie.mkv')
    expect(args[3]).toBe('-c:v')
    expect(args[4]).toBe('copy')

    // Maps video stream
    expect(args).toContain('-map')
    expect(args).toContain('0:0')

    // Maps English/protected audio (index 1), drops Spanish (2) and French (3)
    expect(args).toContain('0:1')
    expect(args).not.toContain('0:2')
    expect(args).not.toContain('0:3')
    expect(args).toContain('-c:a')
    expect(args).toContain('copy')

    // Maps whitelisted English sub (4) and forced German sub (6), drops Spanish sub (5)
    expect(args).toContain('0:4')
    expect(args).not.toContain('0:5')
    expect(args).toContain('0:6')
    expect(args).toContain('-c:s')

    // Output target at the end
    expect(args[args.length - 1]).toBe('/media/movie_remux.mkv')
  })

  it('preserves all streams when no selective stream policy is passed', () => {
    const builder = new StreamRemuxCommandBuilder()
    const options: TranscodeOptions = {
      optimizationMode: 'remux_only'
    }

    const args = builder.buildFFmpegArgs('in.mkv', 'out.mkv', options, mockAnalysis, '.mkv')

    expect(args.slice(0, 5)).toEqual(['-y', '-i', 'in.mkv', '-c:v', 'copy'])
    expect(args).toContain('0:0')
    expect(args).toContain('0:1')
    expect(args).toContain('0:2')
    expect(args).toContain('0:3')
    expect(args).toContain('0:4')
    expect(args).toContain('0:5')
    expect(args).toContain('0:6')
    expect(args[args.length - 1]).toBe('out.mkv')
  })
})
