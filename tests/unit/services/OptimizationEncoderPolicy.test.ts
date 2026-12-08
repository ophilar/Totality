import { describe, expect, it } from 'vitest'
import { TranscodeOptionsSchema } from '@main/validation/schemas'
import { assertLiveOptimizationEncoderPolicy } from '../../../src/shared/optimizationEncoderPolicies'
import { applyMeasuredEncoderControl, availableOptimizationEncoders, canonicalMeasuredEncoderControl, enumerateMeasuredEncoderControlCombinations, parseMeasuredEncoderControl, supportedOptimizationCodecs, supportsMeasuredOptimizationEncoder, unsupportedOptimizationCodecReason, verifiedOptimizationDevices } from '@main/services/transcoding/OptimizationEncoderPolicy'
import { chooseOptimizationVideoCodec } from '@main/services/transcoding/OptimizationCodecPolicy'
import { buildCandidateLadder, buildJointComparisonLadder, buildOptimStreamControlCatalogue } from '@main/services/MeasuredOptimizationPolicy'
import { ENCODER_PROBES, getHardwareEncoder } from '@main/services/TranscodingCapabilities'

describe('measured optimization encoder eligibility', () => {
  const gpus = [{ id: 'apple', vendor: 'Apple' as const }, { id: 'nvidia', vendor: 'NVIDIA' as const }]
  const deviceEncoders = {
    software: ['x265', 'svt_av1'],
    apple: ['vt_h265'],
    nvidia: ['nvenc_h265', 'nvenc_av1'],
  }

  it('rejects probed VideoToolbox encoders that lack validated measured quality domains', () => {
    expect(supportsMeasuredOptimizationEncoder('vt_h265')).toBe(false)
    expect(supportsMeasuredOptimizationEncoder('nvenc_h265')).toBe(true)
    expect(() => buildCandidateLadder('hevc', 'hardware', 'vt_h265')).toThrow('validated')
    expect(() => buildCandidateLadder('av1', 'hardware', 'nvenc_h265')).toThrow('no validated measured-optimization quality domain')
    expect(() => buildCandidateLadder('hevc', 'hardware', 'qsv_av1')).toThrow('no validated measured-optimization quality domain')
    expect(supportedOptimizationCodecs({
      gpus: [gpus[0]], deviceEncoders, selectedGpuId: 'apple', encoderPolicy: 'hardware',
    })).toEqual([])
  })

  it('filters by selected hardware, source codec target and explicit playback policy', () => {
    expect(supportedOptimizationCodecs({
      gpus, deviceEncoders, selectedGpuId: 'nvidia', encoderPolicy: 'hardware',
      playbackCodecs: ['h.265'], playbackPolicy: 'direct-play',
    })).toEqual(['hevc'])
    expect(availableOptimizationEncoders('hevc', {
      gpus, deviceEncoders, selectedGpuId: 'apple',
    })).toEqual({ software: true, hardware: true, selectedHardware: false })
  })

  it('keeps verified hardware and software independently selectable', () => {
    expect(verifiedOptimizationDevices('hevc', { gpus, deviceEncoders })).toEqual([{ encoder: 'x265' }, { encoder: 'nvenc_h265', gpuId: 'nvidia' }])
    expect(verifiedOptimizationDevices('hevc', { gpus, deviceEncoders: { ...deviceEncoders, software: [] } })).toEqual([{ encoder: 'nvenc_h265', gpuId: 'nvidia' }])
    expect(supportedOptimizationCodecs({ gpus, deviceEncoders, encoderPolicy: 'automatic', selectedGpuId: 'apple' })).toEqual(['hevc', 'av1'])
    expect(supportedOptimizationCodecs({ gpus, deviceEncoders: { ...deviceEncoders, software: [] }, encoderPolicy: 'automatic' })).toEqual(['hevc', 'av1'])
    expect(supportedOptimizationCodecs({ gpus, deviceEncoders: { ...deviceEncoders, software: [] }, encoderPolicy: 'software' })).toEqual([])
  })

  it('does not readmit retired comparison requests or reinterpret already-saved policies', () => {
    for (const encoderPolicy of ['automatic', 'hardware', 'software']) {
      expect(TranscodeOptionsSchema.safeParse({ encoderPolicy }).success).toBe(true)
      expect(() => assertLiveOptimizationEncoderPolicy(encoderPolicy)).not.toThrow()
    }
    const saved = JSON.parse('{"encoderPolicy":"compare"}')
    expect(TranscodeOptionsSchema.safeParse(saved).success).toBe(false)
    expect(() => assertLiveOptimizationEncoderPolicy(saved.encoderPolicy)).toThrow('Run a new optimization review')
    expect(saved.encoderPolicy).toBe('compare')
  })

  it('explains unsupported targets using the same playback and encoder rules', () => {
    expect(unsupportedOptimizationCodecReason('av1', {
      gpus, deviceEncoders, playbackCodecs: ['h.265'], playbackPolicy: 'direct-play', capabilitiesLoaded: true, playbackTargetName: 'Living room',
    })).toContain('Living room')
    expect(unsupportedOptimizationCodecReason('av1', {
      gpus: [gpus[0]], deviceEncoders, selectedGpuId: 'apple', selectedGpuName: 'Apple GPU', encoderPolicy: 'hardware', playbackPolicy: 'allow-transcoding', capabilitiesLoaded: true,
    })).toContain('Apple GPU')
    expect(unsupportedOptimizationCodecReason('hevc', {
      gpus, deviceEncoders, capabilitiesLoaded: true,
    })).toBeUndefined()
  })

  it('never replaces explicit HEVC selection merely because AV1 is available', () => {
    const supported = supportedOptimizationCodecs({ gpus, deviceEncoders })
    expect(supported).toEqual(['hevc', 'av1'])
    expect(chooseOptimizationVideoCodec('hevc', supported)).toBe('hevc')
  })
})

