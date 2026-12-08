
import { availableParallelism } from 'node:os'
import { OPTIMSTREAM_MAX_CPU_THREADS } from './FfmpegCpuBudget'
import type { ITranscodeCommandBuilder, TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import { buildHdrMetadataArgs } from './HdrTranscodingPolicy'
import { appendStreamMappingArgs } from './StreamSelectionPlan'
import { applyTargetTranscodePlan } from './TargetTranscodePlan'
import { APP_CONFIG } from '@main/config'
import { getEncoderBitDepth } from './EncoderPixelFormat'
import { ENCODER_PROBES } from '../TranscodingCapabilities'
import { getOptimizationVideoCodec } from './OptimizationCodecPolicy'
import { getSoftwareSourceRateLimitKbps, isMeasuredSoftwareEncoder } from './OptimizationEncoderPolicy'

export class SoftwareCommandBuilder implements ITranscodeCommandBuilder {
  buildFFmpegArgs(input: string, output: string, options: TranscodeOptions, _analysis: FileAnalysisResult): string[] {
    const hdrArgs = buildHdrMetadataArgs(_analysis, options)
    const bitDepth = getEncoderBitDepth(_analysis, options)
    const target = options.targetCodec ?? 'hevc'
    const encoder = options.encoder ?? getOptimizationVideoCodec(target).softwareEncoder
    const probe = ENCODER_PROBES[encoder]
    if (!probe || !isMeasuredSoftwareEncoder(encoder) || probe.codec !== target) throw new Error('Invalid software encoder for target codec')
    const codec = probe.ffmpegName
    const aom = encoder === 'libaom_av1'
    const crf = (options.crf ?? APP_CONFIG.transcoding.defaultSoftwareCrf).toString()

    // Generic CPU reserve: leave at least 1-2 cores for UI and OS responsiveness
    const totalCpus = availableParallelism()
    const softwareThreads = Math.min(OPTIMSTREAM_MAX_CPU_THREADS, Math.max(1, totalCpus > 4 ? totalCpus - 2 : totalCpus - 1))

    const sourceBitrate = getSoftwareSourceRateLimitKbps(_analysis)

    const args: string[] = [
      '-y',
      '-threads', softwareThreads.toString(),
      '-i', input,
      '-fps_mode', 'passthrough',
      ...(encoder === 'svt_av1' ? ['-svtav1-params', 'tune=0'] : []),
      '-c:v', codec,
      '-crf', crf,
      ...(aom
        ? ['-cpu-used', options.preset || '6', '-b:v', sourceBitrate ? `${sourceBitrate}k` : '0', '-threads:v', softwareThreads.toString()]
        : ['-preset', options.preset || APP_CONFIG.transcoding.defaultSoftwarePreset]),
      ...(sourceBitrate ? ['-maxrate', `${sourceBitrate}k`, '-bufsize', `${sourceBitrate * 2}k`] : []),
      '-pix_fmt', bitDepth === 10 ? 'yuv420p10le' : 'yuv420p'
    ]

    appendStreamMappingArgs(args, _analysis, options)
    if (options.targetCodec === 'hevc' && hdrArgs.length) {
      const color = (flag: string) => hdrArgs[hdrArgs.indexOf(flag) + 1]
      args.push('-x265-params', `colorprim=${color('-color_primaries')}:transfer=${color('-color_trc')}:colormatrix=${color('-colorspace')}`)
    } else {
      args.push(...hdrArgs)
    }
    if (!options.targetConversion && output.toLowerCase().endsWith('.mp4')) {
      args.push('-movflags', '+faststart')
    }
    args.push(output)
    applyTargetTranscodePlan(args, options)
    return args
  }
}
