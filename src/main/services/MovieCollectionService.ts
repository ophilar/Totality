
import { getDatabase } from '../database/getDatabase'
import { getTMDBService } from './TMDBService'
import { lookupCollectionCompleteness, beginCollectionAnalysisScope, finishCollectionAnalysisScope, qualifyCollectionInventory } from './MovieCollectionCompleteness'
import { getLoggingService } from './LoggingService'
import { getSourceManager } from './SourceManager'
import {
  CancellableOperation,
  wasRecentlyAnalyzed,
  type AnalysisProgress,
  type AnalysisOptions,
} from './utils/ProgressTracker'
import type { MovieCollection, MediaItem } from '../types/database'
import type { TMDBMovieDetails } from '../types/tmdb'

/** Progress phases for collection analysis */
export type CollectionAnalysisPhase = 'scanning' | 'fetching' | 'complete'

/** Collection analysis progress type */
export type CollectionAnalysisProgress = AnalysisProgress<CollectionAnalysisPhase>

export interface CollectionAnalysisOptions extends AnalysisOptions {
  /** Deduplicate movies across providers by TMDB ID (default: true when no sourceId) */
  deduplicateByTmdbId?: boolean
}

interface CollectionInfo {
  tmdbCollectionId: number
  collectionName: string
  ownedMovies: MediaItem[]
}

interface TMDBLookupProgress {
  current: number
  total: number
  currentItem: string
  phase: 'lookup'
}

export class MovieCollectionService extends CancellableOperation {
  /**
   * Look up TMDB IDs for movies that don't have them
   * This is primarily for local sources (kodi-local, local) that may not have TMDB metadata
   * Uses IMDB ID lookup and title+year search as fallbacks
   */
  private async lookupMissingTMDBIds(
    movies: MediaItem[],
    onProgress?: (progress: TMDBLookupProgress) => void
  ): Promise<{ updated: number; failed: number }> {
    const db = getDatabase()
    const tmdb = getTMDBService()

    // Filter to movies without TMDB IDs
    const moviesWithoutTmdb = movies.filter(m => !m.tmdb_id)

    if (moviesWithoutTmdb.length === 0) {
      return { updated: 0, failed: 0 }
    }

    console.log(`[MovieCollectionService] Looking up TMDB IDs for ${moviesWithoutTmdb.length} movies`)

    let updated = 0
    let failed = 0
    const BATCH_SIZE = 5

    for (let i = 0; i < moviesWithoutTmdb.length; i += BATCH_SIZE) {
      // Check for cancellation
      if (this.isCancelled()) {
        console.log(`[MovieCollectionService] TMDB lookup cancelled at ${i}/${moviesWithoutTmdb.length}`)
        break
      }

      const batch = moviesWithoutTmdb.slice(i, i + BATCH_SIZE)

      // Process batch in parallel
      const results = await Promise.allSettled(
        batch.map(async (movie) => {
          let tmdbId: string | null = null
          let originalLanguage: string | undefined

          // Method 1: Try IMDB ID lookup via /find endpoint
          if (movie.imdb_id && movie.imdb_id.startsWith('tt')) {
            try {
              const findResult = await tmdb.findByExternalId(movie.imdb_id, 'imdb_id')
              if (findResult.movie_results && findResult.movie_results.length > 0) {
                tmdbId = String(findResult.movie_results[0].id)
                originalLanguage = findResult.movie_results[0].original_language
                console.log(`[MovieCollectionService] Found "${movie.title}" via IMDB: ${tmdbId}`)
              }
            } catch (error) {
              console.debug(`[MovieCollectionService] IMDB lookup failed for ${movie.title}; trying title and year:`, error)
            }
          }

          // Method 2: Fall back to title + year search
          if (!tmdbId) {
            try {
              const searchResults = await tmdb.searchMovie(movie.title, movie.year)
              if (searchResults.results && searchResults.results.length > 0) {
                // Try to find exact match by year first
                const exactMatch = searchResults.results.find(r => {
                  const resultYear = r.release_date ? parseInt(r.release_date.split('-')[0], 10) : null
                  return resultYear === movie.year
                })
                const bestMatch = exactMatch || searchResults.results[0]
                tmdbId = String(bestMatch.id)
                originalLanguage = bestMatch.original_language
                console.log(`[MovieCollectionService] Found "${movie.title}" via search: ${tmdbId}`)
              }
            } catch (error) {
              console.warn(`[MovieCollectionService] Search failed for "${movie.title}":`, error)
            }
          }

          if (tmdbId && movie.id) {
            // Update the movie with the TMDB ID
            await db.updateMovieWithTMDBId(movie.id, tmdbId, originalLanguage)
            return { movie, tmdbId, success: true }
          }

          return { movie, tmdbId: null, success: false }
        })
      )

      // Count results
      for (const result of results) {
        if (result.status === 'fulfilled') {
          if (result.value.success) {
            updated++
          } else {
            failed++
          }
        } else {
          failed++
        }
      }

      // Update progress
      onProgress?.({
        current: Math.min(i + BATCH_SIZE, moviesWithoutTmdb.length),
        total: moviesWithoutTmdb.length,
        currentItem: batch[0]?.title || '',
        phase: 'lookup',
      })
    }

    getLoggingService().verbose('[MovieCollectionService]',
      `TMDB ID lookup: ${updated} found, ${failed} failed out of ${moviesWithoutTmdb.length} movies`)
    console.log(`[MovieCollectionService] TMDB lookup complete: ${updated} updated, ${failed} failed`)
    return { updated, failed }
  }


