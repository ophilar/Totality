import { describe, expect, it } from 'vitest'
import { availableOptimizationEncoders, supportedOptimizationCodecs, verifiedOptimizationDevices } from '@main/services/transcoding/OptimizationEncoderPolicy'
import { ENCODER_PROBES, getHardwareEncoder } from '@main/services/TranscodingCapabilities'

describe('OptimStream encoder availability', () => {
  const gpus = [{ id: 'apple', vendor: 'Apple' as const }, { id: 'nvidia', vendor: 'NVIDIA' as const }]
  const deviceEncoders = { software: ['x265', 'svt_av1'], apple: ['vt_h265'], nvidia: ['nvenc_h265', 'nvenc_av1'] }

  it('filters hardware choices by the selected device and playback policy', () => {
    expect(supportedOptimizationCodecs({ gpus, deviceEncoders, selectedGpuId: 'nvidia', encoderPolicy: 'hardware', playbackCodecs: ['h.265'], playbackPolicy: 'direct-play' })).toEqual(['hevc'])
    expect(availableOptimizationEncoders('hevc', { gpus, deviceEncoders, selectedGpuId: 'apple' })).toEqual({ software: true, hardware: true, selectedHardware: true })
  })

  it('uses probed software and hardware encoder identities', () => {
    expect(verifiedOptimizationDevices('hevc', { gpus, deviceEncoders })).toEqual([{ encoder: 'x265' }, { encoder: 'vt_h265', gpuId: 'apple' }, { encoder: 'nvenc_h265', gpuId: 'nvidia' }])
    expect(verifiedOptimizationDevices('hevc', { gpus, deviceEncoders: { ...deviceEncoders, software: [] } })).toEqual([{ encoder: 'vt_h265', gpuId: 'apple' }, { encoder: 'nvenc_h265', gpuId: 'nvidia' }])
    const hardware = Object.entries(ENCODER_PROBES).filter(([, value]) => value.vendor)
    expect(new Set(hardware.map(([, value]) => `${value.vendor}:${value.codec}`)).size).toBe(hardware.length)
    for (const [encoder, value] of hardware) expect(getHardwareEncoder(value.vendor!, value.codec)).toBe(encoder)
  })
})
