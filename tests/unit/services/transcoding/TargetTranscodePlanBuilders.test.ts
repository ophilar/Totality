import { describe, expect, it } from 'vitest'
import { ENCODER_PROBES, encoderDeviceInitializationArgs } from '../../../../src/main/services/TranscodingCapabilities'
import { GRAIN_REMOVAL_FILTER, grainReferenceFilter } from '../../../../src/main/services/transcoding/GrainPolicy'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FileAnalysisResult } from '../../../../src/main/services/MediaFileAnalyzer'
import { AmdCommandBuilder } from '../../../../src/main/services/transcoding/AmdCommandBuilder'
import { AppleCommandBuilder } from '../../../../src/main/services/transcoding/AppleCommandBuilder'
import { IntelCommandBuilder } from '../../../../src/main/services/transcoding/IntelCommandBuilder'
import { TranscodeCommandFactory } from '../../../../src/main/services/transcoding/TranscodeCommandFactory'
import { buildMeasuredCandidateArgs } from '../../../../src/main/services/MeasuredOptimizationService'
import { NvidiaCommandBuilder } from '../../../../src/main/services/transcoding/NvidiaCommandBuilder'
import { SoftwareCommandBuilder } from '../../../../src/main/services/transcoding/SoftwareCommandBuilder'
import type { TargetTranscodePlan } from '../../../../src/main/services/transcoding/TargetTranscodePlan'
import type { TranscodeOptions, ITranscodeCommandBuilder } from '../../../../src/main/services/transcoding/types'
import { buildTargetTranscodePlan } from '../../../../src/main/services/transcoding/TargetTranscodePlan'
import type { PlaybackTargetProfile } from '../../../../src/main/types/playbackTarget'

const analysis: FileAnalysisResult = {
  success: true,
  filePath: 'movie.mkv',
  fileSize: 1_000_000_000,
  duration: 3_600_000,
  containerFormat: 'matroska',
  video: { index: 0, codec: 'h264', width: 3840, height: 2160, bitDepth: 10, pixelFormat: 'yuv420p10le' },
  audioTracks: [{ index: 1, codec: 'truehd', language: 'eng', channels: 8, isDefault: true, hasObjectAudio: false }],
  subtitleTracks: []
}

it.skipIf(!['win32', 'linux'].includes(process.platform))('changes only the QSV decode and upload route for isolated preserve-grain diagnosis', () => {
  const options: TranscodeOptions = { encoder: 'qsv_h265', targetCodec: 'hevc', useGpu: true,
    preset: 'medium', crf: 26, grainPolicy: 'preserve', measuredBitDepth: 10,
    gpuDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 0 } : { kind: 'drm', path: '/dev/dri/renderD128' } }
  const native = TranscodeCommandFactory.buildMeasuredCandidateTemplate(options, analysis, '.mkv')
  const software = TranscodeCommandFactory.buildMeasuredCandidateTemplate({ ...options, qsvDiagnosticSoftwareDecode: true }, analysis, '.mkv')
  expect(native[native.indexOf('-hwaccel') + 1]).toBe(process.platform === 'win32' ? 'd3d11va' : 'qsv')
  expect(native[native.indexOf('-hwaccel_device') + 1]).toBe('selected')
  expect(native[native.indexOf('-vf') + 1]).toBe(process.platform === 'win32'
    ? 'hwmap=derive_device=qsv,format=qsv' : 'vpp_qsv=format=p010le')
  expect(software).not.toContain('-hwaccel')
  expect(software[software.indexOf('-vf') + 1]).toBe(process.platform === 'win32'
    ? 'format=p010le,hwupload,hwmap=derive_device=qsv,format=qsv' : 'format=p010le,hwupload=extra_hw_frames=64,format=qsv')
  for (const flag of ['-c:v', '-global_quality', '-preset', '-fps_mode'])
    expect(software[software.indexOf(flag) + 1]).toBe(native[native.indexOf(flag) + 1])
  expect(software.join(' ')).not.toContain(GRAIN_REMOVAL_FILTER)
})

