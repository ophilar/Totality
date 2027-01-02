import type { WishlistItem } from '../main/types/database'

export type WishlistIdentityInput = Pick<WishlistItem, 'media_type' | 'reason'> &
  Partial<Pick<WishlistItem, 'media_item_id' | 'tmdb_id' | 'imdb_id' | 'musicbrainz_id' |
    'season_number' | 'episode_number' | 'series_title' | 'artist_name' | 'album_title' | 'title' | 'year'>>

type IdentityFields = Partial<Record<keyof WishlistIdentityInput, string | number | null>>

/** Exact identity of an active wish; linked media never falls back to another source. */
export function wishlistIdentityFields(item: WishlistIdentityInput): IdentityFields | undefined {
  const core = { media_type: item.media_type, reason: item.reason }
  if (item.media_item_id != null) return { ...core, media_item_id: item.media_item_id }
  if (item.reason === 'upgrade' && (item.media_type === 'movie' || item.media_type === 'episode')) return undefined

  const unlinked = { ...core, media_item_id: null }
  const tv = item.media_type === 'season' || item.media_type === 'episode'
  const coordinates = tv
    ? { season_number: item.season_number ?? null, episode_number: item.episode_number ?? null }
    : {}
  if (item.media_type === 'episode' && (item.season_number == null || item.episode_number == null)) return undefined
  if ((item.media_type === 'movie' || tv) && item.tmdb_id) {
    return { ...unlinked, ...coordinates, tmdb_id: item.tmdb_id }
  }
  if ((item.media_type === 'movie' || tv) && item.imdb_id) {
    return { ...unlinked, ...coordinates, tmdb_id: null, imdb_id: item.imdb_id }
  }
  if ((item.media_type === 'album' || item.media_type === 'track') && item.musicbrainz_id) {
    return { ...unlinked, musicbrainz_id: item.musicbrainz_id }
  }
  // A manually described wish has only its explicit description, not a verified provider ID.
  if (!item.title) return undefined
  return {
    ...unlinked, ...coordinates,
    tmdb_id: null, imdb_id: null, musicbrainz_id: null,
    title: item.title, year: item.year ?? null,
    ...(tv ? { series_title: item.series_title || null } : {}),
    ...(item.media_type === 'album' || item.media_type === 'track'
      ? { artist_name: item.artist_name || null, album_title: item.album_title || null } : {}),
  }
}

export function matchesActiveWishlistItem(existing: WishlistItem, item: WishlistIdentityInput): boolean {
  if (existing.status !== 'active') return false
  const fields = wishlistIdentityFields(item)
  return fields !== undefined && Object.entries(fields).every(
    ([key, value]) => (existing[key as keyof WishlistIdentityInput] ?? null) === value,
  )
}
