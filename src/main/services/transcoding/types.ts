
import type { OptimizationEncoderPolicy } from '../../../shared/optimizationEncoderPolicies'
import type { GpuEncoderDeviceSelector } from '../utils/GpuDetector'

import type { StreamSelectionPolicy } from './StreamSelectionPlan'
import type { TargetTranscodePlan } from './TargetTranscodePlan'
import type { OptimizationVideoCodec } from './OptimizationCodecPolicy'

/** Shared resolved and request-time options for planning, command builders and execution. */
export interface TranscodeOptions {
  playbackPolicy?: 'allow-transcoding' | 'avoid-video-transcoding' | 'direct-play'
  targetProfileMode?: 'advisory'
  targetCodec?: OptimizationVideoCodec
  grainPolicy?: import('./GrainPolicy').GrainPolicy
  streamSelection?: StreamSelectionPolicy
  outputMode?: 'copy' | 'quarantine-replace' | 'replace'
  tempDirectory?: string
  priority?: 'low' | 'normal' | 'high'
  useGpu?: boolean
  encoder?: string
  crf?: number
  preset?: string
  customArgs?: string
  gpuId?: string
  gpuDeviceSelector?: GpuEncoderDeviceSelector
  transcodingEngine?: 'ffmpeg'
  targetSize?: string
  maxOutputBytes?: number
  optimizationMode?: 'smart' | 'remux_only' | 'transcode'
  qualityProfile?: 'transparent' | 'balanced' | 'maximum_savings'
  encoderPolicy?: OptimizationEncoderPolicy
  targetProfileId?: string | null
  targetContainer?: 'mkv' | 'mp4'
  targetContainerSelection?: 'automatic' | 'user-selected'
  targetAudioCodec?: 'aac' | 'ac3' | 'eac3'
  audioConversions?: Array<{ sourceIndex: number; codec: string; bitrateKbps: number; channels: number }>
  targetHdrFormat?: 'SDR' | 'HDR10'
  targetConversion?: TargetTranscodePlan
}


export interface ITranscodeCommandBuilder {
  buildFFmpegArgs(input: string, output: string, options: TranscodeOptions, analysis: import('../MediaFileAnalyzer').FileAnalysisResult, outputExtension: string): string[]
}