describe('canonical FFmpeg encoder registry', () => {
  it('has one internal ID and FFmpeg name for every probed encoder', () => {
    const entries = Object.entries(ENCODER_PROBES)
    expect(new Set(entries.map(([, definition]) => definition.ffmpegName)).size).toBe(entries.length)
    const hardware = entries.filter(([, definition]) => definition.vendor)
    expect(new Set(hardware.map(([, definition]) => `${definition.vendor}:${definition.codec}`)).size).toBe(hardware.length)
    for (const [encoder, definition] of hardware) {
      expect(getHardwareEncoder(definition.vendor!, definition.codec)).toBe(encoder)
    }
  })

  it('preserves existing optimization encoder IDs and explicit FFmpeg names', () => {
    expect(ENCODER_PROBES.x265.ffmpegName).toBe('libx265')
    expect(ENCODER_PROBES.svt_av1.ffmpegName).toBe('libsvtav1')
    expect(ENCODER_PROBES.libaom_av1.ffmpegName).toBe('libaom-av1')
    expect(ENCODER_PROBES.nvenc_h265.ffmpegName).toBe('hevc_nvenc')
    expect(ENCODER_PROBES.qsv_h265.ffmpegName).toBe('hevc_qsv')
    expect(getHardwareEncoder('Apple', 'av1')).toBeUndefined()
  })
})

describe('bounded OptimStream encoder-control combinations', () => {
  it('keeps single IDs compatible and canonicalizes joined IDs', () => {
    expect(parseMeasuredEncoderControl('lookahead-off')).toEqual(['lookahead-off'])
    expect(canonicalMeasuredEncoderControl(['spatial-aq-on', 'lookahead-off'], 'nvenc_h265')).toBe('lookahead-off+spatial-aq-on')
    expect(() => parseMeasuredEncoderControl('spatial-aq-on+lookahead-off', 'nvenc_h265')).toThrow('Non-canonical')
    expect(() => parseMeasuredEncoderControl('lookahead-off+lookahead-off', 'nvenc_h265')).toThrow('Duplicate')
    expect(() => parseMeasuredEncoderControl('multipass-qres+multipass-fullres', 'nvenc_h265')).toThrow('Conflicting')
  })

  it('enumerates only capability-verified singles and bounded subsets', () => {
    expect(enumerateMeasuredEncoderControlCombinations('nvenc_h265', ['spatial-aq-on', 'lookahead-off', 'temporal-aq-off'])).toEqual([
      'lookahead-off', 'lookahead-off+temporal-aq-off', 'lookahead-off+spatial-aq-on',
      'temporal-aq-off', 'temporal-aq-off+spatial-aq-on', 'spatial-aq-on',
    ])
    expect(() => enumerateMeasuredEncoderControlCombinations('svt_av1', ['lookahead-off'])).toThrow('incompatible')
    const nvenc = enumerateMeasuredEncoderControlCombinations('nvenc_h265', ['multipass-qres', 'multipass-fullres'], 2)
    expect(nvenc).toEqual(['multipass-qres', 'multipass-fullres'])
  })

  it('applies every validated member of a joined control without pass-through', () => {
    const args = ['-c:v', 'hevc_nvenc', 'output.mkv']
    applyMeasuredEncoderControl(args, 'nvenc_h265', 'lookahead-off+spatial-aq-on')
    expect(args).toEqual(['-c:v', 'hevc_nvenc', '-rc-lookahead', '0', '-spatial-aq', '1', 'output.mkv'])
    expect(() => applyMeasuredEncoderControl(['output.mkv'], 'nvenc_h265', 'not-a-control' as never)).toThrow('Unsupported')
  })
})

