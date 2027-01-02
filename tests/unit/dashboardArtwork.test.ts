import { getDashboardArtworkUrl } from '../../src/renderer/src/utils/dashboardArtwork'

describe('getDashboardArtworkUrl', () => {
  it('requests 2x Plex thumbnails through the photo transcode endpoint with the source token', () => {
    const result = new URL(getDashboardArtworkUrl(
      'https://plex.example:32400/library/metadata/42/thumb/1700000000?X-Plex-Token=secret',
      40,
      56,
      2,
    ))

    expect(result.origin).toBe('https://plex.example:32400')
    expect(result.pathname).toBe('/photo/:/transcode')
    expect(result.searchParams.get('url')).toBe('/library/metadata/42/thumb/1700000000')
    expect(result.searchParams.get('width')).toBe('80')
    expect(result.searchParams.get('height')).toBe('112')
    expect(result.searchParams.get('minSize')).toBe('1')
    expect(result.searchParams.get('X-Plex-Token')).toBe('secret')
  })

  it('selects the TMDB size that covers the 2x rendered box', () => {
    expect(getDashboardArtworkUrl('/poster.jpg', 28, 40, 2))
      .toBe('https://image.tmdb.org/t/p/w92/poster.jpg')
    expect(getDashboardArtworkUrl('https://image.tmdb.org/t/p/w500/poster.jpg', 40, 56, 2))
      .toBe('https://image.tmdb.org/t/p/w185/poster.jpg')
  })

  it('preserves local artwork and non-TMDB provider URLs', () => {
    const localArtworkUrl = 'local-artwork://albums/123.jpg'
    const jellyfinUrl = 'http://jellyfin.example/Items/42/Images/Primary?api_key=secret'

    expect(getDashboardArtworkUrl(localArtworkUrl, 40, 40, 2)).toBe(localArtworkUrl)
    expect(getDashboardArtworkUrl(jellyfinUrl, 40, 56, 2)).toBe(jellyfinUrl)
  })
})