it.runIf(process.platform === 'win32').each([8, 10] as const)(
  'restores the pinned historical D3D11VA/QSV frame path at native %i-bit depth', depth => {
    const source: FileAnalysisResult = { ...analysis, video: { ...analysis.video!, bitDepth: depth,
      pixelFormat: depth === 8 ? 'yuv420p' : 'yuv420p10le' } }
    const options: TranscodeOptions = { encoder: 'qsv_h265', targetCodec: 'hevc', useGpu: true,
      gpuDeviceSelector: { kind: 'directx', index: 1 }, preset: 'medium', crf: 26, measuredBitDepth: depth }
    const args = TranscodeCommandFactory.buildMeasuredCandidateTemplate(options, source, '.mkv')
    expect(args.filter(flag => flag === '-init_hw_device')).toHaveLength(1)
    expect(args[args.indexOf('-init_hw_device') + 1]).toBe('d3d11va=selected:1')
    expect(args[args.indexOf('-hwaccel') + 1]).toBe('d3d11va')
    expect(args[args.indexOf('-hwaccel_output_format') + 1]).toBe('d3d11')
    expect(args[args.indexOf('-hwaccel_device') + 1]).toBe('selected')
    expect(args[args.indexOf('-vf') + 1]).toBe('hwmap=derive_device=qsv,format=qsv')
    const admission = TranscodeCommandFactory.buildMeasuredAdmissionTemplate(options, source)
    expect(admission[admission.indexOf('-vf') + 1]).toBe(args[args.indexOf('-vf') + 1])
    const sample = buildMeasuredCandidateArgs(args, path.resolve('source.mkv'), path.resolve('sample.mkv'),
      { startSeconds: 163.42, durationSeconds: 1 })
    expect(sample[sample.indexOf('-vf') + 1]).toBe('trim=duration=1,setpts=PTS-STARTPTS,hwmap=derive_device=qsv,format=qsv')
    const converted = TranscodeCommandFactory.buildMeasuredCandidateTemplate({ ...options, measuredBitDepth: depth === 8 ? 10 : 8 }, source, '.mkv')
    expect(converted[converted.indexOf('-vf') + 1]).toBe('hwmap=derive_device=qsv,format=qsv,vpp_qsv=format=' + (depth === 8 ? 'p010le' : 'nv12'))
  },
)

const targetConversion: TargetTranscodePlan = {
  container: 'mp4',
  width: 1920,
  height: 1080,
  bitDepth: 10,
  profile: 'Main 10',
  level: 41,
  hdrFormat: 'SDR',
  videoFilter: 'scale=1920:1080,format=yuv420p10le',
  inputArgs: [],
  maximumVideoBitrate: 8_000_000,
  audio: [{ sourceIndex: 1, codec: 'aac', bitrateKbps: 640, channels: 8 }],
  changes: []
}

const builders: Array<[string, ITranscodeCommandBuilder, string, TranscodeOptions['gpuDeviceSelector']?]> = [
  ...(process.platform === 'win32' || process.platform === 'linux' ? [[
    'NVIDIA', new NvidiaCommandBuilder(), 'nvenc_h265', process.platform === 'win32' ? { kind: 'directx' as const, index: 0 } : { kind: 'nvenc' as const, index: 0 }
  ] as [string, ITranscodeCommandBuilder, string, NonNullable<TranscodeOptions['gpuDeviceSelector']>]] : []),
  ...(process.platform === 'win32' || process.platform === 'linux' ? [[
    'Intel', new IntelCommandBuilder(), 'qsv_h265', process.platform === 'win32' ? { kind: 'directx' as const, index: 0 } : { kind: 'drm' as const, path: '/dev/dri/renderD128' }
  ] as [string, ITranscodeCommandBuilder, string, NonNullable<TranscodeOptions['gpuDeviceSelector']>]] : []),
  ...(process.platform === 'win32' ? [['AMD', new AmdCommandBuilder(), 'hevc_amf', { kind: 'directx', index: 0 }] as [string, ITranscodeCommandBuilder, string, NonNullable<TranscodeOptions['gpuDeviceSelector']>]] : []),
  ['software', new SoftwareCommandBuilder(), 'x265']
]

