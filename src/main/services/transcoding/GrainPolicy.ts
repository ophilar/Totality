import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { TranscodeOptions } from './types'
import { getHardwareEncoder } from '../TranscodingCapabilities'
import { isMeasuredSoftwareEncoder, isNativeGrainControl, optimStreamUsesNvenc } from './OptimizationEncoderPolicy'

export const GRAIN_POLICIES = ['preserve', 'remove'] as const
export type GrainPolicy = typeof GRAIN_POLICIES[number]

/** Spatial-only upstream wavelet soft-threshold denoiser. The strength is explicit,
 * fixed across candidate and reference, and independent of seek history.
 * It is a creative transform, not an estimate of source noise or a guarantee
 * that every grain particle has been removed. */
export const GRAIN_REMOVAL_FILTER_NAME = 'vaguedenoiser'
export const GRAIN_REMOVAL_FILTER = `${GRAIN_REMOVAL_FILTER_NAME}=threshold=4:method=soft:nsteps=4`

export function grainPolicy(options: Pick<TranscodeOptions, 'grainPolicy'>): GrainPolicy {
  return options.grainPolicy ?? 'preserve'
}

export function grainReferenceFilter(options: Pick<TranscodeOptions, 'grainPolicy' | 'targetConversion'>): string | undefined {
  const filters = [grainPolicy(options) === 'remove' ? GRAIN_REMOVAL_FILTER : undefined, options.targetConversion?.videoFilter].filter(Boolean)
  return filters.length ? filters.join(',') : undefined
}

export function supportsGrainPolicyEncoder(encoder: string, policy: GrainPolicy): boolean {
  // Explicit removal runs on software frames before upload. The actual
  // sample encode remains the per-source/device qualification boundary.
  return policy === 'preserve' || isMeasuredSoftwareEncoder(encoder) || optimStreamUsesNvenc(encoder) ||
    encoder === getHardwareEncoder('Intel', 'hevc') || encoder === getHardwareEncoder('Intel', 'av1')
}

export function assertGrainPolicySource(options: TranscodeOptions, video: FileAnalysisResult['video']): void {
  if (grainPolicy(options) !== 'remove') return
  if (options.optimizationMode === 'remux_only' || ['copy', 'remux'].includes(options.encoder ?? '')) {
    throw new Error('Grain removal requires video transcoding')
  }
  if (!video || !['yuv420p', 'yuv420p10le'].includes(video.pixelFormat ?? '') ||
      (video.hdrFormat && !['sdr', 'none'].includes(video.hdrFormat.toLowerCase())) ||
      ['smpte2084', 'arib-std-b67'].includes(video.colorTransfer ?? '') ||
      video.dolbyVisionProfile !== undefined) {
    throw new Error('Grain removal currently requires native 8-bit or 10-bit SDR video')
  }
  if (options.targetConversion) throw new Error('Grain removal with a playback video transformation requires separate verification')
  if (options.measuredEncoderControl && isNativeGrainControl(options.measuredEncoderControl)) {
    throw new Error('Grain removal cannot enable grain synthesis')
  }
}

/** Apply once before any existing format conversion or hardware upload. */
export function applyGrainPolicy(args: string[], options: TranscodeOptions, video: FileAnalysisResult['video']): void {
  assertGrainPolicySource(options, video)
  if (grainPolicy(options) !== 'remove') return
  if (!options.encoder || !supportsGrainPolicyEncoder(options.encoder, 'remove')) {
    throw new Error('The selected encoder does not support verified grain removal')
  }
  const filter = args.indexOf('-vf')
  if (filter >= 0) args[filter + 1] = GRAIN_REMOVAL_FILTER + ',' + args[filter + 1]
  else args.splice(args.length - 1, 0, '-vf', GRAIN_REMOVAL_FILTER)
}
