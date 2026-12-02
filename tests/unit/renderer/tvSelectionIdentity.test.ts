import { describe, expect, it } from 'vitest'
import { findSelectedTVShow, getTVShowIdentityKey, resolveTVShowSelection } from '../../../src/renderer/src/components/library/tv/showIdentity'

describe('TV selection identity', () => {
  const first = { series_title: 'Same title', series_identity_key: 'tmdb:42', source_id: 'a', library_id: 'tv' }
  const second = { ...first, source_id: 'b' }
  const shows = [first, second]

  it('keeps duplicate titles scoped to the selected row', () => {
    expect(findSelectedTVShow(shows, getTVShowIdentityKey(second))).toBe(second)
    expect(findSelectedTVShow(shows, 'Same title')).toBeUndefined()
    expect(resolveTVShowSelection(shows, 'Same title', 'a', 'tv')?.sourceId).toBe('a')
  })

  it('preserves exact navigation before rows arrive without crossing source scope', () => {
    const selection = getTVShowIdentityKey(second)
    expect(resolveTVShowSelection([], selection, 'b', 'tv')?.seriesIdentityKey).toBe('tmdb:42')
    expect(resolveTVShowSelection(shows, selection, 'a', 'tv')).toBeUndefined()
    expect(resolveTVShowSelection(shows, 'tmdb:42', null, null)).toBeUndefined()
    expect(resolveTVShowSelection([], 'tmdb:42', 'a', 'tv')?.libraryId).toBe('tv')
  })
})