it.runIf(process.platform === 'win32' || process.platform === 'linux')('keeps the selected NVENC constant QP in the generated command, not CQ', () => {
  const options: TranscodeOptions = {
    encoder: 'nvenc_h265', targetCodec: 'hevc', preset: 'p6', crf: 14, useGpu: true,
    gpuDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 0 } : { kind: 'nvenc', index: 0 },
  }
  const builder = new NvidiaCommandBuilder()
  const cq = builder.buildFFmpegArgs('source.mkv', 'selected.mkv', options, analysis)
  expect(cq.slice(cq.indexOf('-rc'), cq.indexOf('-rc') + 4)).toEqual(['-rc', 'vbr', '-cq', '14'])
  const selected = { ...options, measuredRateControlMode: 'nvenc-hevc-constqp' as const }
  const qp = TranscodeCommandFactory.buildCommandTemplate('NVIDIA', selected, analysis, '.mkv')
  const argsForProbe = buildMeasuredCandidateArgs(qp, process.platform === 'win32' ? 'C:\\source.mkv' : '/source.mkv', 'sample.mkv', { startSeconds: 1, durationSeconds: 1 })
  expect(argsForProbe.slice(argsForProbe.indexOf('-rc'), argsForProbe.indexOf('-rc') + 4)).toEqual(['-rc', 'constqp', '-qp', '14'])
  expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, selected, analysis, '.mkv')).toThrow('verified NVIDIA HEVC')
  expect(qp.slice(qp.indexOf('-rc'), qp.indexOf('-rc') + 4)).toEqual(['-rc', 'constqp', '-qp', '14'])
  expect(qp).not.toContain('-cq')
  expect(() => builder.buildFFmpegArgs('source.mkv', 'selected.mkv', { ...selected, targetCodec: 'av1' }, analysis)).toThrow('verified HEVC')
  expect(() => builder.buildFFmpegArgs('source.mkv', 'selected.mkv', { ...selected, crf: 12 }, analysis)).toThrow('verified HEVC')
  expect(() => builder.buildFFmpegArgs('source.mkv', 'selected.mkv', { ...selected, targetConversion }, analysis)).toThrow('verified HEVC')
})

it.runIf(process.platform === 'win32' || process.platform === 'linux')('maps one verified NVENC control into the measured command without changing the baseline', () => {
  const options: TranscodeOptions = { encoder: 'nvenc_h265', targetCodec: 'hevc', preset: 'p5', crf: 20, useGpu: true,
    gpuDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 0 } : { kind: 'nvenc', index: 0 } }
  const template = (extra: TranscodeOptions) => TranscodeCommandFactory.buildCommandTemplate('NVIDIA', { ...options, ...extra }, analysis, '.mkv')
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]
  expect(flag(template({}), '-rc-lookahead')).toBe('32')
  expect(flag(template({ measuredEncoderControl: 'lookahead-off' }), '-rc-lookahead')).toBe('0')
  expect(flag(template({ measuredEncoderControl: 'temporal-aq-off' }), '-temporal-aq')).toBe('0')
  expect(flag(template({ measuredEncoderControl: 'spatial-aq-on' }), '-spatial-aq')).toBe('1')
  expect(flag(template({ measuredEncoderControl: 'b-refs-off' }), '-b_ref_mode')).toBe('disabled')
  expect(() => template({ measuredEncoderControl: 'svt-grain-8' })).toThrow('incompatible')
  expect(() => template({ measuredBitDepth: 8, targetConversion })).toThrow('conflicts')
  const svt = TranscodeCommandFactory.buildCommandTemplate(undefined, { encoder: 'svt_av1', targetCodec: 'av1',
    measuredEncoderControl: 'svt-grain-8', measuredBitDepth: 8 }, analysis, '.mkv')
  expect(flag(svt, '-svtav1-params')).toBe('tune=0:film-grain=8:film-grain-denoise=1')
  expect(flag(svt, '-pix_fmt')).toBe('yuv420p')
})