  /**
   * Fetch collection poster URLs from Plex for a given library.
   * Returns a map of collection name (lowercase) -> full poster URL.
   */
  private async fetchPlexCollectionPosters(
    sourceId: string,
    libraryId?: string
  ): Promise<Map<string, string>> {
    const source = await getDatabase().getMediaSourceById(sourceId)
    if (!source || source.source_type !== 'plex') return new Map()
    try {
      const manager = getSourceManager()
      await manager.initialize()
      const provider = await manager.getPlexProvider(sourceId)
      if (!provider) throw new Error('Plex provider is not initialized for this source')
      return await provider.getCollectionPosters(libraryId)
    } catch (error) {
      // Artwork enrichment is optional; collection membership is still derived
      // from TMDB, never from an incomplete Plex inventory.
      console.warn('[MovieCollectionService] Failed to fetch Plex collection posters:', error)
      return new Map()
    }
  }

  /**
   * Deduplicate movies by TMDB ID across all providers
   * Keeps the highest quality version (by video bitrate) when duplicates exist
   */
  private deduplicateMoviesByTmdbId(movies: MediaItem[]): MediaItem[] {
    const movieMap = new Map<string, MediaItem>()

    for (const movie of movies) {
      // Skip movies without TMDB ID
      if (!movie.tmdb_id) continue

      const existing = movieMap.get(movie.tmdb_id)
      if (!existing) {
        movieMap.set(movie.tmdb_id, movie)
      } else {
        // Keep the one with higher video bitrate (better quality)
        const existingBitrate = existing.video_bitrate_kbps || 0
        const currentBitrate = movie.video_bitrate_kbps || 0
        if (currentBitrate > existingBitrate) {
          movieMap.set(movie.tmdb_id, movie)
        }
      }
    }

    return Array.from(movieMap.values())
  }

