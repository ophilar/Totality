import { getTMDBService } from './TMDBService'
import type { MissingMovie } from '../types/database'
import type { TMDBCollection } from '../types/tmdb'

/**
 * Look up a TMDB collection's full membership and calculate completeness.
 * Used by both analyzeAllCollections() and BoxSet scanning.
 */
export async function lookupCollectionCompleteness(
  tmdbCollectionId: string,
  ownedTmdbIds: string[],
): Promise<{
  totalMovies: number
  ownedMovies: number
  missingMovies: MissingMovie[]
  completenessPercentage: number
  posterUrl?: string
  backdropUrl?: string
  collectionName: string
} | null> {
  const tmdb = getTMDBService()

  const tmdbCollection: TMDBCollection = await tmdb.getCollectionDetails(tmdbCollectionId)

  // Filter to only include released movies
  const today = new Date().toISOString().split('T')[0]
  const releasedParts = tmdbCollection.parts.filter(part => {
    if (!part.release_date) return false
    return part.release_date <= today
  })

  // Skip collections with only 1 movie
  if (releasedParts.length <= 1) {
    return null
  }

  const allOwnedIdsSet = new Set(ownedTmdbIds)

  const missingMovies: MissingMovie[] = releasedParts
    .filter(part => !allOwnedIdsSet.has(part.id.toString()))
    .map(part => ({
      tmdb_id: part.id.toString(),
      title: part.title,
      year: part.release_date ? parseInt(part.release_date.split('-')[0], 10) : undefined,
      poster_path: part.poster_path ? tmdb.buildImageUrl(part.poster_path, 'w300') || undefined : undefined,
      release_date: part.release_date || undefined,
    }))

  const totalMovies = releasedParts.length
  const ownedCount = ownedTmdbIds.length
  const completenessPercentage = totalMovies > 0
    ? Math.round((ownedCount / totalMovies) * 100)
    : 100

  return {
    totalMovies,
    ownedMovies: ownedCount,
    missingMovies,
    completenessPercentage,
    posterUrl: tmdbCollection.poster_path
      ? tmdb.buildImageUrl(tmdbCollection.poster_path, 'w500') || undefined
      : undefined,
    backdropUrl: tmdbCollection.backdrop_path
      ? tmdb.buildImageUrl(tmdbCollection.backdrop_path, 'original') || undefined
      : undefined,
    collectionName: tmdbCollection.name,
  }
}