describe('encoder initialization authority', () => {
  it('preserves device-pinned Windows and Linux initialization arguments', () => {
    const directx = { kind: 'directx', index: 2 } as const
    expect(encoderDeviceInitializationArgs('NVIDIA', directx, 'win32')).toEqual(['-init_hw_device', 'd3d11va=selected:2', '-filter_hw_device', 'selected'])
    expect(encoderDeviceInitializationArgs('Intel', directx, 'win32')).toEqual(['-init_hw_device', 'd3d11va=intel:2', '-init_hw_device', 'qsv=selected@intel', '-filter_hw_device', 'selected'])
    expect(encoderDeviceInitializationArgs('Intel', directx, 'win32', true)).toEqual(['-init_hw_device', 'd3d11va=selected:2', '-filter_hw_device', 'selected'])
    expect(encoderDeviceInitializationArgs('Intel', { kind: 'drm', path: '/dev/dri/renderD129' }, 'linux')).toEqual(['-init_hw_device', 'qsv=selected:hw,child_device=/dev/dri/renderD129', '-filter_hw_device', 'selected'])
    expect(encoderDeviceInitializationArgs('NVIDIA', { kind: 'nvenc', index: 1 }, 'linux')).toEqual([])
    expect(encoderDeviceInitializationArgs('NVIDIA', directx, 'linux')).toBeUndefined()
    expect(encoderDeviceInitializationArgs('Intel', undefined, 'win32')).toBeUndefined()
  })
})

