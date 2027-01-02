interface ExclusionRow {
  exclusion_type: string
  parent_key: string | null
  reference_key: string | null
  reference_id: number | null
}

/** Build the five dashboard membership sets in one pass over the existing exclusions response. */
export function dashboardExclusionSets(rows: readonly ExclusionRow[]) {
  const excludedCollectionMovies = new Set<string>()
  const excludedSeriesEpisodes = new Set<string>()
  const excludedArtistAlbums = new Set<string>()
  const excludedUpgradeIds = new Set<number | null>()
  const excludedPersonMovies = new Set<string>()
  for (const row of rows) {
    switch (row.exclusion_type) {
      case 'collection_movie': excludedCollectionMovies.add(`${row.parent_key}:${row.reference_key}`); break
      case 'series_episode': excludedSeriesEpisodes.add(`${row.parent_key}:${row.reference_key}`); break
      case 'artist_album': excludedArtistAlbums.add(`${row.parent_key}:${row.reference_key}`); break
      case 'media_upgrade': excludedUpgradeIds.add(row.reference_id); break
      case 'person_movie': excludedPersonMovies.add(`${row.parent_key}:${row.reference_key}`); break
    }
  }
  return { excludedCollectionMovies, excludedSeriesEpisodes, excludedArtistAlbums, excludedUpgradeIds, excludedPersonMovies }
}
