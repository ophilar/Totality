import { describe, it, expect, vi } from 'vitest'

const mockGetMediaItemByPath = vi.hoisted(() => vi.fn())
const mockGetMusicTrackByPath = vi.hoisted(() => vi.fn())
const mockDeleteMediaItem = vi.hoisted(() => vi.fn())
const mockDeleteMusicTrack = vi.hoisted(() => vi.fn())
const mockUpdateSourceScanTime = vi.hoisted(() => vi.fn())
const mockGetMediaItems = vi.hoisted(() => vi.fn())
const mockParseMusic = vi.hoisted(() => vi.fn())
const mockGetSetting = vi.hoisted(() => vi.fn((key: string) => key === 'ffprobe_batch_size' ? '25' : 'false'))

// Mock all heavy dependencies of LocalFolderProvider module
vi.mock('fs', () => ({
  default: { existsSync: vi.fn(), statSync: vi.fn() },
  existsSync: vi.fn(),
  statSync: vi.fn(),
  promises: { readdir: vi.fn(), stat: vi.fn() },
}))
vi.mock('fs/promises', () => ({
  default: { readdir: vi.fn(), stat: vi.fn() },
  readdir: vi.fn(),
  stat: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp') },
}))
vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: vi.fn(() => ({
    getSetting: mockGetSetting,
    getMediaItemByPath: mockGetMediaItemByPath,
    getMusicTrackByPath: mockGetMusicTrackByPath,
    deleteMediaItem: mockDeleteMediaItem,
    deleteMusicTrack: mockDeleteMusicTrack,
    updateSourceScanTime: mockUpdateSourceScanTime,
    getMediaItems: mockGetMediaItems,
    getItemVersionsForMediaIds: vi.fn(() => new Map()),
    startBatch: vi.fn(),
    endBatch: vi.fn(),
  })),
}))
vi.mock('../../src/main/services/QualityAnalyzer', () => ({
  getQualityAnalyzer: vi.fn(() => ({ loadThresholdsFromDatabase: vi.fn().mockResolvedValue(undefined), isHighResolutionAudio: vi.fn().mockReturnValue(false) })),
}))
vi.mock('../../src/main/services/MediaFileAnalyzer', () => ({
  getMediaFileAnalyzer: vi.fn(() => ({})),
}))
vi.mock('../../src/main/services/FileNameParser', () => ({
  getFileNameParser: vi.fn(() => ({
    isVideoFile: vi.fn(() => true),
    isAudioFile: vi.fn(() => true),
    parseMusic: mockParseMusic,
  })),
}))
vi.mock('../../src/main/services/TMDBService', () => ({
  getTMDBService: vi.fn(() => ({})),
}))
vi.mock('../../src/main/services/LoggingService', () => ({
  getLoggingService: vi.fn(() => ({ verbose: vi.fn(), warn: vi.fn(), info: vi.fn() })),
}))
vi.mock('../../src/main/services/MusicBrainzService', () => ({
  getMusicBrainzService: vi.fn(() => ({})),
}))
vi.mock('../../src/main/services/MediaNormalizer', () => ({
  normalizeVideoCodec: vi.fn((c: string) => c),
  normalizeResolution: vi.fn(() => '1080p'),
  normalizeAudioCodec: vi.fn((c: string) => c),
}))

import * as fs from 'fs'
import { getDatabase } from '@main/database/getDatabase'
import { getMediaFileAnalyzer } from '@main/services/MediaFileAnalyzer'
import { getFileNameParser } from '@main/services/FileNameParser'
import { LocalFolderProvider, isExtrasContent, readFfprobeBatchSize } from '@main/providers/local/LocalFolderProvider'
import { APP_CONFIG } from '@main/config'

