import { describe, expect, it, vi } from 'vitest'
import { persistScannedMusicAlbum } from '@main/providers/base/MusicScannerUtils'
import type { MusicAlbum, MusicTrack } from '@main/types/database'
import type { ScanResult } from '@main/providers/base/MediaProvider'

const album = (): MusicAlbum => ({ source_id: 'source', source_type: 'plex', provider_id: 'album', artist_name: 'Artist', title: 'Album', created_at: '', updated_at: '' })
const track = (id: string, bitrate: number): MusicTrack => ({
  source_id: 'source', source_type: 'plex', provider_id: id, title: id, artist_name: 'Artist',
  audio_codec: 'flac', audio_bitrate: bitrate, duration: 1000, file_size: 10000,
  sample_rate: 96000, bit_depth: 24, is_lossless: true, is_hi_res: true, created_at: '', updated_at: '',
})
const result = (): ScanResult => ({ success: false, itemsScanned: 0, itemsAdded: 0, itemsUpdated: 0, itemsRemoved: 0, errors: [], durationMs: 0 })

describe('shared music album persistence', () => {
  it('persists aggregate metadata, album ownership, and Plex inventory accounting', async () => {
    const db = { upsertMusicAlbum: vi.fn(() => 7), upsertMusicTrack: vi.fn(() => 8), transaction: vi.fn((operation: () => void) => operation()) }
    const scan = result(), albums = new Set<string>(), observedTrackIds = new Set<string>()
    await persistScannedMusicAlbum(db, album(), [track('old', 1000), track('new', 2000)], albums, scan, { observedTrackIds, existingTrackIds: new Set(['old']) })
    expect(db.upsertMusicAlbum).toHaveBeenCalledWith(expect.objectContaining({ track_count: 2, total_duration: 2000, total_size: 20000, best_audio_codec: 'flac', best_audio_bitrate: 2000, avg_audio_bitrate: 1500, best_sample_rate: 96000, best_bit_depth: 24 }))
    expect(db.upsertMusicTrack).toHaveBeenNthCalledWith(1, expect.objectContaining({ provider_id: 'old', album_id: 7 }))
    expect(db.transaction).toHaveBeenCalledOnce()
    expect([...albums]).toEqual(['album'])
    expect([...observedTrackIds]).toEqual(['old', 'new'])
    expect(scan).toMatchObject({ itemsScanned: 2, itemsAdded: 1, itemsUpdated: 1 })
  })

  it('retains Kodi and Jellyfin/Emby scan counting without inventing added/updated counts', async () => {
    const db = { upsertMusicAlbum: vi.fn(() => 7), upsertMusicTrack: vi.fn(() => 8), transaction: vi.fn((operation: () => void) => operation()) }
    const scan = result()
    await persistScannedMusicAlbum(db, album(), [track('one', 1000)], new Set(), scan)
    expect(scan).toMatchObject({ itemsScanned: 1, itemsAdded: 0, itemsUpdated: 0 })
  })

  it('does not record a failed track as observed or persisted', async () => {
    const db = { upsertMusicAlbum: vi.fn(() => 7), upsertMusicTrack: vi.fn(() => { throw new Error('write failed') }), transaction: vi.fn((operation: () => void) => operation()) }
    const scan = result(), albums = new Set<string>(), observedTrackIds = new Set<string>()
    await expect(persistScannedMusicAlbum(db, album(), [track('one', 1000)], albums, scan, { observedTrackIds, existingTrackIds: new Set() })).rejects.toThrow('write failed')
    expect([...albums]).toEqual(['album'])
    expect(observedTrackIds.size).toBe(0)
    expect(scan.itemsScanned).toBe(0)
  })
})