it('adds conditional NVENC knobs without scoring conflicting or unverified combinations', () => {
  const args = ['ffmpeg', '-spatial-aq', '0', '-rc-lookahead', '0', 'test.mkv']
  applyMeasuredEncoderControl(args, 'nvenc_av1', 'aq-12+lookahead-level-3')
  expect(args).toEqual(['ffmpeg', '-spatial-aq', '1', '-rc-lookahead', '32', '-aq-strength', '12', '-lookahead_level', '3', 'test.mkv'])
  expect(() => parseMeasuredEncoderControl('lookahead-off+lookahead-level-3', 'nvenc_h265')).toThrow('Conflicting')
  expect(() => parseMeasuredEncoderControl('b-frames-0+b-refs-middle', 'nvenc_av1')).toThrow('Conflicting')
  expect(() => parseMeasuredEncoderControl('weighted-prediction-on', 'svt_av1')).toThrow('incompatible')
  expect(enumerateMeasuredEncoderControlCombinations('nvenc_av1', ['aq-4','gop-120','weighted-prediction-on'], 3))
    .not.toContain('aq-4+gop-120+weighted-prediction-on')
})

it('uses native AV1 grain controls as distinct, mutually exclusive measured settings', () => {
  const svt = ['-svtav1-params', 'tune=0', 'sample.mkv']
  applyMeasuredEncoderControl(svt, 'svt_av1', 'svt-grain-8')
  expect(svt).toEqual(['-svtav1-params', 'tune=0:film-grain=8:film-grain-denoise=1', 'sample.mkv'])
  const aom = ['-c:v', 'libaom-av1', 'sample.mkv']
  applyMeasuredEncoderControl(aom, 'libaom_av1', 'aom-grain-8')
  expect(aom).toEqual(['-c:v', 'libaom-av1', '-denoise-noise-level', '8', 'sample.mkv'])
  const original = ['-c:v', 'libaom-av1', 'sample.mkv']
  applyMeasuredEncoderControl(original, 'libaom_av1', 'aom-grain-8-no-denoise')
  expect(original).toEqual(['-c:v', 'libaom-av1', '-denoise-noise-level', '8', '-aom-params', 'enable-dnl-denoising=0', 'sample.mkv'])
  expect(() => parseMeasuredEncoderControl('aom-grain-8+aom-grain-8-no-denoise', 'libaom_av1')).toThrow()
  expect(() => parseMeasuredEncoderControl('aom-grain-4+aom-grain-8', 'libaom_av1')).toThrow('Conflicting')
  expect(() => parseMeasuredEncoderControl('aom-grain-8', 'svt_av1')).toThrow('incompatible')
})

it('includes each available software AV1 encoder and its own grain family', () => {
  const devices = verifiedOptimizationDevices('av1', {
    gpus: [], deviceEncoders: { software: ['svt_av1', 'libaom_av1', 'x265'] },
  })
  expect(devices).toEqual([{ encoder: 'svt_av1' }, { encoder: 'libaom_av1' }])
  const catalogue = buildOptimStreamControlCatalogue(buildJointComparisonLadder('av1', devices), 8, true)
  expect(catalogue).toContainEqual(expect.objectContaining({ encoder: 'libaom_av1', measuredEncoderControl: 'aom-grain-8', measuredBitDepth: 10 }))
  expect(catalogue).toContainEqual(expect.objectContaining({ encoder: 'svt_av1', measuredEncoderControl: 'svt-grain-8-no-denoise', measuredBitDepth: 8 }))
  expect(catalogue).not.toContainEqual(expect.objectContaining({ encoder: 'libaom_av1', measuredEncoderControl: 'svt-grain-8' }))
})

it('excludes native grain synthesis from explicit removal without changing preserve-mode controls', () => {
  const devices = [{ encoder: 'svt_av1' }, { encoder: 'libaom_av1' }]
  const baseline = buildJointComparisonLadder('av1', devices)
  const preserve = buildOptimStreamControlCatalogue(baseline, 8, true)
  const removal = buildOptimStreamControlCatalogue(baseline, 8, true, 'remove')
  expect(preserve).toContainEqual(expect.objectContaining({ encoder: 'svt_av1', measuredEncoderControl: 'svt-grain-8' }))
  expect(preserve).toContainEqual(expect.objectContaining({ encoder: 'libaom_av1', measuredEncoderControl: 'aom-grain-8' }))
  expect(removal.every(row => row.measuredEncoderControl === undefined)).toBe(true)
  expect(removal).toContainEqual(expect.objectContaining({ encoder: 'libaom_av1', measuredBitDepth: 10 }))
})
