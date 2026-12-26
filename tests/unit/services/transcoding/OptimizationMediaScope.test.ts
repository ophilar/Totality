import { describe, expect, it, vi } from 'vitest'
import { matchesOptimizationScope, resolveOptimizationScope } from '@main/services/transcoding/OptimizationMediaScope'
import type { MediaItem } from '@main/types/database'

const episode = { id: 1, type: 'episode', source_id: 'source', library_id: 'library', series_identity_key: 'tmdb:42', season_number: 2 } as MediaItem
const scope = { sourceId: 'source', libraryId: 'library', seriesTitle: 'Series', seriesIdentityKey: 'tmdb:42', seasonNumber: 2 }
const database = () => ({
  getMediaItem: vi.fn((): MediaItem | null => episode),
  getMediaItems: vi.fn(() => [episode, { ...episode, id: 2, season_number: 3 }, { ...episode, id: 3, series_identity_key: 'tmdb:43' }]),
})

describe('shared optimization media scope', () => {
  it('resolves a series season with canonical source and library filters', () => {
    const db = database()
    expect(resolveOptimizationScope(db, scope)).toEqual([episode])
    expect(db.getMediaItems).toHaveBeenCalledWith({ type: 'episode', sourceId: 'source', libraryId: 'library' })
  })
  it('rejects stale review membership even when the source and library are unchanged', () => {
    expect(matchesOptimizationScope(episode, scope)).toBe(true)
    expect(matchesOptimizationScope({ ...episode, season_number: 3 }, scope)).toBe(false)
    expect(matchesOptimizationScope({ ...episode, series_identity_key: 'tmdb:43' }, scope)).toBe(false)
    expect(matchesOptimizationScope({ ...episode, id: 2 }, { ...scope, mediaItemId: 1 })).toBe(false)
  })

  it('resolves an individual registered item only within the requested scope', () => {
    const db = database()
    expect(resolveOptimizationScope(db, { ...scope, mediaItemId: 1 })).toEqual([episode])
    expect(resolveOptimizationScope(db, { sourceId: 'source', mediaItemId: 1 })).toEqual([episode])
    for (const mismatch of [{ sourceId: 'other' }, { libraryId: 'other' }, { seriesIdentityKey: 'tmdb:43' }, { seasonNumber: 3 }]) {
      expect(() => resolveOptimizationScope(db, { ...scope, mediaItemId: 1, ...mismatch })).toThrow('does not belong')
    }
    db.getMediaItem.mockReturnValue(null)
    expect(() => resolveOptimizationScope(db, { ...scope, mediaItemId: 1 })).toThrow('not found')
  })
})