  /**
   * Get movies deduplicated by TMDB ID across all providers
   * This merges ownership from multiple sources for accurate collection completeness
   */
  private async getMoviesDeduplicatedByTmdbId(
    onProgress?: (progress: CollectionAnalysisProgress) => void
  ): Promise<MediaItem[]> {
    const db = getDatabase()

    // Get all movies from all sources
    const allMovies = db.getMediaItems({ type: 'movie' }) as MediaItem[]
    console.log(`[MovieCollectionService] Cross-provider deduplication: ${allMovies.length} total movies`)

    // For any source that's local, we need TMDB IDs first
    const sources = await db.getMediaSources()
    const localSourceIds = new Set(
      sources
        .filter((s: typeof sources[0]) => s.source_type === 'kodi-local' || s.source_type === 'local')
        .map((s: typeof sources[0]) => String(s.id))
    )

    // Check if any movies from local sources need TMDB ID lookups
    const localMoviesWithoutTmdb = allMovies.filter(
      m => m.source_id && localSourceIds.has(m.source_id) && !m.tmdb_id
    )

    if (localMoviesWithoutTmdb.length > 0) {
      console.log(`[MovieCollectionService] Looking up TMDB IDs for ${localMoviesWithoutTmdb.length} local movies`)

      const lookupProgressWrapper = onProgress ? (progress: TMDBLookupProgress) => {
        onProgress({
          current: progress.current,
          total: progress.total,
          currentItem: `Looking up: ${progress.currentItem}`,
          phase: 'scanning',
        })
      } : undefined

      await this.lookupMissingTMDBIds(localMoviesWithoutTmdb, lookupProgressWrapper)

      // Check for cancellation after lookup
      if (this.isCancelled()) {
        return []
      }

      // Re-fetch all movies to get updated TMDB IDs
      const updatedMovies = db.getMediaItems({ type: 'movie' }) as MediaItem[]
      const deduplicated = this.deduplicateMoviesByTmdbId(updatedMovies)
      console.log(`[MovieCollectionService] After deduplication: ${deduplicated.length} unique movies`)
      return [...deduplicated, ...updatedMovies.filter(movie => !movie.tmdb_id)]
    }

    const deduplicated = this.deduplicateMoviesByTmdbId(allMovies)
    console.log(`[MovieCollectionService] After deduplication: ${deduplicated.length} unique movies`)
    return [...deduplicated, ...allMovies.filter(movie => !movie.tmdb_id)]
  }