describe('isExtrasContent', () => {
  it('detects sample files', () => {
    expect(isExtrasContent('sample.mkv')).toBe(true)
    expect(isExtrasContent('Movie.Sample.mkv')).toBe(true)
  })

  it('detects featurettes', () => {
    expect(isExtrasContent('featurette-making.mkv')).toBe(true)
    expect(isExtrasContent('Featurettes.mkv')).toBe(true)
  })

  it('detects behind the scenes', () => {
    expect(isExtrasContent('behind-the-scenes.mkv')).toBe(true)
    expect(isExtrasContent('Behind The Scenes.mkv')).toBe(true)
  })

  it('detects deleted scenes', () => {
    expect(isExtrasContent('deleted-scenes.mkv')).toBe(true)
    expect(isExtrasContent('Deleted Scene.mkv')).toBe(true)
  })

  it('detects gag reel', () => {
    expect(isExtrasContent('gag reel.mkv')).toBe(true)
  })

  it('detects bloopers', () => {
    expect(isExtrasContent('bloopers.mkv')).toBe(true)
    expect(isExtrasContent('Blooper.mkv')).toBe(true)
  })

  it('detects making of', () => {
    expect(isExtrasContent('making of.mkv')).toBe(true)
    expect(isExtrasContent('Making_Of.mkv')).toBe(true)
  })

  it('detects trailers', () => {
    expect(isExtrasContent('trailer.mkv')).toBe(true)
    expect(isExtrasContent('Official Teaser.mkv')).toBe(true)
  })

  it('detects commentary', () => {
    expect(isExtrasContent('commentary.mkv')).toBe(true)
  })

  it('detects bonus content', () => {
    expect(isExtrasContent('bonus content.mkv')).toBe(true)
    expect(isExtrasContent('bonus.mkv')).toBe(true)
  })

  it('detects BTS', () => {
    expect(isExtrasContent('BTS.mkv')).toBe(true)
  })

  it('detects outtakes', () => {
    expect(isExtrasContent('outtakes.mkv')).toBe(true)
  })

  it('detects numbered scenes', () => {
    expect(isExtrasContent('scene-2.mkv')).toBe(true)
  })

  it('detects alternate endings', () => {
    expect(isExtrasContent('alternate ending.mkv')).toBe(true)
  })

  it('detects extended cuts', () => {
    expect(isExtrasContent('extended cut.mkv')).toBe(true)
    expect(isExtrasContent('extended scene.mkv')).toBe(true)
  })

  it('does NOT flag normal movie titles', () => {
    expect(isExtrasContent('The.Matrix.1999.1080p.BluRay.mkv')).toBe(false)
    expect(isExtrasContent('Inception.2010.4K.mkv')).toBe(false)
    expect(isExtrasContent('Interstellar.mkv')).toBe(false)
  })

  it('is case insensitive', () => {
    expect(isExtrasContent('FEATURETTE.MKV')).toBe(true)
    expect(isExtrasContent('BEHIND THE SCENES.MKV')).toBe(true)
  })
})

describe('ffprobe batch-size validation', () => {
  it('uses one configured upper bound for all local scan modes', () => {
    const policy = APP_CONFIG.workers.ffprobe
    expect(readFfprobeBatchSize(null, policy.defaultVideoBatchSize)).toBe(policy.defaultVideoBatchSize)
    expect(readFfprobeBatchSize(null, policy.defaultMusicBatchSize)).toBe(policy.defaultMusicBatchSize)
    expect(readFfprobeBatchSize(String(policy.maxBatchSize), policy.defaultVideoBatchSize)).toBe(policy.maxBatchSize)
    expect(() => readFfprobeBatchSize(String(policy.maxBatchSize + 1), policy.defaultMusicBatchSize)).toThrow('ffprobe_batch_size')
  })

  it('uses the documented default only for absent settings', () => {
    const { defaultVideoBatchSize, defaultMusicBatchSize, maxBatchSize } = APP_CONFIG.workers.ffprobe
    expect(readFfprobeBatchSize(null, defaultVideoBatchSize)).toBe(defaultVideoBatchSize)
    expect(readFfprobeBatchSize('', defaultMusicBatchSize)).toBe(defaultMusicBatchSize)
    expect(readFfprobeBatchSize('8', defaultVideoBatchSize)).toBe(8)
    expect(readFfprobeBatchSize(String(maxBatchSize), defaultVideoBatchSize)).toBe(maxBatchSize)
  })

  it.each(['0', '-1', 'NaN', '1.5', '3junk', 'Infinity'])(
    'rejects a non-advancing or invalid setting %s', value => {
      expect(() => readFfprobeBatchSize(value, 25)).toThrow('ffprobe_batch_size')
    },
  )
})

