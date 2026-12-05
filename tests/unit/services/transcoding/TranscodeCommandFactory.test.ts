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
