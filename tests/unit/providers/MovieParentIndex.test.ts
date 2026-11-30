import { describe, expect, it } from 'vitest'
import { MovieParentIndex } from '@main/providers/utils/MovieParentIndex'
import type { MediaItem, MediaItemVersion } from '@main/types/database'

const item = (id: number, path: string, tmdbId: string): MediaItem => ({ id, plex_id: 'parent-' + id, file_path: path, tmdb_id: tmdbId, title: 'Film' } as MediaItem)

describe('grouped movie parent identity', () => {
  it('finds secondary files and new editions of the same movie without changing the canonical provider ID', () => {
    const parent = item(1, '/best.mkv', '42')
    const index = new MovieParentIndex([parent], new Map([[1, [{ file_path: '/secondary.mkv' } as MediaItemVersion]]]))
    expect(index.resolve({ tmdbId: '42' }, ['/secondary.mkv'], ['new-id'])).toBe(parent)
    expect(index.resolve({ tmdbId: '42' }, ['/new.mkv'], ['new-id'])).toBe(parent)
    index.remember(parent, ['/new.mkv'], ['new-id'])
    expect(index.resolve({ tmdbId: '99' }, [], ['new-id'])).toBe(parent)
  })

  it('rejects ambiguous grouping and conflicting exact owners, but keeps an explicitly known parent', () => {
    const a = item(1, '/a.mkv', '42'), b = item(2, '/b.mkv', '42')
    const index = new MovieParentIndex([a, b], new Map())
    expect(() => index.resolve({ tmdbId: '42' }, ['/new.mkv'], [])).toThrow('Ambiguous existing movie identity')
    expect(index.resolve({ tmdbId: '42' }, ['/a.mkv'], [])).toBe(a)
    expect(() => index.resolve({ tmdbId: '42' }, ['/a.mkv', '/b.mkv'], [])).toThrow('Conflicting existing movie version parents')
  })
})
