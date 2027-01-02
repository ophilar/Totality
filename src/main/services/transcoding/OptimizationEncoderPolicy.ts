import type { OptimizationEncoderPolicy } from '../../../shared/optimizationEncoderPolicies'
import type { GpuInfo } from '../utils/GpuDetector'
import { ENCODER_PROBES, getHardwareEncoder } from '../TranscodingCapabilities'
import { OPTIMIZATION_VIDEO_CODECS, playbackProfileSupportsOptimizationCodec, type OptimizationVideoCodec } from './OptimizationCodecPolicy'

export interface OptimizationEncoderAvailability {
  gpus: readonly Pick<GpuInfo, 'id' | 'vendor'>[]
  deviceEncoders: Readonly<Record<string, readonly string[]>>
  selectedGpuId?: string | null
  encoderPolicy?: OptimizationEncoderPolicy | ''
  playbackCodecs?: readonly string[]
  playbackPolicy?: string
}

/** Encoder availability shown before OptimStream builds a source-bound review. */
export function verifiedOptimizationDevices(codec: OptimizationVideoCodec, input: OptimizationEncoderAvailability): Array<{ encoder: string; gpuId?: string }> {
  const devices: Array<{ encoder: string; gpuId?: string }> = []
  for (const encoder of input.deviceEncoders.software ?? []) {
    if (ENCODER_PROBES[encoder]?.codec === codec) devices.push({ encoder })
  }
  for (const gpu of input.gpus) {
    const encoder = getHardwareEncoder(gpu.vendor, codec)
    if (encoder && input.deviceEncoders[gpu.id]?.includes(encoder)) devices.push({ encoder, gpuId: gpu.id })
  }
  return devices
}

export function availableOptimizationEncoders(codec: OptimizationVideoCodec, input: OptimizationEncoderAvailability): {
  software: boolean
  hardware: boolean
  selectedHardware: boolean
} {
  const devices = verifiedOptimizationDevices(codec, input)
  return {
    software: devices.some(device => device.gpuId === undefined),
    hardware: devices.some(device => device.gpuId !== undefined),
    selectedHardware: devices.some(device => device.gpuId !== undefined && device.gpuId === input.selectedGpuId),
  }
}

export function supportedOptimizationCodecs(input: OptimizationEncoderAvailability): OptimizationVideoCodec[] {
  return OPTIMIZATION_VIDEO_CODECS.map(codec => codec.value).filter(codec => {
    if (input.playbackPolicy !== 'allow-transcoding' && !playbackProfileSupportsOptimizationCodec(codec, input.playbackCodecs)) return false
    const encoders = availableOptimizationEncoders(codec, input)
    if (input.encoderPolicy === 'software') return encoders.software
    if (input.encoderPolicy === 'hardware') return encoders.selectedHardware
    return encoders.software || encoders.hardware
  })
}

export function unsupportedOptimizationCodecReason(
  codec: OptimizationVideoCodec,
  input: OptimizationEncoderAvailability & { capabilitiesLoaded: boolean; playbackTargetName?: string; selectedGpuName?: string },
): string | undefined {
  if (!input.capabilitiesLoaded) return 'Encoder capabilities are not available.'
  if (input.playbackPolicy !== 'allow-transcoding' && !playbackProfileSupportsOptimizationCodec(codec, input.playbackCodecs)) {
    return `${input.playbackTargetName ?? 'Selected playback target'} does not support ${codec.toUpperCase()}.`
  }
  const encoders = availableOptimizationEncoders(codec, input)
  if (input.encoderPolicy === 'software' && !encoders.software) return `No supported software encoder is available for ${codec.toUpperCase()}.`
  if (input.encoderPolicy === 'hardware' && !encoders.selectedHardware) return `No supported ${codec.toUpperCase()} encoder is available on ${input.selectedGpuName ?? 'the selected GPU'}.`
  if (!encoders.software && !encoders.hardware) return `No supported encoder is available for ${codec.toUpperCase()}.`
  return undefined
}