describe('target conversion command parity', () => {
  it.each(builders)('%s shares canonical encoder templates for measurement and admission', (vendor, _builder, encoder, gpuDeviceSelector) => {
    const options: TranscodeOptions = { targetCodec: 'hevc', encoder, gpuDeviceSelector, useGpu: gpuDeviceSelector !== undefined, preset: 'quality', crf: 22 }
    const factory = TranscodeCommandFactory
    const hardwareVendor = gpuDeviceSelector === undefined ? undefined : vendor
    expect(factory.buildMeasuredCandidateTemplate(options, analysis, '.mkv')).toEqual(factory.buildCommandTemplate(hardwareVendor, options, analysis, '.mkv'))
    const admission = factory.buildMeasuredAdmissionTemplate(options, analysis)
    expect(admission).toEqual(factory.buildCommandTemplate(hardwareVendor, options, { ...analysis, audioTracks: [], subtitleTracks: [] }, '.mkv'))
    expect(admission).not.toContain('-c:a')
    expect(admission.at(-1)).toBe('<output>')
  })

  it.each(builders)('%s uses the canonical encoder registry name', (_vendor, builder, encoder, gpuDeviceSelector) => {
    const args = builder.buildFFmpegArgs('movie.mkv', 'movie.out.mkv', { targetCodec: 'hevc', encoder, gpuDeviceSelector }, analysis)
    expect(args[args.indexOf('-c:v') + 1]).toBe(ENCODER_PROBES[encoder].ffmpegName)
  })

  it.each(builders)('%s finalizes native container output without changing stream mappings', (_vendor, builder, encoder, gpuDeviceSelector) => {
    const options: TranscodeOptions = { targetCodec: 'hevc', encoder, gpuDeviceSelector, crf: 22, preset: 'quality',
      streamSelection: { audio: 'all', subtitle: 'all' } }
    const mkv = builder.buildFFmpegArgs('movie.mkv', 'movie.mkv.out.mkv', options, analysis)
    const mp4 = builder.buildFFmpegArgs('movie.mkv', 'movie.MP4', options, analysis)
    expect(mkv).not.toContain('-movflags')
    expect(mp4).toEqual([...mkv.slice(0, -1), '-movflags', '+faststart', 'movie.MP4'])
    expect(mkv.slice(-7)).toEqual(['-map', '0:t?', '-map_chapters', '0', '-map_metadata', '0', 'movie.mkv.out.mkv'])
  })

  it.each(builders)('%s applies the measured target plan to its output command', (_vendor, builder, encoder, gpuDeviceSelector) => {
    const args = builder.buildFFmpegArgs('movie.mkv', 'movie.mp4', {
      targetCodec: 'hevc',
      targetConversion,
      encoder,
      gpuDeviceSelector,
      crf: 22,
      preset: 'quality',
      streamSelection: { audio: 'all', subtitle: 'all' }
    }, analysis)

    expect(args.filter(argument => argument === '-vf')).toHaveLength(1)
    expect(args).toContain(targetConversion.videoFilter)
    if (encoder.startsWith('qsv')) {
      expect(args).not.toContain('-maxrate')
      expect(args).not.toContain('-bufsize')
      expect(args).not.toContain('-rc_mode')
      expect(args).not.toContain('-hwaccel_device')
      expect(args).toContain('-global_quality')
      expect(args).toContain('-init_hw_device')
    } else {
      expect(args).toContain('-maxrate')
      expect(args).toContain(String(targetConversion.maximumVideoBitrate))
    }
    expect(args).toContain('-profile:v')
    expect(args).toContain('main10')
    expect(args).toContain('-c:a:0')
    expect(args).toContain('aac')
    expect(args).toContain('640k')
    expect(args.filter(argument => argument === '-movflags')).toHaveLength(1)
    expect(args.slice(-3)).toEqual(['-movflags', '+faststart', 'movie.mp4'])
  })

  it('rejects AV1 hardware encoding on Apple VideoToolbox', () => {
    expect(() => new AppleCommandBuilder().buildFFmpegArgs('movie.mkv', 'movie.mp4', {
      targetCodec: 'av1', crf: 22, preset: 'quality'
    }, analysis)).toThrow(/supports HEVC/)
  })

  it('rejects per-GPU Apple VideoToolbox encoding until the selected GPU can be pinned', () => {
    expect(() => new AppleCommandBuilder().buildFFmpegArgs('movie.mkv', 'movie.mp4', {
      targetCodec: 'hevc', crf: 22, preset: 'quality'
    }, analysis)).toThrow(/selected GPU registry ID/)
  })

  it('identifies the subtitle stream codec and supported corrections when the target cannot preserve it', () => {
    const source = {
      ...analysis,
      durationMs: 3_600_000,
      fileSizeBytes: 1_000_000_000,
      video: { ...analysis.video!, frameRate: 24 },
      subtitleTracks: [{ index: 2, codec: 'ass', language: 'eng', title: 'English', isForced: false }],
    }
    const profile: PlaybackTargetProfile = {
      id: 'target', name: 'Test playback target', createdAt: '', updatedAt: '',
      definition: {
        containers: ['mp4'],
        video: { codecs: ['hevc'], profiles: ['Main 10'], levels: [41], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, bitDepths: [10] },
        hdr: { formats: ['SDR'], fallbackRequired: false },
        audio: { codecs: ['truehd'], maxChannels: 8, objectAudio: true, outputPath: 'passthrough' },
        subtitles: { formats: ['mov_text'], embedded: true, external: false, burnIn: false },
        network: { sustainableBitrate: 100_000_000 },
      },
    }

    expect(() => buildTargetTranscodePlan(source, profile, {
      targetCodec: 'hevc', targetContainer: 'mp4', maxOutputBytes: 1_000_000_000,
      streamSelection: { audio: 'all', subtitle: 'all' },
    })).toThrow(/Subtitle stream 2 \(ass\).*Test playback target.*mp4.*remove it with the subtitle policy or choose a target profile\/container that supports ass/)
  })

  it('preserves PGS subtitles when the target profile explicitly supports PGS', () => {
    const source = {
      ...analysis,
      durationMs: 3_600_000,
      fileSizeBytes: 1_000_000_000,
      video: { ...analysis.video!, frameRate: 24 },
      subtitleTracks: [{ index: 2, codec: 'hdmv_pgs_subtitle', language: 'eng', title: 'English', isForced: false }],
    }
    const profile: PlaybackTargetProfile = {
      id: 'target', name: 'Test playback target', createdAt: '', updatedAt: '',
      definition: {
        containers: ['matroska'],
        video: { codecs: ['hevc'], profiles: ['Main 10'], levels: [41], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, bitDepths: [10] },
        hdr: { formats: ['SDR'], fallbackRequired: false },
        audio: { codecs: ['truehd'], maxChannels: 8, objectAudio: true, outputPath: 'passthrough' },
        subtitles: { formats: ['pgs'], embedded: true, external: false, burnIn: false },
        network: { sustainableBitrate: 100_000_000 },
      },
    }

    expect(() => buildTargetTranscodePlan(source, profile, {
      targetCodec: 'hevc', targetContainer: 'mkv', maxOutputBytes: 1_000_000_000,
      streamSelection: { audio: 'all', subtitle: 'all' },
    })).not.toThrow()
  })
})

