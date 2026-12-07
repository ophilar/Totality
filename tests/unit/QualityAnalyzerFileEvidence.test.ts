import { describe, it, expect, beforeEach, vi } from 'vitest'
import { QualityAnalyzer } from '../../src/main/services/QualityAnalyzer'
import { FFPROBE_METADATA_VERSION } from '../../src/main/services/utils/ffprobeParser'
import type { MediaItem } from '../../src/main/types/database'

const mockGetMediaItemByPath = vi.fn()
const mockUpdateDeepAnalysisByPath = vi.fn()

vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: vi.fn(() => ({
    getSetting: vi.fn(() => null),
    getSettingsByPrefix: vi.fn(() => ({})),
    upsertQualityScore: vi.fn(),
    media: {
      getItemByPath: mockGetMediaItemByPath,
      updateDeepAnalysisByPath: mockUpdateDeepAnalysisByPath,
    },
  })),
}))

const mockAnalyzeCompleteFile = vi.fn()

vi.mock('../../src/main/services/MediaFileAnalyzer', () => ({
  getMediaFileAnalyzer: vi.fn(() => ({
    analyzeCompleteFile: mockAnalyzeCompleteFile,
  })),
}))

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(async () => ({
    size: 1048576,
    mtimeMs: 1700000000000,
    ctimeMs: 1700000000300,
    ino: 15,
  })),
}))

