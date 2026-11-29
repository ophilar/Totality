import { describe, expect, it } from 'vitest'
import { TranscodeCommandFactory } from '../../../../src/main/services/transcoding/TranscodeCommandFactory'

describe('TranscodeCommandFactory output safety', () => {
  it('honors explicit direct replacement for a lossy transcode', () => {
    expect(TranscodeCommandFactory.resolveOutputMode('replace', 'hevc_nvenc')).toBe('replace')
  })

  it('permits direct replacement only for the verified stream-copy encoder', () => {
    expect(TranscodeCommandFactory.resolveOutputMode('replace', 'copy')).toBe('replace')
  })

  it('honors explicit replacement for a custom-argument remux', () => {
    expect(TranscodeCommandFactory.resolveOutputMode('replace', 'copy', true)).toBe('replace')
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

  it('returns StreamRemuxCommandBuilder for remux_only mode', () => {
    const builder = TranscodeCommandFactory.getBuilder('NVIDIA', { optimizationMode: 'remux_only' })
    expect(builder.constructor.name).toBe('StreamRemuxCommandBuilder')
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
