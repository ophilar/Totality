import { describe, expect, it } from 'vitest'
import {
  OPTIMIZATION_VIDEO_CODECS,
  DEFAULT_OPTIMIZATION_VIDEO_CODEC,
  chooseOptimizationVideoCodec,
  getOptimizationVideoCodec,
  playbackProfileSupportsOptimizationCodec,
  calibrationCodecStages,
  calibrationStagesForSource,
  assertVideoCodecConversion,
  isSameVideoCodec,
  preservesVideoForSavings,
} from '@main/services/transcoding/OptimizationCodecPolicy'

describe('optimization codec policy', () => {
  it('rejects normalized same-codec conversions, regardless of alias', () => {
    for (const source of ['hevc', 'H.265', 'x265', 'h265']) {
      expect(isSameVideoCodec(source, 'hevc')).toBe(true)
      expect(() => assertVideoCodecConversion(source, 'hevc')).toThrow('Same-codec video recompression is prohibited')
    }
    expect(() => assertVideoCodecConversion('av01', 'av1')).toThrow('Same-codec video recompression is prohibited')
    expect(() => assertVideoCodecConversion('h264', 'hevc')).not.toThrow()
    expect(() => assertVideoCodecConversion('hevc', 'av1')).not.toThrow()
    expect(() => assertVideoCodecConversion(undefined, 'hevc')).toThrow('verified source video codec')
  })
  it('preserves newer codecs for savings without removing explicit compatibility conversions', () => {
    expect(preservesVideoForSavings('av01', 'hevc')).toBe(true)
    expect(preservesVideoForSavings('av01', 'av1')).toBe(true)
    expect(preservesVideoForSavings('h264', 'hevc')).toBe(false)
    expect(preservesVideoForSavings('hevc', 'av1')).toBe(false)
    expect(() => assertVideoCodecConversion('av01', 'hevc')).not.toThrow()
  })

  it('calibrates forward conversions without enabling AV1 implicitly', () => {
    expect(calibrationCodecStages(false).map(stage => stage.stage)).toEqual(['measuring-h264-to-hevc'])
    expect(calibrationCodecStages(true).map(stage => stage.stage)).toEqual([
      'measuring-h264-to-hevc', 'measuring-h264-to-av1', 'measuring-hevc-to-av1',
    ])
    expect(calibrationStagesForSource('h264', true).map(stage => stage.targetCodec)).toEqual(['hevc', 'av1'])
    expect(calibrationStagesForSource('h.265', true).map(stage => stage.targetCodec)).toEqual(['av1'])
    expect(calibrationStagesForSource('hevc', false)).toEqual([])
    expect(calibrationStagesForSource('av1', true)).toEqual([])
    expect(calibrationStagesForSource(undefined, true)).toEqual([])
  })
  it('has unique supported targets with an explicit default', () => {
    const codecs = OPTIMIZATION_VIDEO_CODECS.map(codec => codec.value)
    expect(new Set(codecs).size).toBe(codecs.length)
    expect(codecs).toContain(DEFAULT_OPTIMIZATION_VIDEO_CODEC)
    expect(getOptimizationVideoCodec('hevc').softwareEncoder).toBe('x265')
    expect(getOptimizationVideoCodec('av1').softwareEncoder).toBe('svt_av1')
  })

  it('preserves the user-selected HEVC codec when AV1 is also supported', () => {
    expect(chooseOptimizationVideoCodec('hevc', ['hevc', 'av1'])).toBe('hevc')
    expect(chooseOptimizationVideoCodec('av1', ['hevc', 'av1'])).toBe('av1')
    expect(chooseOptimizationVideoCodec('av1', ['hevc'])).toBe('hevc')
    expect(chooseOptimizationVideoCodec('', [])).toBe('')
  })

  it('checks playback compatibility using normalized codec identities', () => {
    expect(playbackProfileSupportsOptimizationCodec('hevc', ['h.265'])).toBe(true)
    expect(playbackProfileSupportsOptimizationCodec('av1', ['h.265'])).toBe(false)
    expect(playbackProfileSupportsOptimizationCodec('av1')).toBe(true)
  })
})
