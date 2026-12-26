
import type { ITranscodeCommandBuilder, TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { CandidateEncodingParameters } from '../MeasuredOptimizationPolicy'
import type { GpuInfo } from '../utils/GpuDetector'
import { NvidiaCommandBuilder } from './NvidiaCommandBuilder'
import { IntelCommandBuilder } from './IntelCommandBuilder'
import { AmdCommandBuilder } from './AmdCommandBuilder'
import { AppleCommandBuilder } from './AppleCommandBuilder'
import { SoftwareCommandBuilder } from './SoftwareCommandBuilder'
import { StreamRemuxCommandBuilder } from './StreamRemuxCommandBuilder'
import { assertVideoCodecConversion, type OptimizationVideoCodec } from './OptimizationCodecPolicy'
import { ENCODER_PROBES } from '../TranscodingCapabilities'
import { applyMeasuredEncoderControl, measuredOptimizationEncoderSpec } from './OptimizationEncoderPolicy'
import { applyGrainPolicy } from './GrainPolicy'

export class TranscodeCommandFactory {
  private static readonly GPU_BUILDERS: Record<string, () => ITranscodeCommandBuilder> = {
    'NVIDIA': () => new NvidiaCommandBuilder(),
    'Intel': () => new IntelCommandBuilder(),
    'AMD': () => new AmdCommandBuilder(),
    'Apple': () => new AppleCommandBuilder(),
  }

  /** Resolve a measured coordinate against the registered encoder and physical device.
   * Caller-owned stream, playback, output and quality policies remain intact. */
  static resolveMeasuredCandidateOptions(
    candidate: CandidateEncodingParameters, gpus: readonly GpuInfo[], base: TranscodeOptions,
  ): TranscodeOptions {
    const probe = ENCODER_PROBES[candidate.encoder]
    if (!probe || (probe.codec !== 'hevc' && probe.codec !== 'av1') ||
        (base.targetCodec !== undefined && base.targetCodec !== probe.codec)) {
      throw new Error('Measured candidate has no matching target encoder')
    }
    measuredOptimizationEncoderSpec(candidate.encoder, probe.codec)
    const gpu = candidate.gpuId === undefined ? undefined : gpus.find(entry => entry.id === candidate.gpuId)
    if (probe.vendor ? (!gpu?.encoderDeviceSelector || gpu.vendor !== probe.vendor) : candidate.gpuId !== undefined) {
      throw new Error(`Measured candidate ${candidate.encoder} has no matching verified device assignment.`)
    }
    return {
      ...base, targetCodec: probe.codec,
      useGpu: Boolean(probe.vendor), gpuId: gpu?.id, gpuDeviceSelector: gpu?.encoderDeviceSelector,
      encoder: candidate.encoder, crf: candidate.quality, preset: candidate.preset,
      measuredRateControlMode: candidate.measuredRateControlMode,
      measuredBitDepth: candidate.measuredBitDepth,
      measuredEncoderControl: candidate.measuredEncoderControl,
    }
  }

  static resolveOutputMode(
    requestedOutputMode: TranscodeOptions['outputMode'] | null | undefined,
    _encoder?: string,
    _hasCustomArgs = false
  ): NonNullable<TranscodeOptions['outputMode']> {
    if (!requestedOutputMode) throw new Error('Transcode output mode must be explicitly selected.')
    return requestedOutputMode
  }

  /** A persisted encoding command must still identify its reviewed encoder. */
  static assertEncodingCommand(args: string[] | undefined, encoder: string | undefined, target: OptimizationVideoCodec | undefined): void {
    const probe = encoder === undefined ? undefined : ENCODER_PROBES[encoder]
    if (!probe || probe.codec !== target || !args?.length) throw new Error('Reviewed command has no matching video encoder')
    const videoFlags = args.flatMap((arg, index) =>
      /^-(?:c|codec)(?::.*)?$|^-vcodec$/.test(arg) && !/^-(?:c|codec):[as](?::\d+)?$/.test(arg) ? [index] : [])
    if (videoFlags.length !== 1 || args[videoFlags[0]] !== '-c:v' || args[videoFlags[0] + 1] !== probe.ffmpegName) throw new Error('Reviewed command does not match its approved video encoder')
  }

  /** Build a measured command from the resolved coordinate's canonical encoder. */
  static buildMeasuredCandidateTemplate(options: TranscodeOptions, analysis: FileAnalysisResult, outputExtension: string): string[] {
    const encoder = options.encoder === undefined ? undefined : ENCODER_PROBES[options.encoder]
    if (!encoder || encoder.codec !== options.targetCodec) throw new Error('Measured candidate has no matching target encoder')
    const args = this.buildCommandTemplate(encoder.vendor, options, analysis, outputExtension)
    this.assertEncodingCommand(args, options.encoder, options.targetCodec)
    return args
  }

  /** Admission exercises the same measured encoder on video only. */
  static buildMeasuredAdmissionTemplate(options: TranscodeOptions, analysis: FileAnalysisResult): string[] {
    return this.buildMeasuredCandidateTemplate(options, { ...analysis, audioTracks: [], subtitleTracks: [] }, '.mkv')
  }

  /** Build the exact reviewed command using the actual container extension. */
  static buildCommandTemplate(vendor: string | undefined, options: TranscodeOptions, analysis: FileAnalysisResult, outputExtension: string): string[] {
    const remux = options.optimizationMode === 'remux_only' || options.encoder === 'remux' || options.encoder === 'copy'
    if (options.measuredRateControlMode && (remux || vendor !== 'NVIDIA' || !(options.useGpu || options.gpuId) ||
        options.encoder !== 'nvenc_h265' || options.targetCodec !== 'hevc')) {
      throw new Error('Measured constant QP requires the verified NVIDIA HEVC encoder')
    }
    if (options.measuredEncoderControl && (remux || options.measuredRateControlMode || options.targetConversion)) {
      throw new Error('Measured encoder controls require an unconverted VBR/CRF probe')
    }
    if (!remux) assertVideoCodecConversion(analysis.video?.codec, options.targetCodec)
    const output = `<output>${outputExtension}`
    const args = this.getBuilder(vendor, options).buildFFmpegArgs('<input>', output, options, analysis)
    if (args[args.length - 1] !== output) throw new Error('Transcode command did not identify its output')
    applyMeasuredEncoderControl(args, options.encoder, options.measuredEncoderControl)
    applyGrainPolicy(args, options, analysis.video)
    args[args.length - 1] = '<output>'
    const customArgs = options.customArgs?.trim()
    if (customArgs) {
      const parts = customArgs.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
      const safeRegex = /^[a-zA-Z0-9\-_+=/\\:,.*"'\s]+$/
      const cleaned = parts.map(part => part.replace(/^["']|["']$/g, '').trim())
      if (cleaned.some(part => !part || !safeRegex.test(part))) throw new Error('Custom FFmpeg arguments contain an unsupported token')
      // The measured workflow must retain its generated encoder, mapping, timing and filter semantics.
      // Only output metadata and muxer queue options have no effect on those planned parameters.
      for (let index = 0; index < cleaned.length; index += 2) {
        const flag = cleaned[index]
        const value = cleaned[index + 1]
        const safeOutputOption = /^-(?:metadata(?::[a-zA-Z0-9:]+)?|max_muxing_queue_size|muxing_queue_data_threshold)$/.test(flag)
        const safeRemuxOption = remux && /^-(?:movflags|tag:v|map_metadata|map_chapters|disposition:[as](?::\d+)?)$/.test(flag)
        if ((!safeOutputOption && !safeRemuxOption) || value === undefined || value.startsWith('-')) {
          throw new Error(`Custom FFmpeg option ${flag} is not supported by ${remux ? 'stream-copy policy' : 'measured optimization'}; use the explicit optimization settings`)
        }
      }
      args.splice(args.length - 1, 0, ...cleaned)
    }
    return args
  }

  static getBuilder(vendor?: string, options: TranscodeOptions = {}): ITranscodeCommandBuilder {
    if (options.optimizationMode === 'remux_only' || options.encoder === 'remux' || options.encoder === 'copy') {
      return new StreamRemuxCommandBuilder()
    }
    const isGpuRequested = Boolean(options.useGpu || options.gpuId)
    if (isGpuRequested) {
      if (!vendor || vendor === 'Unknown' || vendor === 'Software') {
        throw new Error('GPU transcoding was requested, but no valid GPU vendor was provided.')
      }
      const builderFactory = this.GPU_BUILDERS[vendor]
      if (!builderFactory) {
        throw new Error(`GPU transcoding is not supported for vendor: "${vendor}". Supported hardware transcoding vendors: ${Object.keys(this.GPU_BUILDERS).join(', ')}.`)
      }
      return builderFactory()
    }
    return new SoftwareCommandBuilder()
  }
}
