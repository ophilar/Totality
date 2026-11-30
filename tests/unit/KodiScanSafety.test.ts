import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockGetMediaItems = vi.hoisted(() => vi.fn(() => [{ id: 1, plex_id: 'stored-1' }]))
const mockDeleteMediaItem = vi.hoisted(() => vi.fn())
const mockGetVersions = vi.hoisted(() => vi.fn(() => new Map()))
const mockUpsertMediaItem = vi.hoisted(() => vi.fn(() => 1))
const mockSyncVersions = vi.hoisted(() => vi.fn())
const mockGetMediaItem = vi.hoisted(() => vi.fn(() => ({ id: 1, plex_id: 'stored-1', file_path: '/existing.mkv', title: 'Film', tmdb_id: '42' })))
const mockUpsertScore = vi.hoisted(() => vi.fn())
const mockUpdateScanTime = vi.hoisted(() => vi.fn())

vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: () => ({
    getSetting: vi.fn(() => 'false'),
    getMediaItems: mockGetMediaItems,
    getItemVersionsForMediaIds: mockGetVersions,
    upsertMediaItem: mockUpsertMediaItem,
    syncMediaItemVersions: mockSyncVersions,
    getMediaItem: mockGetMediaItem,
    upsertQualityScore: mockUpsertScore,
    forceSave: vi.fn(),
    deleteMediaItem: mockDeleteMediaItem,
    updateSourceScanTime: mockUpdateScanTime,
    startBatch: vi.fn(),
    endBatch: vi.fn(),
  }),
}))

vi.mock('../../src/main/services/QualityAnalyzer', () => ({
  getQualityAnalyzer: () => ({
    loadThresholdsFromDatabase: vi.fn(),
    analyzeVersion: vi.fn(),
    analyzeMediaItem: vi.fn(),
  }),
}))

import { KodiProvider } from '@main/providers/kodi/KodiProvider'
import { KodiLocalProvider } from '@main/providers/kodi/KodiLocalProvider'
import { KodiMySQLProvider } from '@main/providers/kodi/KodiMySQLProvider'
import { MediaConverter } from '@main/services/MediaConverter'

const providers = [
  ['Kodi JSON-RPC', () => new KodiProvider({ sourceId: 'kodi-test', connectionConfig: {} })],
  ['Kodi SQLite', () => new KodiLocalProvider({ sourceId: 'kodi-local-test', connectionConfig: {} })],
  ['Kodi MySQL', () => new KodiMySQLProvider({ sourceId: 'kodi-mysql-test', connectionConfig: {} })],
] as const

describe('Kodi inventory safety', () => {
  afterEach(() => vi.restoreAllMocks())

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMediaItems.mockReturnValue([{ id: 1, plex_id: 'stored-1' }])
  })

  it('Kodi Local: reports missing targeted items as a failed scan', async () => {
    const provider = new KodiLocalProvider({ sourceId: 'kodi-local-targeted', connectionConfig: {} })
    vi.spyOn(provider as any, 'openDatabase').mockResolvedValue(undefined)
    vi.spyOn(provider as any, 'closeDatabase').mockImplementation(() => {})
    vi.spyOn(provider as any, 'getAudioStreamsByFileId').mockReturnValue(new Map())
    vi.spyOn(provider as any, 'findMovieByFilePath').mockResolvedValue(null)
    const result = await provider.scanLibrary('movies', { targetFiles: ['/missing/movie.mkv'] })

    expect(result.success).toBe(false)
    expect(result.errors.join(' ')).toContain('File not found in Kodi database')
    expect(mockDeleteMediaItem).not.toHaveBeenCalled()
  })

  it('Kodi Local: updates a targeted edition through the shared parent and partial inventory contract', async () => {
    const provider = new KodiLocalProvider({ sourceId: 'kodi-local-targeted', connectionConfig: {} })
    vi.spyOn(provider as any, 'openDatabase').mockResolvedValue(undefined)
    vi.spyOn(provider as any, 'closeDatabase').mockImplementation(() => {})
    vi.spyOn(provider as any, 'getAudioStreamsByFileId').mockReturnValue(new Map())
    vi.spyOn(provider as any, 'findMovieByFilePath').mockResolvedValue({ idFile: 2, title: 'Film' })
    mockGetMediaItems.mockReturnValue([{ id: 1, plex_id: 'stored-1', file_path: '/existing.mkv', title: 'Film', tmdb_id: '42' } as any])
    vi.spyOn((provider as any).metadataMapper, 'convertMovieToMetadata').mockReturnValue({
      providerId: 'kodi-local-targeted', providerType: 'kodi-local', itemId: 'movie_2',
      type: 'movie', title: 'Film', tmdbId: 42, filePath: '/new-edition.mkv',
    })
    const result = await provider.scanLibrary('movies', { targetFiles: ['/new-edition.mkv'] })
    expect(result.success).toBe(true)
    expect(result.itemsUpdated).toBe(1)
    expect(mockUpsertMediaItem).toHaveBeenCalledWith(expect.objectContaining({ plex_id: 'stored-1' }))
    expect(mockSyncVersions).toHaveBeenCalledWith(1, expect.arrayContaining([expect.objectContaining({ file_path: '/new-edition.mkv' })]), 'merge')
    expect(mockUpsertScore).toHaveBeenCalled()
    expect(mockDeleteMediaItem).not.toHaveBeenCalled()
  })

  for (const [name, create] of providers) {
    it(`${name}: rejects an empty server inventory when stored media exists`, async () => {
      const provider = create()
      vi.spyOn(provider, 'getMovies').mockResolvedValue([])
      const result = await provider.scanLibrary('movies')

      expect(result.success).toBe(false)
      expect(result.errors.join(' ')).toContain('Incomplete')
      expect(result.itemsRemoved).toBe(0)
      expect(mockDeleteMediaItem).not.toHaveBeenCalled()
      expect(mockUpdateScanTime).not.toHaveBeenCalled()
    })

    it(`${name}: never deletes media after conversion failure`, async () => {
      const provider = create()
      vi.spyOn(provider, 'getMovies').mockResolvedValue([{ itemId: 'new-1', title: 'Bad Movie' }] as never)
      vi.spyOn(MediaConverter, 'toMediaItemVersion').mockImplementation(() => {
        throw new Error('Conversion failed')
      })
      const result = await provider.scanLibrary('movies')

      expect(result.success).toBe(false)
      expect(result.errors.join(' ')).toContain('Conversion failed')
      expect(mockDeleteMediaItem).not.toHaveBeenCalled()
      expect(mockUpdateScanTime).not.toHaveBeenCalled()
    })
  }
})