const grainCases = [
  { encoder: 'libaom_av1', ffmpegEncoder: 'libaom-av1', measuredEncoderControl: 'aom-grain-8' as const },
  { encoder: 'libaom_av1', ffmpegEncoder: 'libaom-av1', measuredEncoderControl: 'aom-grain-8-no-denoise' as const },
  { encoder: 'svt_av1', ffmpegEncoder: 'libsvtav1', measuredEncoderControl: 'svt-grain-8' as const },
]
const grainAnalysis: FileAnalysisResult = {
  ...analysis, duration: 1000, video: { index: 0, codec: 'h264', width: 256, height: 256, bitDepth: 8, bitrateKbps: 400, pixelFormat: 'yuv420p' },
  audioTracks: [], subtitleTracks: [],
}
it.each(grainCases)('preserves native $encoder grain parameters in measured and final commands', row => {
  const options: TranscodeOptions = {
    targetCodec: 'av1', encoder: row.encoder, preset: '8', crf: 32, measuredBitDepth: 8, measuredEncoderControl: row.measuredEncoderControl,
  }
  const args = TranscodeCommandFactory.buildCommandTemplate(undefined, options, grainAnalysis, '.mkv')
  TranscodeCommandFactory.assertEncodingCommand(args, row.encoder, 'av1')
  expect(args[args.indexOf('-c:v') + 1]).toBe(row.ffmpegEncoder)
  const control = row.encoder === 'libaom_av1' ? '-denoise-noise-level' : '-svtav1-params'
  const value = row.encoder === 'libaom_av1' ? '8' : 'tune=0:film-grain=8:film-grain-denoise=1'
  expect(args.filter(arg => arg === control)).toHaveLength(1)
  expect(args[args.indexOf(control) + 1]).toBe(value)
  expect(args[args.indexOf(row.encoder === 'libaom_av1' ? '-cpu-used' : '-preset') + 1]).toBe('8')
  const sampleArgs = buildMeasuredCandidateArgs(args, path.resolve('source.mkv'), path.resolve('sample.mkv'), { startSeconds: 0, durationSeconds: 1 })
  expect(sampleArgs[sampleArgs.indexOf(control) + 1]).toBe(value)
  if (row.measuredEncoderControl === 'aom-grain-8-no-denoise') {
    expect(args[args.indexOf('-aom-params') + 1]).toBe('enable-dnl-denoising=0')
    expect(sampleArgs[sampleArgs.indexOf('-aom-params') + 1]).toBe('enable-dnl-denoising=0')
  }
})
// Explicit opt-in: require actual upstream encoders and trace_headers, not mocked
// success or a command that merely accepts a film-grain option.
it.runIf(process.env.TOTALITY_FFMPEG_SMOKE === '1').each(grainCases.flatMap(row => ([8, 10] as const).map(depth => ({ ...row, depth }))))(
  'writes native AV1 grain parameters using $encoder at $depth bits', ({ encoder, measuredEncoderControl, depth }) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'optimstream-native-grain-'))
    const source = path.join(directory, 'source.mkv'), output = path.join(directory, 'encoded.mkv')
    const pixelFormat = depth === 8 ? 'yuv420p' : 'yuv420p10le'
    const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-cpucount', '2', '-filter_threads', '1', '-filter_complex_threads', '1', ...args], {
      timeout: 30000, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    })
    try {
      ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', `color=gray:size=256x256:rate=24:duration=1,noise=alls=20:allf=t+u,format=${pixelFormat}`,
        '-threads:v', '2', '-c:v', 'ffv1', source])
      const nativeAnalysis: FileAnalysisResult = { ...grainAnalysis, video: { ...grainAnalysis.video!, bitDepth: depth, pixelFormat } }
      const template = TranscodeCommandFactory.buildCommandTemplate(undefined, {
        encoder, targetCodec: 'av1', preset: '8', crf: 32, measuredBitDepth: depth, measuredEncoderControl,
      }, nativeAnalysis, '.mkv')
      const args = buildMeasuredCandidateArgs(template, source, output, { startSeconds: 0, durationSeconds: 1 })
      ffmpeg(['-v', 'error', ...args])
      // trace_headers writes to stderr. spawn synchronously with captured streams
      // so evidence is asserted rather than inferred from an encoder exit code.
      const trace = spawnSync('ffmpeg', ['-hide_banner', '-v', 'info', '-i', output, '-map', '0:v', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'], {
        encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      })
      expect(trace.status, trace.stderr).toBe(0)
      expect(trace.stderr).toMatch(/apply_grain\s+1\s+=\s+1/)
      const decode = (flag: string) => ffmpeg(['-v', 'error', '-c:v', 'libdav1d', '-export_side_data', flag, '-i', output, '-map', '0:v', '-threads:v', '1', '-f', 'framemd5', '-']).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1)?.trim())
      const displayed = decode('-film_grain'), base = decode('+film_grain')
      expect(displayed).toHaveLength(24)
      expect(base).toHaveLength(displayed.length)
      expect(displayed).not.toEqual(base)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }, 65000,
)