describe('local video inventory safety', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects an incomplete directory enumeration rather than treating it as a deletion', async () => {
    vi.mocked(fs.promises.readdir).mockRejectedValueOnce(new Error('EACCES'))
    const provider = new LocalFolderProvider({
      sourceId: 'test-local',
      connectionConfig: { folderPath: '/media', mediaType: 'movies' },
    } as ConstructorParameters<typeof LocalFolderProvider>[0])

    const discover = Reflect.get(provider, 'discoverMediaFiles') as (
      dir: string, type: 'movie' | 'episode'
    ) => Promise<unknown>
    await expect(discover.call(provider, '/media', 'movie')).rejects.toThrow(
      'Cannot complete directory scan for /media: EACCES'
    )
  })

  it('treats an empty incremental inventory as a successful no-op', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true)
    const provider = new LocalFolderProvider({
      sourceId: 'test-local',
      connectionConfig: { folderPath: '/media', mediaType: 'movies' },
    } as ConstructorParameters<typeof LocalFolderProvider>[0])
    const discoverSpy = vi.spyOn(Object.getPrototypeOf(provider), 'discoverMediaFiles').mockResolvedValue([])

    const result = await provider.scanLibrary('movies', { sinceTimestamp: new Date('2026-01-01') })
    discoverSpy.mockRestore()

    expect(result.success).toBe(true)
    expect(result.errors).toEqual([])
    expect(mockGetMediaItems).not.toHaveBeenCalled()
    expect(mockUpdateSourceScanTime).not.toHaveBeenCalled()
  })
})

