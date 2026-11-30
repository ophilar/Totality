import { describe, expect, it, vi } from 'vitest'
import { persistKodiVideoInventory, reconcileKodiVideoInventory } from '@main/providers/kodi/KodiVideoInventory'
import type { MediaMetadata, ScanResult } from '@main/providers/base/MediaProvider'
import type { MediaItem, QualityScore } from '@main/types/database'

const context = { sourceId: 'source', sourceType: 'kodi-local' as const, libraryId: 'movies', versionSource: 'kodi_local', label: 'KodiLocalProvider', isIncremental: false }
const result = (): ScanResult => ({ success: false, itemsScanned: 0, itemsAdded: 0, itemsUpdated: 0, itemsRemoved: 0, errors: [], durationMs: 0 })
const makeDb = () => ({
  upsertMediaItem: vi.fn(() => 7),
  getItemVersionsForMediaIds: vi.fn(() => new Map()),
  getMediaItem: vi.fn(() => ({ id: 7, plex_id: 'first', title: 'Film', file_path: '/library/second.mkv', tmdb_id: '42' } as MediaItem)),
  syncMediaItemVersions: vi.fn(),
  upsertQualityScore: vi.fn(),
  forceSave: vi.fn(),
  getMediaItems: vi.fn((): MediaItem[] => []),
  deleteMediaItem: vi.fn(),
})
const media = (id: string, height: number): MediaMetadata => ({
  providerId: 'source', providerType: 'kodi-local', itemId: id, type: 'movie',
  title: 'Film', tmdbId: 42, filePath: `/library/${id}.mkv`, width: height === 2160 ? 3840 : 1920, height, resolution: height === 2160 ? '4K' : '1080p',
})

describe('Kodi video inventory', () => {
  it('persists one parent with the first provider identity and highest-ranked metadata, retaining all versions', async () => {
    const db = makeDb()
    const analyzer = { analyzeVersion: vi.fn(() => ({ quality_tier: '1080p' as const, tier_quality: 'HIGH' as const, tier_score: 90, bitrate_tier_score: 90, audio_tier_score: 90 })), analyzeMediaItem: vi.fn(async () => ({ media_item_id: 7 } as QualityScore)) }
    const scan = result()
    const ids = new Set<string>()
    await persistKodiVideoInventory(db, analyzer, [media('first', 1080), media('second', 2160)], context, scan, ids)
    expect(db.upsertMediaItem).toHaveBeenCalledWith(expect.objectContaining({ plex_id: 'first', height: 2160, version_count: 2 }))
    expect(db.syncMediaItemVersions).toHaveBeenCalledWith(7, expect.arrayContaining([expect.objectContaining({ file_path: '/library/first.mkv' }), expect.objectContaining({ file_path: '/library/second.mkv' })]), 'replace')
    expect(scan.itemsScanned).toBe(1)
    expect([...ids]).toEqual(['first'])
  })

  it('merges partial movie editions into their existing parent and analyzes the canonical record', async () => {
    const db = makeDb()
    const parent = { id: 7, plex_id: 'first', title: 'Film', tmdb_id: '42', file_path: '/library/second.mkv', height: 2160 } as MediaItem
    db.getMediaItems.mockReturnValue([parent])
    db.getMediaItem.mockReturnValue(parent)
    const analyzer = { analyzeVersion: vi.fn(() => ({ quality_tier: '1080p', tier_quality: 'HIGH', tier_score: 90, bitrate_tier_score: 90, audio_tier_score: 90 })), analyzeMediaItem: vi.fn(async () => ({ media_item_id: 7 } as QualityScore)) }
    const scan = result()
    const ids = new Set<string>()
    await persistKodiVideoInventory(db, analyzer, [media('new-edition', 1080)], { ...context, isIncremental: true }, scan, ids)
    expect(db.upsertMediaItem).toHaveBeenCalledWith(expect.objectContaining({ plex_id: 'first' }))
    expect(db.syncMediaItemVersions).toHaveBeenCalledWith(7, expect.arrayContaining([expect.objectContaining({ file_path: '/library/new-edition.mkv' })]), 'merge')
    expect(analyzer.analyzeMediaItem).toHaveBeenCalledWith(parent)
    expect([...ids]).toEqual(['first'])
    expect(scan.errors).toEqual([])
  })

  it('refuses empty inventories and only removes missing items from successful full scans', async () => {
    const db = makeDb()
    db.getMediaItems.mockReturnValue([{ id: 1, plex_id: 'present' }, { id: 2, plex_id: 'absent' }] as MediaItem[])
    const scan = result()
    await expect(reconcileKodiVideoInventory(db, context, new Set(), scan, false)).rejects.toThrow('Incomplete KodiLocalProvider inventory')
    await reconcileKodiVideoInventory(db, context, new Set(['present']), scan, true)
    await reconcileKodiVideoInventory(db, context, new Set(['present']), { ...scan, cancelled: true }, false)
    await reconcileKodiVideoInventory(db, context, new Set(['present']), { ...scan, errors: ['partial'] }, false)
    expect(db.deleteMediaItem).not.toHaveBeenCalled()
    await reconcileKodiVideoInventory(db, context, new Set(['present']), scan, false)
    expect(db.getMediaItems).toHaveBeenCalledWith({ type: 'movie', sourceId: 'source', libraryId: 'movies' })
    expect(db.deleteMediaItem).toHaveBeenCalledExactlyOnceWith(2)
    expect(scan.itemsRemoved).toBe(1)
  })
})
