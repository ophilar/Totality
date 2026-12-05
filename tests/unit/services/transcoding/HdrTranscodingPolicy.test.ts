import { describe, expect, it } from 'vitest'
import type { FileAnalysisResult } from '@main/services/MediaFileAnalyzer'
import { buildHdrMetadataArgs, validateHdrTranscode } from '@main/services/transcoding/HdrTranscodingPolicy'

const conversion = {
  container: 'mkv', width: 1920, height: 1080, bitDepth: 10, profile: 'Main', level: 40, hdrFormat: 'HDR10',
  videoFilter: 'test-filter', inputArgs: [], maximumVideoBitrate: 5_000_000, audio: [], changes: [],
} as const satisfies Omit<import('@main/services/transcoding/TargetTranscodePlan').TargetTranscodePlan, 'inputArgs' | 'audio' | 'changes'> & { inputArgs: []; audio: []; changes: [] }

function analysis(hdrFormat: string): FileAnalysisResult {
  return { video: { hdrFormat, colorSpace: 'bt2020nc', colorPrimaries: 'bt2020', colorTransfer: '' } } as FileAnalysisResult
}

describe('HDR transcode policy', () => {
  it('preserves HLG transfer metadata during encoding', () => {
    expect(validateHdrTranscode(analysis('HLG'), { optimizationMode: 'transcode' })).toBeUndefined()
    expect(buildHdrMetadataArgs(analysis('HLG'), { optimizationMode: 'transcode' })).toEqual([
      '-colorspace', 'bt2020nc', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67'
    ])
  })

  it.each([5, undefined])('blocks protected Dolby Vision profile %s even with an explicit target conversion', dolbyVisionProfile => {
    const source = analysis('Dolby Vision')
    source.video!.dolbyVisionProfile = dolbyVisionProfile
    expect(() => validateHdrTranscode(source, { optimizationMode: 'transcode', targetConversion: conversion }))
      .toThrow('Dolby Vision')
    expect(validateHdrTranscode(source, { optimizationMode: 'remux_only' })).toBeUndefined()
  })

  it('keeps deliberately approved non-profile-5 derivatives distinct from preserving Dolby Vision', () => {
    const source = analysis('Dolby Vision')
    source.video!.dolbyVisionProfile = 8
    expect(validateHdrTranscode(source, { optimizationMode: 'transcode', targetConversion: conversion })).toBeUndefined()
    expect(() => validateHdrTranscode(source, { optimizationMode: 'transcode' })).toThrow('dynamic HDR metadata cannot be preserved')
  })


  it.each(['Dolby Vision', 'HDR10+'])('rejects %s encoding without an explicit conversion', hdrFormat => {
    expect(() => validateHdrTranscode(analysis(hdrFormat), { optimizationMode: 'transcode' })).toThrow('transcoding is not supported')
  })
})
