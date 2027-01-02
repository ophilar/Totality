import { describe, expect, it } from 'vitest'
import { appendStreamMappingArgs, buildStreamSelectionPlan, getPlannedAudioStreams } from '../../../../src/main/services/transcoding/StreamSelectionPlan'
import { verifyCompletedOutputMetadata, verifyPlannedStreams } from '../../../../src/main/services/transcoding/VerifyPlannedStreams'
import type { FileAnalysisResult } from '../../../../src/main/services/MediaFileAnalyzer'

const analysis = {
  success: true,
  filePath: 'episode.mkv',
  video: { index: 0, codec: 'hevc', width: 1920, height: 1080 },
  audioTracks: [
    { index: 1, codec: 'truehd', language: 'jpn', channels: 8, isDefault: true, hasObjectAudio: true },
    { index: 2, codec: 'ac3', language: 'eng', channels: 6, isDefault: false, hasObjectAudio: false },
    { index: 3, codec: 'ac3', language: 'spa', channels: 6, isDefault: false, hasObjectAudio: false }
  ],
  subtitleTracks: [
    { index: 4, codec: 'subrip', language: 'eng', isDefault: true, isForced: false },
    { index: 5, codec: 'subrip', language: 'heb', isDefault: false, isForced: false },
    { index: 6, codec: 'subrip', language: 'fre', isDefault: false, isForced: false },
    { index: 7, codec: 'subrip', language: 'jpn', isDefault: false, isForced: true }
  ]
} as FileAnalysisResult