it.runIf(process.platform === 'win32' || process.platform === 'linux').each([8, 10] as const)(
  'uploads explicitly denoised software frames to the selected QSV device at %i bits', depth => {
    const source: FileAnalysisResult = { ...analysis, video: { ...analysis.video!, hdrFormat: 'SDR', bitDepth: depth,
      pixelFormat: depth === 8 ? 'yuv420p' : 'yuv420p10le' } }
    const options: TranscodeOptions = { encoder: 'qsv_h265', targetCodec: 'hevc', useGpu: true,
      gpuDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 0 } : { kind: 'drm', path: '/dev/dri/renderD128' },
      grainPolicy: 'remove' }
    const args = TranscodeCommandFactory.buildCommandTemplate('Intel', options, source, '.mkv')
    const surface = depth === 8 ? 'nv12' : 'p010le'
    const upload = process.platform === 'win32' ? 'hwupload,hwmap=derive_device=qsv' : 'hwupload=extra_hw_frames=64'
    expect(args[args.indexOf('-init_hw_device') + 1]).toBe(process.platform === 'win32'
      ? 'd3d11va=selected:0' : 'qsv=selected:hw,child_device=/dev/dri/renderD128')
    expect(args).not.toContain('-hwaccel')
    expect(args[args.indexOf('-filter_hw_device') + 1]).toBe('selected')
    expect(args[args.indexOf('-vf') + 1]).toBe(`${GRAIN_REMOVAL_FILTER},format=${surface},${upload},format=qsv`)
    const sample = buildMeasuredCandidateArgs(args, path.resolve('source.mkv'), path.resolve('sample.mkv'), { startSeconds: 0, durationSeconds: 1 })
    expect(sample[sample.indexOf('-vf') + 1]).toBe(`trim=duration=1,setpts=PTS-STARTPTS,${GRAIN_REMOVAL_FILTER},format=${surface},${upload},format=qsv`)
    const preserved = TranscodeCommandFactory.buildCommandTemplate('Intel', { ...options, grainPolicy: 'preserve' }, source, '.mkv')
    expect(preserved).toContain('-hwaccel')
    expect(preserved[ preserved.indexOf('-vf') + 1 ]).not.toContain(GRAIN_REMOVAL_FILTER)
  },
)

