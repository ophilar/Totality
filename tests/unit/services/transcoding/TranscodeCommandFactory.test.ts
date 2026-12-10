import { describe, expect, it } from 'vitest'
import { TranscodeCommandFactory } from '../../../../src/main/services/transcoding/TranscodeCommandFactory'

describe('TranscodeCommandFactory output safety', () => {
  it('requires an explicit output mode and respects the chosen mode', () => {
    expect(() => TranscodeCommandFactory.resolveOutputMode(undefined)).toThrow('Transcode output mode must be explicitly selected.')
    expect(TranscodeCommandFactory.resolveOutputMode('replace')).toBe('replace')
    expect(TranscodeCommandFactory.resolveOutputMode('copy')).toBe('copy')
  })
})

describe('TranscodeCommandFactory builder resolution', () => {
  it('returns NvidiaCommandBuilder for NVIDIA vendor', () => {
    const builder = TranscodeCommandFactory.getBuilder('NVIDIA', { useGpu: true })
    expect(builder.constructor.name).toBe('NvidiaCommandBuilder')
  })

  it('returns IntelCommandBuilder for Intel vendor', () => {
    const builder = TranscodeCommandFactory.getBuilder('Intel', { useGpu: true })
    expect(builder.constructor.name).toBe('IntelCommandBuilder')
  })

  it('returns SoftwareCommandBuilder when GPU is not requested', () => {
    const builder = TranscodeCommandFactory.getBuilder(undefined, { useGpu: false })
    expect(builder.constructor.name).toBe('SoftwareCommandBuilder')
  })

  it('returns AmdCommandBuilder for AMD vendor', () => {
    expect(TranscodeCommandFactory.getBuilder('AMD', { useGpu: true }).constructor.name).toBe('AmdCommandBuilder')
  })

  it('returns AppleCommandBuilder for Apple vendor', () => {
    expect(TranscodeCommandFactory.getBuilder('Apple', { useGpu: true }).constructor.name).toBe('AppleCommandBuilder')
  })

  it('throws when GPU is requested without a valid vendor', () => {
    expect(() => TranscodeCommandFactory.getBuilder(undefined, { useGpu: true })).toThrow(/GPU transcoding was requested, but no valid GPU vendor was provided/)
  })
})

describe('TranscodeCommandFactory reviewed encoding command', () => {
  const args = ['-c:v', 'libx265', '<output>']

  it('accepts a command matching its reviewed encoder and target codec', () => {
    expect(() => TranscodeCommandFactory.assertEncodingCommand(args, 'x265', 'hevc')).not.toThrow()
  })

  it('rejects a persisted command with a missing encoder', () => {
    expect(() => TranscodeCommandFactory.assertEncodingCommand(args, undefined, 'hevc')).toThrow('Reviewed command has no matching video encoder')
  })

  it('rejects a command with a different video encoder', () => {
    expect(() => TranscodeCommandFactory.assertEncodingCommand(args, 'nvenc_h265', 'hevc')).toThrow('Reviewed command does not match its approved video encoder')
  })
})


describe('shared measured candidate configuration', () => {
  const gpu = { id: 'gpu-1', name: 'NVIDIA', vendor: 'NVIDIA' as const, encoderDeviceSelector: { kind: 'nvenc' as const, index: 1 } }
  const hardware = { encoder: 'nvenc_h265', gpuId: gpu.id, preset: 'p6', quality: 24, measuredBitDepth: 10 as const }
  it('maps a measured coordinate while preserving caller-owned options', () => {
    expect(TranscodeCommandFactory.resolveMeasuredCandidateOptions(hardware, [gpu], {
      targetCodec: 'hevc', encoderPolicy: 'automatic', grainPolicy: 'preserve', outputMode: 'copy', crf: 18,
    })).toMatchObject({
      encoder: 'nvenc_h265', useGpu: true, gpuId: gpu.id, gpuDeviceSelector: gpu.encoderDeviceSelector,
      targetCodec: 'hevc', preset: 'p6', crf: 24, measuredBitDepth: 10,
      encoderPolicy: 'automatic', grainPolicy: 'preserve', outputMode: 'copy',
    })
  })
  it('clears stale hardware options for a software coordinate', () => {
    const result = TranscodeCommandFactory.resolveMeasuredCandidateOptions({ encoder: 'x265', preset: 'slow', quality: 22 }, [gpu],
      { useGpu: true, gpuId: gpu.id, gpuDeviceSelector: gpu.encoderDeviceSelector })
    expect(result).toMatchObject({ encoder: 'x265', useGpu: false, targetCodec: 'hevc', crf: 22 })
    expect(result.gpuId).toBeUndefined()
    expect(result.gpuDeviceSelector).toBeUndefined()
  })
  it('rejects inconsistent codec and device assignments', () => {
    expect(() => TranscodeCommandFactory.resolveMeasuredCandidateOptions(hardware, [gpu], { targetCodec: 'av1' })).toThrow('matching target encoder')
    expect(() => TranscodeCommandFactory.resolveMeasuredCandidateOptions(hardware, [], {})).toThrow('verified device assignment')
    expect(() => TranscodeCommandFactory.resolveMeasuredCandidateOptions(hardware, [{ ...gpu, encoderDeviceSelector: undefined }], {})).toThrow('verified device assignment')
    expect(() => TranscodeCommandFactory.resolveMeasuredCandidateOptions(hardware, [{ ...gpu, vendor: 'Intel' }], {})).toThrow('verified device assignment')
    expect(() => TranscodeCommandFactory.resolveMeasuredCandidateOptions({ ...hardware, encoder: 'x265' }, [gpu], {})).toThrow('verified device assignment')
  })
})
