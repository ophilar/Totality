import { getTMDBService } from './TMDBService'
import type { MissingMovie } from '../types/database'
import type { TMDBCollection, TMDBCollectionPart } from '../types/tmdb'

/** Partition the unique released TMDB members; physical editions never change membership counts. */
export function calculateReleasedCollectionMembership(
  parts: readonly TMDBCollectionPart[],
  ownedTmdbIds: readonly string[],
  today: string,
) {
  const released = new Map<string, TMDBCollectionPart>()
  for (const part of parts) {
    const id = String(part.id)
    if (part.release_date && part.release_date <= today && !released.has(id)) {
      released.set(id, part)
    }
  }
  const owned = new Set(ownedTmdbIds)
  const ownedMovieIds: string[] = []
  const missingParts: TMDBCollectionPart[] = []
  for (const [id, part] of released) {
    if (owned.has(id)) ownedMovieIds.push(id)
    else missingParts.push(part)
  }
  return { totalMovies: released.size, ownedMovieIds, missingParts }
}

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
  ownedMovieIds: string[]
  missingMovies: MissingMovie[]
  completenessPercentage: number
  posterUrl?: string
  backdropUrl?: string
  collectionName: string
} | null> {
  const tmdb = getTMDBService()

  const tmdbCollection: TMDBCollection = await tmdb.getCollectionDetails(tmdbCollectionId)

  const { totalMovies, ownedMovieIds, missingParts } = calculateReleasedCollectionMembership(
    tmdbCollection.parts, ownedTmdbIds, new Date().toISOString().split('T')[0],
  )

  // Skip collections with only 1 unique released movie
  if (totalMovies <= 1) return null

  const missingMovies: MissingMovie[] = missingParts
    .map(part => ({
      tmdb_id: part.id.toString(),
      title: part.title,
      year: part.release_date ? parseInt(part.release_date.split('-')[0], 10) : undefined,
      poster_path: part.poster_path ? tmdb.buildImageUrl(part.poster_path, 'w300') || undefined : undefined,
      release_date: part.release_date || undefined,
    }))

  const ownedCount = ownedMovieIds.length
  const completenessPercentage = totalMovies > 0
    ? Math.round((ownedCount / totalMovies) * 100)
    : 100

  return {
    totalMovies,
    ownedMovies: ownedCount,
    ownedMovieIds,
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