describe('buildStreamSelectionPlan', () => {
  it('recognizes localized Japanese and English language tags in original-language selection', () => {
    const source = { ...analysis, audioTracks: [
      { ...analysis.audioTracks[0], codec: 'flac', language: '日本語', hasObjectAudio: false },
      { ...analysis.audioTracks[1], language: 'English' },
    ] } as FileAnalysisResult
    const plan = buildStreamSelectionPlan(source, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'jpn', subtitle: 'all' },
    })
    expect(plan.audioStreamIndexes).toEqual([1])
    expect(getPlannedAudioStreams(source, plan)).toEqual([
      { index: 1, action: 'keep' },
      { index: 2, action: 'remove' },
    ])
  })

  it('refuses to discard the only primary audio while keeping protected commentary', () => {
    const source = { ...analysis, audioTracks: [
      { ...analysis.audioTracks[0], language: 'eng', title: 'Commentary', hasObjectAudio: false, isCommentary: true },
      { ...analysis.audioTracks[1], language: 'jpn' },
    ] } as FileAnalysisResult
    expect(() => buildStreamSelectionPlan(source, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'eng', subtitle: 'all' },
    })).toThrow('No primary audio stream matches original language eng')
  })

  it('reports conversions from the executable stream plan and never converts removed tracks', () => {
    const plan = buildStreamSelectionPlan(analysis, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'jpn', subtitle: 'all' },
    })
    expect(getPlannedAudioStreams(analysis, plan, [
      { sourceIndex: 1, codec: 'aac' },
      { sourceIndex: 2, codec: 'aac' },
    ])).toEqual([
      { index: 1, action: 'convert', targetCodec: 'aac' },
      { index: 2, action: 'remove' },
      { index: 3, action: 'remove' },
    ])
  })

  it('rejects undetermined original-language metadata', () => {
    expect(() => buildStreamSelectionPlan(analysis, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'und', subtitle: 'all' },
    })).toThrow('A known original language is required')
  })
  it('rejects original-language selection when a retained audio track has no reliable language', () => {
    const untaggedAnalysis: FileAnalysisResult = {
      ...analysis,
      audioTracks: analysis.audioTracks.map(({ language: _language, ...track }) => track)
    }
    expect(() => buildStreamSelectionPlan(untaggedAnalysis, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'xx', subtitle: 'all' }
    })).toThrow('has no reliable language tag')
  })
  it('copies every detected audio and subtitle stream by default', () => {
    expect(buildStreamSelectionPlan(analysis, {})).toEqual({
      audioStreamIndexes: [1, 2, 3],
      subtitleStreamIndexes: [4, 5, 6, 7],
      defaultSubtitle: 'preserve'
    })
  })

  it('retains every subtitle when no language whitelist is selected', () => {
    expect(buildStreamSelectionPlan(analysis, {
      streamSelection: { audio: 'all', subtitle: 'all', subtitleLanguageWhitelist: [] },
    }).subtitleStreamIndexes).toEqual([4, 5, 6, 7])
  })

  it('applies selected audio conversions to the output stream mapping', () => {
    const args: string[] = []

    appendStreamMappingArgs(args, analysis, {
      audioConversions: [{ sourceIndex: 2, codec: 'aac', bitrateKbps: 192, channels: 6 }],
    })

    expect(args).toContain('-c:a:1')
    expect(args).toContain('aac')
    expect(args).toContain('-b:a:1')
    expect(args).toContain('192k')
    expect(args).toContain('-ac:a:1')
    expect(args).toContain('6')
  })

  it('sets one selected subtitle as the output default', () => {
    expect(buildStreamSelectionPlan(analysis, {
      streamSelection: { audio: 'all', subtitle: 'all', defaultSubtitle: { language: 'heb' } }
    }).defaultSubtitle).toBe(5)
  })

  it('edits only the default subtitle disposition on retained streams', () => {
    const args: string[] = []
    appendStreamMappingArgs(args, analysis, {
      streamSelection: { audio: 'all', subtitle: 'all', defaultSubtitle: { language: 'heb' } }
    })
    expect(args.slice(-8)).toEqual([
      '-disposition:s:0', '-default', '-disposition:s:1', '+default',
      '-disposition:s:2', '-default', '-disposition:s:3', '-default',
    ])
  })

  it('preserves an explicitly absent source subtitle default instead of letting FFmpeg add one', () => {
    const args: string[] = []
    const noDefault = { ...analysis, subtitleTracks: analysis.subtitleTracks.map(track => ({ ...track, isDefault: false })) }
    appendStreamMappingArgs(args, noDefault, {})
    expect(args.slice(-8)).toEqual([
      '-disposition:s:0', '-default', '-disposition:s:1', '-default',
      '-disposition:s:2', '-default', '-disposition:s:3', '-default',
    ])
  })

  it('rejects a requested audio stream that does not exist in the analyzed inventory', () => {
    const noProtectedAnalysis: FileAnalysisResult = {
      ...analysis,
      audioTracks: [
        { index: 1, codec: 'ac3', language: 'jpn', channels: 6, isDefault: true, hasObjectAudio: false },
        { index: 2, codec: 'ac3', language: 'eng', channels: 6, isDefault: false, hasObjectAudio: false }
      ]
    }
    expect(() => buildStreamSelectionPlan(noProtectedAnalysis, {
      streamSelection: { audio: 'original-and-protected', originalLanguage: 'xx', subtitle: 'all' }
    })).toThrow('No audio stream matches original language xx')
  })

  it('rejects default subtitle if it points to a stream excluded by subtitleLanguageWhitelist', () => {
    expect(() => buildStreamSelectionPlan(analysis, {
      streamSelection: {
        audio: 'all',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['eng'],
        defaultSubtitle: { language: 'heb' }
      }
    })).toThrow('Subtitle policy resolved to 0 tracks; exactly one is required')
  })

  it('filters subtitle tracks according to subtitleLanguageWhitelist independently of audio tracks', () => {
    const plan = buildStreamSelectionPlan(analysis, {
      streamSelection: {
        audio: 'original-and-protected',
        originalLanguage: 'jpn',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['en', 'he']
      }
    })

    // Audio: Japanese audio (1) matches original, audio description / object audio if any
    expect(plan.audioStreamIndexes).toEqual([1])

    // Subtitles: eng (4) and heb (5) match whitelist; jpn (7) is forced so it is included; fre (6) is dropped
    expect(plan.subtitleStreamIndexes).toEqual([4, 5, 7])
  })

  it('normalizes 2-letter and 3-letter language codes in subtitle whitelist', () => {
    const plan = buildStreamSelectionPlan(analysis, {
      streamSelection: {
        audio: 'all',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['FRA']
      }
    })

    // fre (6) matches FRA, jpn (7) is forced
    expect(plan.subtitleStreamIndexes).toEqual([6, 7])
  })

  it('includes forced subtitle tracks even when their language is not in the whitelist', () => {
    const plan = buildStreamSelectionPlan(analysis, {
      streamSelection: {
        audio: 'all',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['heb']
      }
    })

    // heb (5) is whitelisted, jpn (7) is forced (even though Japanese is not in whitelist)
    expect(plan.subtitleStreamIndexes).toEqual([5, 7])
  })

  it('handles empty subtitle tracks matching whitelist when none match and none are forced', () => {
    const analysisNoForced: FileAnalysisResult = {
      ...analysis,
      subtitleTracks: [
        { index: 4, codec: 'subrip', language: 'spa', isDefault: false, isForced: false }
      ]
    }

    const plan = buildStreamSelectionPlan(analysisNoForced, {
      streamSelection: {
        audio: 'all',
        subtitle: 'all',
        subtitleLanguageWhitelist: ['eng']
      }
    })

    expect(plan.subtitleStreamIndexes).toEqual([])
  })
})