describe('QualityAnalyzer - File Evidence Analysis Caching', () => {
  let analyzer: QualityAnalyzer

  beforeEach(() => {
    vi.clearAllMocks()
    analyzer = new QualityAnalyzer()
  })

  it('throws an error if media item has no file_path', async () => {
    const item: MediaItem = {
      plex_id: '1',
      title: 'Movie without path',
      type: 'movie',
      file_path: '',
      file_size_bytes: 1000,
      duration: 5000,
      resolution: '1080p',
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      video_bitrate_kbps: 5000,
      audio_codec: 'aac',
      audio_channels: 2,
      audio_bitrate: 192,
    }

    await expect(analyzer.analyzeMediaItemFileEvidence(item)).rejects.toThrow('has no local file path')
  })

  it('rejects malformed persisted deep analysis instead of reusing it', async () => {
    const item: MediaItem = {
      plex_id: 'malformed',
      title: 'Malformed cache',
      type: 'movie',
      file_path: '/media/movies/Malformed.mkv',
      file_size_bytes: 1048576,
      duration: 5000,
      resolution: '1080p',
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      video_bitrate_kbps: 5000,
      audio_codec: 'aac',
      audio_channels: 2,
      audio_bitrate: 192,
      deep_analysis: '{not-json',
    }
    mockGetMediaItemByPath.mockResolvedValue(item)

    await expect(analyzer.analyzeMediaItemFileEvidence(item)).rejects.toThrow('Stored deep analysis for /media/movies/Malformed.mkv is malformed JSON')
    expect(mockAnalyzeCompleteFile).not.toHaveBeenCalled()
  })

  it('reuses cached deep analysis only with complete source identity', async () => {
    const cachedAnalysis = {
      success: true,
      metadataProbeVersion: FFPROBE_METADATA_VERSION,
      filePath: '/media/movies/Test.mkv',
      fileAnalysisFingerprint: {
        size: 1048576,
        mtimeMs: 1700000000000,
        ctimeMs: 1700000000300,
        ino: 15,
      },
      analysisOptions: {
        scanBitrate: true,
        detectVolume: true,
      },
      video: {
        index: 0,
        codec: 'hevc',
        height: 2160,
        width: 3840,
        bitrate: 18000,
        hdrFormat: 'HDR10',
        bitDepth: 10,
      },
      audioTracks: [
        {
          index: 1,
          codec: 'truehd',
          channels: 8,
          bitrate: 4500,
          isDefault: true,
          hasObjectAudio: true,
        },
      ],
      subtitleTracks: [],
    }

    const item: MediaItem = {
      plex_id: '10',
      title: 'Cached Movie',
      type: 'movie',
      file_path: '/media/movies/Test.mkv',
      file_size_bytes: 1048576,
      duration: 7200000,
      resolution: '4K',
      width: 3840,
      height: 2160,
      video_codec: 'hevc',
      video_bitrate_kbps: 18000,
      audio_codec: 'truehd',
      audio_channels: 8,
      audio_bitrate: 4500,
      deep_analysis: JSON.stringify(cachedAnalysis),
      deep_analysis_at: new Date().toISOString(),
    }

    mockGetMediaItemByPath.mockReturnValue(item)

    const result = await analyzer.analyzeMediaItemFileEvidence(item)

    expect(mockAnalyzeCompleteFile).not.toHaveBeenCalled()
    expect(result.analysis.video?.codec).toBe('hevc')
    expect((await analyzer.analyzeMediaItem(item, result.analysis)).quality_tier).toBe('4K')
  })

  it('refreshes an unchanged legacy HEVC cache before relying on Dolby Vision metadata', async () => {
    const filePath = '/media/movies/Legacy HDR.mp4'
    const previous = {
      success: true, filePath, video: { codec: 'hevc', bitDepth: 10 }, audioTracks: [], subtitleTracks: [],
      fileAnalysisFingerprint: { size: 1048576, mtimeMs: 1700000000000, ctimeMs: 1700000000300, ino: 15 },
      analysisOptions: { scanBitrate: true, detectVolume: true },
      optimizationMeasurement: { cacheKey: 'stale-prediction' },
    }
    const item = { id: 42, file_path: filePath, deep_analysis: JSON.stringify(previous) } as MediaItem
    mockGetMediaItemByPath.mockResolvedValue(item)
    mockAnalyzeCompleteFile.mockResolvedValue({
      ...previous, optimizationMeasurement: undefined, metadataProbeVersion: FFPROBE_METADATA_VERSION,
      video: { ...previous.video, hdrFormat: 'Dolby Vision', dolbyVisionProfile: 5 },
    })
    const { analysis } = await analyzer.analyzeMediaItemFileEvidence(item, undefined, { persist: false })
    expect(mockAnalyzeCompleteFile).toHaveBeenCalledOnce()
    expect(analysis.video).toMatchObject({ hdrFormat: 'Dolby Vision', dolbyVisionProfile: 5 })
    expect(analysis.optimizationMeasurement).toBeUndefined()
    expect(mockUpdateDeepAnalysisByPath).not.toHaveBeenCalled()
  })


  it('refreshes legacy size/mtime-only evidence rather than assuming it matches a replaced file', async () => {
    const filePath = '/media/movies/Legacy.mkv'
    const item = {
      plex_id: 'legacy', title: 'Legacy', type: 'movie', file_path: filePath,
      file_size_bytes: 1048576, duration_ms: 60_000,
      deep_analysis: JSON.stringify({
        success: true, filePath,
        fileAnalysisFingerprint: { size: 1048576, mtimeMs: 1700000000000 },
        analysisOptions: { scanBitrate: true, detectVolume: true },
      }),
    } as MediaItem
    mockGetMediaItemByPath.mockReturnValue(item)
    mockAnalyzeCompleteFile.mockResolvedValue({
      success: true, filePath, durationMs: 60_000,
      audioTracks: [], subtitleTracks: [],
    })
    const { analysis } = await analyzer.analyzeMediaItemFileEvidence(item)
    expect(mockAnalyzeCompleteFile).toHaveBeenCalledTimes(1)
    expect(analysis.fileAnalysisFingerprint).toEqual({
      size: 1048576, mtimeMs: 1700000000000, ctimeMs: 1700000000300, ino: 15,
    })
  })

  it('does not carry reviewed measurements across a different path with the same stat identity', async () => {
    const filePath = '/media/movies/Current.mkv'
    const item = {
      plex_id: 'different-path', title: 'Current', type: 'movie', file_path: filePath,
      deep_analysis: JSON.stringify({
        success: true, filePath: '/media/movies/Other.mkv',
        fileAnalysisFingerprint: { size: 1048576, mtimeMs: 1700000000000, ctimeMs: 1700000000300, ino: 15 },
        analysisOptions: { scanBitrate: true, detectVolume: true },
        optimizationMeasurement: { preflightId: 'other-review', cacheKey: 'other-cache' },
        audioTracks: [], subtitleTracks: [],
      }),
    } as MediaItem
    mockGetMediaItemByPath.mockReturnValue(item)
    mockAnalyzeCompleteFile.mockResolvedValue({ success: true, filePath, audioTracks: [], subtitleTracks: [] })
    const { analysis } = await analyzer.analyzeMediaItemFileEvidence(item)
    expect(mockAnalyzeCompleteFile).toHaveBeenCalledTimes(1)
    expect(analysis.optimizationMeasurement).toBeUndefined()
    expect(mockUpdateDeepAnalysisByPath.mock.calls[0][1].optimizationMeasurement).toBeUndefined()
  })

  it('runs deep analysis and persists fingerprint when no cache matches', async () => {
    const item: MediaItem = {
      plex_id: '20',
      title: 'Unanalyzed Movie',
      type: 'movie',
      file_path: '/media/movies/NewMovie.mkv',
      file_size_bytes: 1048576,
      duration: 7200000,
      resolution: '1080p',
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      video_bitrate_kbps: 8000,
      audio_codec: 'dts',
      audio_channels: 6,
      audio_bitrate: 1500,
    }

    mockGetMediaItemByPath.mockReturnValue(item)
    mockAnalyzeCompleteFile.mockResolvedValue({
      success: true,
      filePath: '/media/movies/NewMovie.mkv',
      video: {
        index: 0,
        codec: 'h264',
        height: 1080,
        width: 1920,
        bitrate: 8000,
      },
      audioTracks: [
        {
          index: 1,
          codec: 'dts',
          channels: 6,
          bitrate: 1500,
          isDefault: true,
          hasObjectAudio: false,
        },
      ],
      subtitleTracks: [],
    })

    const result = await analyzer.analyzeMediaItemFileEvidence(item)

    expect(mockAnalyzeCompleteFile).toHaveBeenCalledWith('/media/movies/NewMovie.mkv', {
      scanBitrate: true,
      detectVolume: true,
      includePacketMetrics: true,
      signal: undefined,
    })
    expect(mockUpdateDeepAnalysisByPath).toHaveBeenCalled()
    const saved = mockUpdateDeepAnalysisByPath.mock.calls[0][1]
    expect(saved.fileAnalysisFingerprint).toEqual({
      size: 1048576, mtimeMs: 1700000000000, ctimeMs: 1700000000300, ino: 15,
    })
    expect((await analyzer.analyzeMediaItem(item, result.analysis)).quality_tier).toBe('1080p')
  })
})