it('uses the same explicit grain-removal transform for the reference and the final and sampled encode', () => {
  const source: FileAnalysisResult = { ...analysis, video: { ...analysis.video!, hdrFormat: 'SDR', pixelFormat: 'yuv420p10le' } }
  const options: TranscodeOptions = { encoder: 'svt_av1', targetCodec: 'av1', preset: '8', crf: 24, grainPolicy: 'remove' }
  const args = TranscodeCommandFactory.buildCommandTemplate(undefined, options, source, '.mkv')
  expect(grainReferenceFilter(options)).toBe(GRAIN_REMOVAL_FILTER)
  expect(args[args.indexOf('-vf') + 1]).toBe(GRAIN_REMOVAL_FILTER)
  const sample = buildMeasuredCandidateArgs(args, path.resolve('source.mkv'), path.resolve('sample.mkv'), { startSeconds: 0, durationSeconds: 1 })
  expect(sample[sample.indexOf('-vf') + 1]).toBe(`trim=duration=1,setpts=PTS-STARTPTS,${GRAIN_REMOVAL_FILTER}`)
  const preserved = TranscodeCommandFactory.buildCommandTemplate(undefined, { ...options, grainPolicy: 'preserve' }, source, '.mkv')
  expect(preserved).not.toContain(GRAIN_REMOVAL_FILTER)
  expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, { ...options, measuredEncoderControl: 'svt-grain-8' }, source, '.mkv')).toThrow('cannot enable grain synthesis')
  expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, { ...options, optimizationMode: 'remux_only' }, source, '.mkv')).toThrow('requires video transcoding')
  expect(() => TranscodeCommandFactory.buildCommandTemplate(undefined, options, { ...source, video: { ...source.video!, hdrFormat: 'HDR10' } }, '.mkv')).toThrow('SDR')
})

it.runIf(process.env.TOTALITY_FFMPEG_SMOKE === '1').each([8, 10] as const)(
  'uses reproducible native-depth grain reduction in full and sought windows (%i bit)', depth => {
    const directory = mkdtempSync(path.join(tmpdir(), 'optimstream-grain-transform-'))
    const source = path.join(directory, 'source.mkv')
    const pixelFormat = depth === 8 ? 'yuv420p' : 'yuv420p10le'
    const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-filter_threads', '2', ...args], {
      encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    })
    const hashes = (filter: string, seek = false) => ffmpeg([
      ...(seek ? ['-ss', '1'] : []), '-i', source, '-map', '0:v',
      '-noauto_conversion_filters', '-vf', (seek ? 'trim=duration=1,setpts=PTS-STARTPTS,' : '') + filter,
      '-pix_fmt', pixelFormat, '-threads:v', '1', '-f', 'framemd5', '-',
    ]).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1)?.trim())
    try {
      for (const pattern of ['color=gray:size=128x128:rate=24:duration=3', 'testsrc2=size=128x128:rate=24:duration=3']) {
        ffmpeg(['-y', '-f', 'lavfi', '-i', `${pattern},noise=alls=20:allf=t+u,format=${pixelFormat}`,
          '-threads:v', '2', '-c:v', 'ffv1', source])
        const full = hashes(GRAIN_REMOVAL_FILTER)
        expect(full).toHaveLength(72)
        expect(hashes(GRAIN_REMOVAL_FILTER)).toEqual(full)
        expect(hashes(GRAIN_REMOVAL_FILTER, true)).toEqual(full.slice(24, 48))
        expect(full).not.toEqual(hashes('null'))
      }
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }, 65000,
)
