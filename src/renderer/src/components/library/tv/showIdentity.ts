export type IdentityLike = {
  series_identity_key?: string
  series_title?: string
  source_id?: string
  library_id?: string
}

export interface TVShowIdentity {
  seriesIdentityKey: string
  sourceId: string
  libraryId: string
  key: string
}

export function getTVShowIdentity(show: IdentityLike): TVShowIdentity {
  const seriesIdentityKey = show.series_identity_key?.trim()
  const sourceId = show.source_id?.trim() || 'default'
  const libraryId = show.library_id?.trim() || 'default'

  if (!seriesIdentityKey) throw new Error('TV series identity key is missing')

  return {
    seriesIdentityKey,
    sourceId,
    libraryId,
    key: `${seriesIdentityKey}\u001f${sourceId}\u001f${libraryId}`,
  }
}

export function getTVShowIdentityKey(show: IdentityLike): string {
  return getTVShowIdentity(show).key
}

/** Resolve exact scoped selections before unique legacy titles or identities. */
export function findSelectedTVShow<T extends IdentityLike>(
  shows: readonly T[], selection: string | null,
): T | undefined {
  if (!selection) return undefined
  const exact = shows.find(show => show.series_identity_key && getTVShowIdentityKey(show) === selection)
  if (exact) return exact
  const matches = shows.filter(show => show.series_identity_key === selection || show.series_title === selection)
  return matches.length === 1 ? matches[0] : undefined
}

/** Resolve a canonical selection even before its paginated row is available. */
export function resolveTVShowSelection(
  shows: readonly IdentityLike[], selection: string | null,
  activeSourceId: string | null, activeLibraryId: string | null,
): TVShowIdentity | undefined {
  if (!selection) return undefined
  const scoped = shows.filter(show =>
    (!activeSourceId || show.source_id === activeSourceId) &&
    (!activeLibraryId || show.library_id === activeLibraryId))
  const summary = findSelectedTVShow(scoped, selection)
  if (summary?.series_identity_key) return getTVShowIdentity(summary)
  const parts = selection.split('\u001f')
  const [seriesIdentityKey, sourceId, libraryId] = parts
  if (!/^(tmdb:|tvdb:|unresolved:)/.test(seriesIdentityKey)) return undefined
  if (parts.length === 3 && sourceId && libraryId) {
    if ((activeSourceId && activeSourceId !== sourceId) || (activeLibraryId && activeLibraryId !== libraryId)) return undefined
    return { seriesIdentityKey, sourceId, libraryId, key: selection }
  }
  if (parts.length !== 1 || scoped.filter(show => show.series_identity_key === selection).length > 1) return undefined
  return { seriesIdentityKey, sourceId: activeSourceId || '', libraryId: activeLibraryId || '', key: selection }
}