describe('targeted music inventory safety', () => {
  it('retains the stored record when a watcher reports a missing track', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false)
    const deleteMusicTrack = vi.fn()
    const getMusicTrackByPath = vi.fn().mockReturnValue({ id: 42 })
    vi.mocked(getDatabase).mockReturnValue({
      getSetting: vi.fn().mockImplementation((key: string) => key === 'ffprobe_batch_size' ? null : 'false'),
      getMusicTrackByPath, deleteMusicTrack,
    } as never)
    vi.mocked(getMediaFileAnalyzer).mockReturnValue({ isAvailable: vi.fn().mockResolvedValue(false) } as never)
    vi.mocked(getFileNameParser).mockReturnValue({ isAudioFile: vi.fn().mockReturnValue(true) } as never)
    const provider = new LocalFolderProvider({
      sourceId: 'local-library',
      connectionConfig: { folderPath: '/music', mediaType: 'music' },
    } as never)
    const result = await provider.scanLibrary('music', { targetFiles: ['/music/missing.flac'] })
    expect(result.success).toBe(false)
    expect(result.itemsRemoved).toBe(0)
    expect(result.errors).toEqual([expect.stringContaining('Stored music retained')])
    expect(getMusicTrackByPath).toHaveBeenCalledWith('/music/missing.flac')
    expect(deleteMusicTrack).not.toHaveBeenCalled()
  })

  it('skips filename parsing and MusicBrainz on an unchanged file with equal size and mtime', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true)
    vi.mocked(fs.promises.readdir).mockResolvedValue([
      { name: 'unchanged.flac', isDirectory: () => false },
    ] as never)
    vi.mocked(fs.promises.stat).mockResolvedValue({
      size: 123, mtime: new Date(1700000000000),
    } as never)
    const parseMusic = vi.fn()
    const db = {
      getSetting: vi.fn().mockImplementation((key: string) =>
        key === 'ffprobe_batch_size' ? null : key === 'musicbrainz_name_correction' ? 'true' : 'false'),
      getMusicTrackByPath: vi.fn().mockReturnValue({
        id: 1, file_path: '/music/unchanged.flac', file_mtime: 1700000000000, file_size: 123,
      }),
      getMusicTracks: vi.fn().mockReturnValue([]),
      startBatch: vi.fn(), endBatch: vi.fn().mockResolvedValue(undefined),
      forceSave: vi.fn().mockResolvedValue(undefined),
      updateSourceScanTime: vi.fn().mockResolvedValue(undefined),
      deleteMusicTrack: vi.fn(),
    }
    vi.mocked(getDatabase).mockReturnValue(db as never)
    vi.mocked(getMediaFileAnalyzer).mockReturnValue({ isAvailable: vi.fn().mockResolvedValue(false) } as never)
    vi.mocked(getFileNameParser).mockReturnValue({
      isAudioFile: vi.fn().mockReturnValue(true), parseMusic,
    } as never)
    const provider = new LocalFolderProvider({
      sourceId: 'local-library',
      connectionConfig: { folderPath: '/music', mediaType: 'music' },
    } as never)
    const result = await provider.scanLibrary('music')
    expect(result.success).toBe(true)
    expect(result.itemsScanned).toBe(1)
    expect(parseMusic).not.toHaveBeenCalled()
    expect(db.getMusicTrackByPath).toHaveBeenCalledWith('/music/unchanged.flac')
    expect(db.deleteMusicTrack).not.toHaveBeenCalled()
  })

  it('preserves missing music database records after a nonempty full inventory', async () => {
    vi.mocked(fs.existsSync).mockImplementation((filePath: fs.PathLike) => String(filePath) !== '/music/disconnected.flac')
    vi.mocked(fs.promises.readdir).mockResolvedValue([
      { name: 'present.flac', isDirectory: () => false },
    ] as never)
    vi.mocked(fs.promises.stat).mockResolvedValue({
      size: 123, mtime: new Date(1700000000000),
    } as never)
    const db = {
      getSetting: vi.fn().mockImplementation((key: string) =>
        key === 'ffprobe_batch_size' ? null : 'false'),
      getMusicTrackByPath: vi.fn().mockReturnValue({
        id: 1, file_path: '/music/present.flac', file_mtime: 1700000000000, file_size: 123,
      }),
      getMusicTracks: vi.fn().mockReturnValue([
        { id: 1, file_path: '/music/present.flac' },
        { id: 2, file_path: '/music/disconnected.flac' },
      ]),
      startBatch: vi.fn(), endBatch: vi.fn().mockResolvedValue(undefined),
      forceSave: vi.fn().mockResolvedValue(undefined),
      updateSourceScanTime: vi.fn().mockResolvedValue(undefined),
      deleteMusicTrack: vi.fn(),
    }
    vi.mocked(getDatabase).mockReturnValue(db as never)
    vi.mocked(getMediaFileAnalyzer).mockReturnValue({ isAvailable: vi.fn().mockResolvedValue(false) } as never)
    vi.mocked(getFileNameParser).mockReturnValue({
      isAudioFile: vi.fn().mockReturnValue(true), parseMusic: vi.fn(),
    } as never)
    const provider = new LocalFolderProvider({
      sourceId: 'local-library',
      connectionConfig: { folderPath: '/music', mediaType: 'music' },
    } as never)
    const result = await provider.scanLibrary('music')
    expect(result.success).toBe(true)
    expect(result.itemsRemoved).toBe(0)
    expect(db.deleteMusicTrack).not.toHaveBeenCalled()
  })

  it('preserves the music scan cursor when a discovered track fails processing', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true)
    vi.mocked(fs.promises.stat).mockResolvedValue({ size: 123, mtime: new Date(1700000000000) } as never)
    vi.mocked(getDatabase).mockReturnValue({
      getSetting: vi.fn((key: string) => key === 'ffprobe_batch_size' ? null : 'false'),
      getMusicTrackByPath: vi.fn().mockReturnValue(null),
      getMusicTracks: vi.fn().mockReturnValue([]),
      startBatch: vi.fn(),
      endBatch: vi.fn().mockResolvedValue(undefined),
      updateSourceScanTime: mockUpdateSourceScanTime,
    } as never)
    vi.mocked(getMediaFileAnalyzer).mockReturnValue({ isAvailable: vi.fn().mockResolvedValue(false) } as never)
    vi.mocked(getFileNameParser).mockReturnValue({
      isAudioFile: vi.fn().mockReturnValue(true), parseMusic: mockParseMusic,
    } as never)
    mockUpdateSourceScanTime.mockClear()
    mockParseMusic.mockImplementationOnce(() => { throw new Error('Invalid music metadata') })
    const provider = new LocalFolderProvider({
      sourceId: 'test-local',
      connectionConfig: { folderPath: '/music', mediaType: 'music' },
    } as ConstructorParameters<typeof LocalFolderProvider>[0])
    const discoverSpy = vi.spyOn(Object.getPrototypeOf(provider), 'discoverAudioFiles')
      .mockResolvedValue([{ filePath: '/music/bad.flac', relativePath: 'bad.flac' }])
    const scan = Reflect.get(provider, 'scanMusicLibrary') as
      (onProgress?: unknown, scanPath?: string) => Promise<{ success: boolean; errors: string[] }>
    const result = await scan.call(provider, undefined, '/music')
    discoverSpy.mockRestore()
    expect(result.success).toBe(false)
    expect(result.errors.join(' ')).toContain('Invalid music metadata')
    expect(mockUpdateSourceScanTime).not.toHaveBeenCalled()
  })

  it('rejects inaccessible music subdirectories as incomplete inventory', async () => {
    vi.mocked(fs.promises.readdir).mockRejectedValueOnce(new Error('EACCES'))
    const provider = new LocalFolderProvider({
      sourceId: 'local-library',
      connectionConfig: { folderPath: '/music', mediaType: 'music' },
    } as never)
    const result = await provider.scanLibrary('music')
    expect(result.success).toBe(false)
    expect(result.errors.join(' ')).toContain('Cannot complete music inventory')
    expect(mockDeleteMusicTrack).not.toHaveBeenCalled()
  })
})