  /**
   * Analyze collections using TMDB API
   * 1. For each movie with TMDB ID, lookup which collection it belongs to
   * 2. Group movies by TMDB collection ID
   * 3. Fetch full collection details from TMDB to find all movies in collection
   * 4. Calculate missing movies by comparing with owned movies
   *
   * @param onProgress Progress callback
   * @param sourceId Optional source ID to scope analysis
   * @param libraryId Optional library ID to scope analysis
   * @param options Analysis options for performance tuning
   */
  async analyzeAllCollections(
    onProgress?: (progress: CollectionAnalysisProgress) => void,
    sourceId?: string,
    libraryId?: string,
    options: CollectionAnalysisOptions = {}
  ): Promise<{ completed: boolean; analyzed: number; skipped: number; failures: number }> {
    // Apply default options
    // Default to deduplication when scanning all sources (no sourceId)
    const {
      skipRecentlyAnalyzed: skipRecentlyAnalyzedOpt = true,
      reanalyzeAfterDays = 7,
      deduplicateByTmdbId = !sourceId, // Default to true when no sourceId
    } = options
    let skipRecentlyAnalyzed = skipRecentlyAnalyzedOpt
    // Reset cancellation flag at start
    this.resetCancellation()

    const db = getDatabase()
    const tmdb = getTMDBService()

    // Mark this exact scope incomplete before doing work. A cancellation, outage,
    // or process interruption must not authorize a later cached-result skip.
    const analysisScope = await beginCollectionAnalysisScope(db, sourceId, libraryId, skipRecentlyAnalyzed)
    if (skipRecentlyAnalyzed && !analysisScope.skipRecentlyAnalyzed) {
      console.log('[MovieCollectionService] Previous analysis was incomplete, forcing full re-analysis')
    }
    skipRecentlyAnalyzed = analysisScope.skipRecentlyAnalyzed

    // Check if TMDB API key is configured
    const tmdbApiKey = await db.getSetting('tmdb_api_key')
    if (!tmdbApiKey) {
      console.log('[MovieCollectionService] TMDB API key not configured, cannot analyze collections')
      throw new Error('TMDB API key not configured. Please add your API key in Settings.')
    }

    // Initialize TMDB service
    await tmdb.initialize()

    // Check source type for special handling
    let isLocalSource = false
    let isPlexSource = false
    if (sourceId) {
      const source = await db.getMediaSourceById(sourceId)
      if (source && (source.source_type === 'kodi-local' || source.source_type === 'local')) {
        isLocalSource = true
        console.log('[MovieCollectionService] Local source detected, will lookup missing TMDB IDs and update artwork')
      }
      if (source && source.source_type === 'plex') {
        isPlexSource = true
      }
    }

    // Fetch Plex collection posters (single API call per library, non-blocking on failure)
    const plexPosterMap = isPlexSource && sourceId
      ? await this.fetchPlexCollectionPosters(sourceId, libraryId)
      : new Map<string, string>()

    // Get movies - either deduplicated across providers or from specific source
    let movies: MediaItem[]

    // Define filters for fetching movies (used for non-deduplicated path)
    const filters: { type: 'movie'; sourceId?: string; libraryId?: string } = { type: 'movie' }
    if (sourceId) filters.sourceId = sourceId
    if (libraryId) filters.libraryId = libraryId

    if (deduplicateByTmdbId && !sourceId && !libraryId) {
      console.log('[MovieCollectionService] Using cross-provider deduplication by TMDB ID')
      movies = await this.getMoviesDeduplicatedByTmdbId(onProgress)

      // Check for cancellation after deduplication
      if (this.isCancelled()) {
        return { completed: false, analyzed: 0, skipped: 0, failures: 0 }
      }
    } else {
      // Get movies from specific source/library
      movies = db.getMediaItems(filters) as MediaItem[]
    }

    // For local sources, look up TMDB IDs for movies that don't have them
    if (isLocalSource && !deduplicateByTmdbId) {
      const moviesWithoutTmdb = movies.filter(m => !m.tmdb_id)
      if (moviesWithoutTmdb.length > 0) {
        console.log(`[MovieCollectionService] Looking up TMDB IDs for ${moviesWithoutTmdb.length} movies without them`)

        // Create a lookup progress wrapper that maps to CollectionAnalysisProgress
        const lookupProgressWrapper = onProgress ? (progress: TMDBLookupProgress) => {
          onProgress({
            current: progress.current,
            total: progress.total,
            currentItem: `Looking up: ${progress.currentItem}`,
            phase: 'scanning', // Use scanning phase for lookup
          })
        } : undefined

        await this.lookupMissingTMDBIds(movies, lookupProgressWrapper)

        // Check for cancellation after lookup
        if (this.isCancelled()) {
          return { completed: false, analyzed: 0, skipped: 0, failures: 0 }
        }

        // Re-fetch movies to get updated TMDB IDs
        movies = db.getMediaItems(filters) as MediaItem[]
      }
    }

    // Filter to only movies with TMDB IDs
    const { moviesWithTmdb, incomplete } = qualifyCollectionInventory(movies)
    console.log(`[MovieCollectionService] Found ${movies.length} movies, ${moviesWithTmdb.length} have TMDB IDs`)

    // Unidentified movies might be members of a collection. Never claim complete
    // ownership or retire existing rows on an inventory with unresolved identities.
    if (incomplete) {
      console.warn(`[MovieCollectionService] ${incomplete.failures} movies have unresolved TMDB identities; retaining prior collection evidence`)
      return incomplete
    }
    let failures = 0

    // Phase 1: Scan movies to find which collections they belong to
    onProgress?.({
      current: 0,
      total: moviesWithTmdb.length,
      currentItem: 'Looking up movie collections from TMDB...',
      phase: 'scanning',
    })

    // Map: TMDB collection ID -> collection info
    const collectionMap = new Map<number, CollectionInfo>()
    let scannedCount = 0
    const BATCH_SIZE = 10

    for (let i = 0; i < moviesWithTmdb.length; i += BATCH_SIZE) {
      // Check for cancellation
      if (this.isCancelled()) {
        console.log(`[MovieCollectionService] Analysis cancelled at ${scannedCount}/${moviesWithTmdb.length}`)
        return { completed: false, analyzed: 0, skipped: 0, failures }
      }

      const batch = moviesWithTmdb.slice(i, i + BATCH_SIZE)

      // Fetch movie details from TMDB in parallel (with rate limiting handled by TMDBService)
      const detailsResults = await Promise.allSettled(
        batch.map(movie => tmdb.getMovieDetails(movie.tmdb_id!))
      )

      for (let j = 0; j < batch.length; j++) {
        const movie = batch[j]
        const result = detailsResults[j]

        if (result.status === 'fulfilled' && result.value) {
          const details: TMDBMovieDetails = result.value

          // Update artwork for local sources
          if (isLocalSource && sourceId && details.poster_path) {
            const posterUrl = tmdb.buildImageUrl(details.poster_path, 'w500') || undefined
            if (posterUrl) {
              await db.updateMediaItemArtwork(sourceId, movie.plex_id, {
                posterUrl: posterUrl,
              })
            }
          }

          // Check if movie belongs to a collection
          if (details.belongs_to_collection) {
            const collectionId = details.belongs_to_collection.id
            const collectionName = details.belongs_to_collection.name

            if (!collectionMap.has(collectionId)) {
              collectionMap.set(collectionId, {
                tmdbCollectionId: collectionId,
                collectionName: collectionName,
                ownedMovies: []
              })
            }
            collectionMap.get(collectionId)!.ownedMovies.push(movie)
          }
        } else {
          failures++
          console.warn(`[MovieCollectionService] Failed to get TMDB details for "${movie.title}":`,
            result.status === 'rejected' ? result.reason : 'No movie details returned')
        }

        scannedCount++
        onProgress?.({
          current: scannedCount,
          total: moviesWithTmdb.length,
          currentItem: movie.title,
          phase: 'scanning',
        })
      }
    }

    console.log(`[MovieCollectionService] Found ${collectionMap.size} collections from TMDB`)

    if (failures > 0 || this.isCancelled()) {
      return { completed: false, analyzed: 0, skipped: 0, failures }
    }

    // Pre-fetch existing collections to check for recently analyzed
    const existingCollections = new Map<string, MovieCollection>()
    if (skipRecentlyAnalyzed) {
      const allCollections = db.getMovieCollections(sourceId)
      for (const col of allCollections) {
        if (col.updated_at && col.tmdb_collection_id &&
            (col.source_id || '') === (sourceId || '') &&
            (col.library_id || '') === (libraryId || '')) {
          existingCollections.set(col.tmdb_collection_id, col)
        }
      }
      console.log(`[MovieCollectionService] Found ${existingCollections.size} existing collections for skip check`)
    }

    // Phase 2: Fetch full collection details and calculate missing movies
    const collectionEntries = Array.from(collectionMap.values())
    let processedCount = 0
    let skipped = 0
    let analyzed = 0
    const retainedIds = new Set<string>()

    // Start batch mode for efficient writes with checkpoints
    db.startBatch()

    try {
    for (const collectionInfo of collectionEntries) {
      // Check for cancellation - break instead of return to allow finally block to save
      if (this.isCancelled()) {
        console.log(`[MovieCollectionService] Analysis cancelled at ${processedCount}/${collectionEntries.length}`)
        break
      }

      // Preserve distinct physical editions, but compare canonical movie IDs for completeness.
      const ownedTmdbIds = [...new Set(collectionInfo.ownedMovies
        .map(m => m.tmdb_id)
        .filter(Boolean) as string[])]

      if (skipRecentlyAnalyzed) {
        const existing = existingCollections.get(collectionInfo.tmdbCollectionId.toString())
        if (existing && wasRecentlyAnalyzed(existing.updated_at, reanalyzeAfterDays)) {
          const existingOwned = new Set(existing.owned_movie_ids)
          const existingMissing = new Set(existing.missing_movies.map(m => m.tmdb_id))
          if (existingOwned.size === existing.owned_movie_ids.length &&
              existingMissing.size === existing.missing_movies.length &&
              existing.owned_movies === existingOwned.size &&
              existing.total_movies === existingOwned.size + existingMissing.size &&
              ![...existingOwned].some(id => existingMissing.has(id)) &&
              existingOwned.size === ownedTmdbIds.length &&
              ownedTmdbIds.every(id => existingOwned.has(id))) {
            retainedIds.add(collectionInfo.tmdbCollectionId.toString())
            skipped++
            processedCount++
            continue
          }
        }
      }

      onProgress?.({
        current: processedCount + 1,
        total: collectionEntries.length,
        currentItem: collectionInfo.collectionName,
        phase: 'fetching',
        skipped,
      })

      try {
        // Skip only if we have NO owned movies at all
        if (ownedTmdbIds.length === 0) {
          console.log(`[MovieCollectionService] Skipping "${collectionInfo.collectionName}" - no owned movies found`)
          processedCount++
          continue
        }

        const result = await lookupCollectionCompleteness(
          collectionInfo.tmdbCollectionId.toString(),
          ownedTmdbIds,
        )

        // lookupCollectionCompleteness returns null for single-movie collections
        if (!result) {
          console.log(`[MovieCollectionService] Skipping "${collectionInfo.collectionName}" - not a real collection (<=1 released movie)`)
          processedCount++
          continue
        }

        const data: Omit<MovieCollection, 'id' | 'created_at' | 'updated_at'> = {
          tmdb_collection_id: collectionInfo.tmdbCollectionId.toString(),
          collection_name: result.collectionName,
          source_id: sourceId,
          library_id: libraryId,
          total_movies: result.totalMovies,
          owned_movies: result.ownedMovies,
          missing_movies: result.missingMovies,
          owned_movie_ids: result.ownedMovieIds,
          completeness_percentage: result.completenessPercentage,
          poster_url: plexPosterMap.get(result.collectionName.toLowerCase()) || result.posterUrl,
          backdrop_url: result.backdropUrl,
        }

        await db.upsertMovieCollection(data)
        retainedIds.add(data.tmdb_collection_id)
        analyzed++

        getLoggingService().verbose('[MovieCollectionService]',
          `"${result.collectionName}" — ${result.ownedMovies}/${result.totalMovies} owned, ${result.missingMovies.length} missing (${result.completenessPercentage}%)`)
        console.log(`[MovieCollectionService] ${result.collectionName}: ${result.ownedMovies}/${result.totalMovies} owned, ${result.missingMovies.length} missing (${result.completenessPercentage}%)`)

      } catch (error) {
        failures++
        console.error(`[MovieCollectionService] Failed to fetch collection "${collectionInfo.collectionName}":`, error)

        // No authoritative membership was returned. Leave the previous row intact.
      }

      processedCount++

      // Checkpoint every 25 collections to save progress
      if (processedCount % 25 === 0) {
        await db.forceSave()
      }
    }
    } finally {
      // Always save on exit (normal completion or cancellation)
      await db.endBatch()
    }

    const wasCompleted = !this.isCancelled() && failures === 0
    // Scope matches the analysis row key (including empty aggregate scope).
    // Provider-native BoxSets remain independently owned.
    const removedStale = await finishCollectionAnalysisScope(db, analysisScope, retainedIds, wasCompleted)
    if (removedStale > 0) console.log(`[MovieCollectionService] Removed ${removedStale} stale collections`)

    onProgress?.({
      current: collectionEntries.length,
      total: collectionEntries.length,
      currentItem: '',
      phase: 'complete',
      skipped,
    })

    getLoggingService().verbose('[MovieCollectionService]',
      `Analysis ${wasCompleted ? 'complete' : 'incomplete'}: ${analyzed} collections analyzed, ${skipped} skipped, ${failures} failed, ${collectionEntries.length} total found`)
    console.log(`[MovieCollectionService] Analysis ${wasCompleted ? 'complete' : 'incomplete'}: ${analyzed} analyzed, ${skipped} skipped${failures > 0 ? `, ${failures} failed` : ''}`)
    return { completed: wasCompleted, analyzed, skipped, failures }
  }

  /**
   * Get all movie collections
   */
  getCollections(sourceId?: string): MovieCollection[] {
    const db = getDatabase()
    return db.getMovieCollections(sourceId)
  }

  /**
   * Get incomplete collections only
   * @param sourceId Optional source ID to filter by
   */
  getIncompleteCollections(sourceId?: string): MovieCollection[] {
    const db = getDatabase()
    return db.getIncompleteMovieCollections(sourceId)
  }

  /**
   * Delete a collection
   */
  async deleteCollection(id: number): Promise<boolean> {
    const db = getDatabase()
    return await db.deleteMovieCollection(id)
  }

  /**
   * Get collection stats
   */
  getStats(sourceId?: string): { total: number; complete: number; incomplete: number; totalMissing: number; avgCompleteness: number } {
    const db = getDatabase()
    return db.getMovieCollectionStats(sourceId)
  }
}

// Singleton instance
let serviceInstance: MovieCollectionService | null = null

export function getMovieCollectionService(): MovieCollectionService {
  if (!serviceInstance) {
    serviceInstance = new MovieCollectionService()
  }
  return serviceInstance
}