describe('published subtitle default disposition', () => {
  it.each(['preserve', 'none', 'jpn'] as const)('enforces the retained default against %s', choice => {
    const options = { streamSelection: { audio: 'all' as const, subtitle: 'all' as const,
      defaultSubtitle: choice === 'jpn' ? { language: choice } : choice } }
    const expected = { ...analysis, subtitleTracks: analysis.subtitleTracks.map(track => ({
      ...track, isDefault: choice === 'preserve' ? track.isDefault : choice === 'jpn' && track.language === choice,
    })) }
    expect(() => verifyPlannedStreams(analysis, expected, options, { encoder: 'copy' })).not.toThrow()
    const wrong = { ...expected, subtitleTracks: expected.subtitleTracks.map((track, index) => ({
      ...track, isDefault: index === 0 ? !track.isDefault : track.isDefault,
    })) }
    expect(() => verifyPlannedStreams(analysis, wrong, options, { encoder: 'copy' })).toThrow(/subtitle stream .*default disposition/i)
  })
})
describe('OptimStream selected output metadata', () => {
  it('defers the codec decision only for selected engine output and keeps local publication checks', () => {
    const media = { ...analysis, video: { ...analysis.video!, durationMs: 1000, timestampPrecisionMs: 1 },
      audioTracks: analysis.audioTracks.map(track => ({ ...track, durationMs: 1000, timestampPrecisionMs: 1 })) }
    const request = { sourceAnalysis: media, timingAnalysis: media, outputAnalysis: media,
      options: { optimizationMode: 'transcode', targetCodec: 'hevc' } as const,
      params: { encoder: 'optimstream', expectedAudioCount: media.audioTracks.length, expectedSubtitleCount: media.subtitleTracks.length } }
    const selected = { ...request, codecDecision: 'optimstream-receipt' } as const
    expect(() => verifyCompletedOutputMetadata(request)).toThrow('Same-codec video recompression')
    expect(() => verifyCompletedOutputMetadata({ ...selected, params: { ...selected.params, encoder: 'x265' } }))
      .toThrow('Same-codec video recompression')
    expect(verifyCompletedOutputMetadata(selected)).toEqual({ sourceVideoDurationMs: 1000 })
    for (const [outputAnalysis, error] of [
      [{ ...media, video: { ...media.video, codec: 'av1' } }, 'approved video codec'],
      [{ ...media, audioTracks: [] }, 'audio streams'],
      [{ ...media, video: { ...media.video, durationMs: 500 } }, 'video duration'],
    ] as const) expect(() => verifyCompletedOutputMetadata({ ...selected, outputAnalysis })).toThrow(error)
  })
})
