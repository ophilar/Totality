import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { dialog, shell } from 'electron'
import * as path from 'node:path'
import { z } from 'zod'
import { getDatabase } from '../database/getDatabase'
import { getQualityAnalyzer } from '../services/QualityAnalyzer'
import { getTaskQueueService } from '../services/TaskQueueService'
import { getWebServerService } from '../services/WebServerService'
import { getTMDBService } from '../services/TMDBService'
import { invalidateNfsMappingsCache } from '../providers/kodi/KodiDatabaseSchema'
import { getErrorMessage, isNodeError } from './utils'
import { safeSend, getWindowFromEvent } from './utils/safeSend'
import { emitLibraryUpdated } from './utils/libraryEvents'
import fs from 'fs/promises'
import type { MediaItem } from '../types/database'
import { validateInput, PositiveIntSchema, NonEmptyStringSchema, SettingKeySchema, SettingValueSchema, MediaItemFiltersSchema, TVShowFiltersSchema, MediaItemSchema, QualityScoreSchema, NfsMappingsSchema, ExportCSVOptionsSchema, AddExclusionSchema, OptionalSourceIdSchema, FilePathSchema, LetterOffsetSchema } from '../validation/schemas'
import { SETTING_KEYS, CREDENTIAL_SETTING_KEYS } from '../../shared/settingKeys'

import { operationRequestRegistry } from './utils/OperationRequestRegistry'
import { createIpcHandler, createIpcHandlerWithEvent, createValidatedIpcHandlerWithEvent } from './utils/createHandler'

/**
 * Register all database-related IPC handlers
 */
export function registerDatabaseHandlers() {
  const db = getDatabase()

  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.dbCancelOperation, z.string().min(1).max(100), async (event, requestId) => ({
    status: operationRequestRegistry.cancel(event.sender.id, requestId),
  }))

  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.operationsGetActivity, z.tuple([]), async (event) => operationRequestRegistry.getSnapshot(event.sender.id))
  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.operationsGetResult, z.string().min(1).max(100), async (event, requestId) => operationRequestRegistry.getResult(event.sender.id, requestId))
  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.operationsDismiss, z.string().min(1).max(100), async (event, requestId) => {
    operationRequestRegistry.dismiss(event.sender.id, requestId)
    db.clearPreflightRequestArtifacts(requestId)
  })
  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.operationsSetPaused, z.tuple([z.string().min(1).max(100), z.boolean()]), async (event, requestId, paused) => ({
    status: operationRequestRegistry.setPaused(event.sender.id, requestId, paused),
  }))

  // ============================================================================
  // MEDIA ITEMS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbGetMediaItems, async (filters?: unknown, projection?: unknown) => {
    try {
      const validFilters = filters !== undefined ? validateInput(MediaItemFiltersSchema, filters, 'db:getMediaItems') : undefined
      const validProjection = projection === undefined ? undefined : validateInput(z.literal('card'), projection, 'db:getMediaItems.projection')
      if (validProjection === 'card') return db.getMediaItems(validFilters, validProjection)
      const items = db.getMediaItems(validFilters) as MediaItem[]
      // Debug logging for movies without year data
      const moviesWithoutYear = items.filter((i: MediaItem) => i.type === 'movie' && !i.year)
      if (moviesWithoutYear.length > 0) {
        console.log(`[IPC] Warning: ${moviesWithoutYear.length} movies without year data`)
        // Log first few for debugging
        moviesWithoutYear.slice(0, 5).forEach(m => {
          console.log(`[IPC]   - "${m.title}" (id: ${m.id})`)
        })
      }
      return items
    } catch (error) {
      console.error('Error getting media items:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbCountMediaItems, async (filters?: unknown) => {
    try {
      const validFilters = filters !== undefined ? validateInput(MediaItemFiltersSchema, filters, 'db:countMediaItems') : undefined
      return db.countMediaItems(validFilters)
    } catch (error) {
      console.error('Error counting media items:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetOptimizationMetrics, async (filters?: unknown) => {
    try {
      const validFilters = filters !== undefined ? validateInput(MediaItemFiltersSchema, filters, 'db:getOptimizationMetrics') : undefined
      return db.getOptimizationMetrics(validFilters)
    } catch (error) {
      console.error('Error getting optimization metrics:', error)
      throw error
    }
  })

  // ============================================================================
  // TV SHOWS (grouped by series_title)
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbGetTVShows, async (filters?: unknown) => {
    try {
      const validFilters = validateInput(TVShowFiltersSchema, filters, 'db:getTVShows')
      return db.getTVShows(validFilters)
    } catch (error) {
      console.error('Error getting TV shows:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbCountTV, async (kind: unknown, filters?: unknown) => {
    const unit = validateInput(z.enum(['shows', 'episodes']), kind, 'db:countTV.kind')
    const validFilters = validateInput(TVShowFiltersSchema, filters, 'db:countTV.filters')
    return unit === 'shows' ? db.countTVShows(validFilters) : db.countTVEpisodes(validFilters)
  })

  createIpcHandler(IPC_CHANNELS.dbGetLetterOffset, async (params: unknown) => {
    try {
      const { table, letter, sourceId, libraryId } = validateInput(LetterOffsetSchema, params, 'db:getLetterOffset')
      return db.getLetterOffset(table, letter, { sourceId, libraryId })
    } catch (error) {
      console.error('Error getting letter offset:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetMediaItemById, async (id: unknown) => {
    try {
      const validId = validateInput(PositiveIntSchema, id, 'db:getMediaItemById')
      return db.getMediaItemById(validId)
    } catch (error) {
      console.error('Error getting media item:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbUpsertMediaItem, async (item: unknown) => {
    try {
      const validItem = validateInput(MediaItemSchema, item, 'db:upsertMediaItem')
      return await db.upsertMediaItem(validItem)
    } catch (error) {
      console.error('Error upserting media item:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetMediaItemVersions, async (mediaItemId: unknown) => {
    try {
      const validId = validateInput(PositiveIntSchema, mediaItemId, 'db:getMediaItemVersions')
      return db.getMediaItemVersions(validId)
    } catch (error) {
      console.error('Error getting media item versions:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbDeleteMediaItem, async (id: unknown) => {
    try {
      const validId = validateInput(PositiveIntSchema, id, 'db:deleteMediaItem')
      await db.deleteMediaItem(validId)
      emitLibraryUpdated({ type: 'media' })
      return true
    } catch (error) {
      console.error('Error deleting media item:', error)
      throw error
    }
  })

  // ============================================================================
  // QUALITY SCORES
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbGetQualityScores, async () => {
    try {
      return db.getQualityScores()
    } catch (error) {
      console.error('Error getting quality scores:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetQualityScoreByMediaId, async (mediaItemId: unknown) => {
    try {
      const validMediaItemId = validateInput(PositiveIntSchema, mediaItemId, 'db:getQualityScoreByMediaId')
      return db.getQualityScoreByMediaId(validMediaItemId)
    } catch (error) {
      console.error('Error getting quality score:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbUpsertQualityScore, async (score: unknown) => {
    try {
      const validScore = validateInput(QualityScoreSchema, score, 'db:upsertQualityScore')
      return await db.upsertQualityScore(validScore)
    } catch (error) {
      console.error('Error upserting quality score:', error)
      throw error
    }
  })

  // ============================================================================
  // SETTINGS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbGetSetting, async (key: unknown) => {
    try {
      const validKey = validateInput(SettingKeySchema, key, 'db:getSetting')
      if(validKey===SETTING_KEYS.optimstream_runtime_binding) throw new Error('Use desktop OptimStream settings')
      return db.getSetting(validKey)
    } catch (error) {
      console.error('Error getting setting:', error)
      throw error
    }
  })

  createIpcHandlerWithEvent(IPC_CHANNELS.dbSetSetting, async (event, key: unknown, value: unknown) => {
    try {
      const validKey = validateInput(SettingKeySchema, key, 'db:setSetting')
      if(validKey===SETTING_KEYS.optimstream_runtime_binding) throw new Error('Use desktop OptimStream settings')
      const validValue = validateInput(SettingValueSchema, value, 'db:setSetting')
      console.log('[IPC db:setSetting]', validKey, CREDENTIAL_SETTING_KEYS.has(validKey) || validKey === SETTING_KEYS.web_sessions ? '(redacted)' : validValue)
      const webAccessPolicyChanged = validKey === SETTING_KEYS.web_access_pin || validKey === SETTING_KEYS.web_access_ip_allowlist
      const previousValue = webAccessPolicyChanged || validKey === SETTING_KEYS.optimization_default_target_profile_id || validKey.startsWith('quality_')
        ? await db.getSetting(validKey)
        : null
      await db.setSetting(validKey, validValue)
      if (webAccessPolicyChanged && previousValue !== validValue) await getWebServerService()?.revokeSessions()
      const targetProfileChanged = validKey === SETTING_KEYS.optimization_default_target_profile_id && previousValue !== validValue
      const mediaQualitySettingChanged = validKey.startsWith('quality_') && !validKey.startsWith('quality_music_') && previousValue !== validValue

      // Invalidate quality analyzer cache when quality settings change
      if (validKey.startsWith('quality_') || targetProfileChanged) {
        getQualityAnalyzer().invalidateThresholdsCache()
      }
      if (targetProfileChanged) {
        await db.setSetting(SETTING_KEYS.optimization_savings_reanalysis_pending, 'true')
        getTaskQueueService().addTask({ type: 'media-analysis', label: 'Measure media files', options: { completedMediaItemIds: [] } })
      }
      if (mediaQualitySettingChanged) {
        await db.setSetting(SETTING_KEYS.optimization_quality_reanalysis_pending, 'true')
        getTaskQueueService().addTask({ type: 'quality-analysis', label: 'Refresh media quality' })
      }

      // Refresh TMDB API key when it changes (no restart needed)
      if (validKey === SETTING_KEYS.tmdb_api_key) {
        await getTMDBService().refreshApiKey()
      }

      // Broadcast settings change event to all windows
      const win = getWindowFromEvent(event)
      safeSend(win, IPC_CHANNELS.settingsChanged, { key: validKey, hasValue: !!validValue })

      return true
    } catch (error) {
      console.error('Error setting setting:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.tmdbTestApiKey, async (apiKey: unknown) => {
    // Do not include supplied credential values in validation errors.
    if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 256) {
      throw new Error('A valid TMDB API key string is required')
    }
    return getTMDBService().testApiKey(apiKey)
  })

  createIpcHandler(IPC_CHANNELS.dbGetAllSettings, async () => {
    try {
      const settings=await db.getAllSettings()
      delete settings[SETTING_KEYS.optimstream_runtime_binding]
      return settings
    } catch (error) {
      console.error('Error getting all settings:', error)
      throw error
    }
  })

  // NFS Mount Mappings (for Kodi NFS path conversion)
  createIpcHandler(IPC_CHANNELS.settingsGetNfsMappings, async () => {
    try {
      const json = await db.getSetting(SETTING_KEYS.nfs_mount_mappings)
      return json ? JSON.parse(json) : {}
    } catch (error) {
      console.error('Error getting NFS mappings:', error)
      return {}
    }
  })

  createIpcHandler(IPC_CHANNELS.settingsSetNfsMappings, async (mappings: unknown) => {
    try {
      const validMappings = validateInput(NfsMappingsSchema, mappings, 'settings:setNfsMappings')
      await db.setSetting(SETTING_KEYS.nfs_mount_mappings, JSON.stringify(validMappings))
      invalidateNfsMappingsCache()
      return true
    } catch (error) {
      console.error('Error setting NFS mappings:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.settingsTestNfsMapping, async (nfsPath: unknown, localPath: unknown) => {
    validateInput(NonEmptyStringSchema, nfsPath, 'settings:testNfsMapping')
    const validLocalPath = validateInput(FilePathSchema, localPath, 'settings:testNfsMapping')
    try {
      const stats = await fs.stat(validLocalPath)
      if (!stats.isDirectory()) {
        return { success: false, error: `Path is not a directory: ${validLocalPath}` }
      }

      const entries = await fs.readdir(validLocalPath, { withFileTypes: true })
      const folderCount = entries.filter(e => e.isDirectory()).length
      const fileCount = entries.filter(e => e.isFile()).length

      return {
        success: true,
        folderCount,
        fileCount,
        message: `Found ${entries.length} items (${folderCount} folders, ${fileCount} files)`
      }
    } catch (error: unknown) {
      // Provide user-friendly error messages
      let errorMessage = getErrorMessage(error) || `Unable to access: ${validLocalPath}`
      if (isNodeError(error)) {
        if (error.code === 'ENOENT') {
          errorMessage = `Path does not exist: ${validLocalPath}`
        } else if (error.code === 'EACCES') {
          errorMessage = `Permission denied: ${validLocalPath}`
        } else if (error.code === 'ENOTDIR') {
          errorMessage = `Not a directory: ${validLocalPath}`
        }
      }
      return { success: false, error: errorMessage }
    }
  })

  // ============================================================================
  // STATISTICS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbGetDashboardLifecycle, async (sourceId?: unknown) => {
    const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'db:getDashboardLifecycle')
    return db.getDashboardLifecycle(validSourceId)
  })

  createIpcHandler(IPC_CHANNELS.dbGetLibraryStats, async (sourceId?: unknown) => {
    try {
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'db:getLibraryStats')
      return db.getLibraryStats(validSourceId)
    } catch (error) {
      console.error('Error getting library stats:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetStorageAnalytics, async (sourceId?: unknown) => {
    try {
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'db:getStorageAnalytics.sourceId')
      return db.getStorageAnalytics(validSourceId)
    } catch (error) {
      console.error('Error getting storage analytics:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetDuplicateMedia, async (sourceId?: unknown) => {
    try {
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'db:getDuplicateMedia.sourceId')
      return db.getDuplicateMedia(validSourceId)
    } catch (error) {
      console.error('Error getting duplicate media:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetLibraryHealthScores, async () => {
    try {
      return db.getLibraryHealthScores()
    } catch (error) {
      console.error('Error getting library health scores:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetRecentlyUpgraded, async (days?: unknown, sourceId?: unknown) => {
    try {
      const validDays = days !== undefined ? validateInput(z.number().int().min(1).max(365), days, 'db:getRecentlyUpgraded') : 30
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'db:getRecentlyUpgraded.sourceId')
      return db.getRecentlyUpgraded(validDays, validSourceId)
    } catch (error) {
      console.error('Error getting recently upgraded items:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbGetRecentlyAdded, async (days?: unknown, limit?: unknown) => {
    try {
      const validDays = days !== undefined ? validateInput(z.number().int().min(1).max(365), days, 'db:getRecentlyAdded') : 14
      const validLimit = limit !== undefined ? validateInput(z.number().int().min(1).max(500), limit, 'db:getRecentlyAdded') : 50
      return db.getRecentlyAdded(validDays, validLimit)
    } catch (error) {
      console.error('Error getting recently added items:', error)
      throw error
    }
  })

  // ============================================================================
  // PERSON FILMOGRAPHY COMPLETENESS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.personGetCompleteness, async (personType?: unknown, sourceId?: unknown) => {
    try {
      const validType = validateInput(z.enum(['director', 'actor']).optional(), personType, 'person:getCompleteness.personType')
      const validSourceId = validateInput(OptionalSourceIdSchema, sourceId, 'person:getCompleteness.sourceId')
      return db.getPersonCompleteness(validType, validSourceId)
    } catch (error) {
      console.error('Error getting person completeness:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.personSearchTMDB, async (query: unknown) => {
    try {
      const name = validateInput(z.string().min(1).max(200), query, 'person:searchTMDB')
      const tmdb = getTMDBService()
      await tmdb.initialize()
      const results = await tmdb.searchPerson(name)
      const persons = (results.results || []).slice(0, 6)

      // Fetch credits for each person to determine available roles
      const enriched = await Promise.all(persons.map(async (p: { id: number; name: string; profile_path: string | null; known_for_department: string }) => {
        try {
          const credits = await tmdb.getPersonMovieCredits(p.id)
          const roles: string[] = []
          if (credits.cast.length > 0) roles.push('actor')
          const crewJobs = new Set(credits.crew.map(c => c.job))
          if (crewJobs.has('Director')) roles.push('director')
          if (crewJobs.has('Writer') || crewJobs.has('Screenplay') || crewJobs.has('Story')) roles.push('writer')
          if (crewJobs.has('Original Music Composer') || crewJobs.has('Music')) roles.push('composer')
          if (crewJobs.has('Director of Photography')) roles.push('cinematographer')
          if (crewJobs.has('Editor')) roles.push('editor')
          return {
            id: p.id,
            name: p.name,
            profile_url: p.profile_path ? tmdb.buildImageUrl(p.profile_path, 'w300') : null,
            known_for: p.known_for_department,
            roles,
          }
        } catch {
          return {
            id: p.id,
            name: p.name,
            profile_url: p.profile_path ? tmdb.buildImageUrl(p.profile_path, 'w300') : null,
            known_for: p.known_for_department,
            roles: [p.known_for_department === 'Directing' ? 'director' : 'actor'],
          }
        }
      }))
      return enriched
    } catch (error) {
      console.error('Error searching TMDB persons:', error)
      return []
    }
  })

  createIpcHandler(IPC_CHANNELS.personAnalyze, async (personName: unknown, personType: unknown) => {
    try {
      const name = validateInput(z.string().min(1).max(200), personName, 'person:analyze')
      const type = validateInput(z.enum(['director', 'actor', 'writer', 'composer', 'cinematographer', 'editor']), personType, 'person:analyze')

      const tmdb = getTMDBService()
      await tmdb.initialize()

      // Search for the person
      const searchResults = await tmdb.searchPerson(name)
      if (!searchResults.results || searchResults.results.length === 0) {
        throw new Error(`Person "${name}" not found on TMDB`)
      }

      const person = searchResults.results[0]
      const credits = await tmdb.getPersonMovieCredits(person.id)

      // Map person type to crew job filter
      const crewJobMap: Record<string, string[]> = {
        director: ['Director'],
        writer: ['Writer', 'Screenplay', 'Story'],
        composer: ['Original Music Composer', 'Music'],
        cinematographer: ['Director of Photography'],
        editor: ['Editor'],
      }

      // Get the relevant credits based on type
      const filmography = type === 'actor'
        ? credits.cast
        : credits.crew.filter(c => (crewJobMap[type] || []).includes(c.job))

      // Filter to released movies only (no future releases, no TV specials)
      const validMovies = filmography.filter(m =>
        m.title && m.release_date && m.release_date <= new Date().toISOString().split('T')[0]
      )

      // Check which movies we own (by TMDB ID) — use getMediaItems with tmdb_id filter
      const allOwnedMovies = db.getMediaItems({ type: 'movie' })
      const ownedTmdbSet = new Set(allOwnedMovies.filter(m => m.tmdb_id).map(m => m.tmdb_id as string))
      const ownedTmdbIds = new Set<string>()
      for (const movie of validMovies) {
        if (ownedTmdbSet.has(movie.id.toString())) ownedTmdbIds.add(movie.id.toString())
      }

      const missingMovies = validMovies
        .filter(m => !ownedTmdbIds.has(m.id.toString()))
        .map(m => ({
          tmdb_id: m.id.toString(),
          title: m.title,
          year: m.release_date ? parseInt(m.release_date.split('-')[0], 10) : null,
          poster_path: m.poster_path,
        }))

      const totalMovies = validMovies.length
      const ownedMovies = totalMovies - missingMovies.length
      const pct = totalMovies > 0 ? Math.round((ownedMovies / totalMovies) * 100) : 100

      db.upsertPersonCompleteness({
        person_type: type,
        person_name: person.name,
        tmdb_person_id: person.id,
        total_movies: totalMovies,
        owned_movies: ownedMovies,
        missing_movies: JSON.stringify(missingMovies),
        owned_movie_ids: JSON.stringify(Array.from(ownedTmdbIds)),
        completeness_percentage: pct,
        profile_url: person.profile_path
          ? `https://image.tmdb.org/t/p/w185${person.profile_path}`
          : undefined,
      })

      return { name: person.name, totalMovies, ownedMovies, missingCount: missingMovies.length, percentage: pct }
    } catch (error) {
      console.error('Error analyzing person filmography:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.personDelete, async (id: unknown) => {
    try {
      const validId = validateInput(PositiveIntSchema, id, 'person:delete')
      db.deletePersonCompleteness(validId)
    } catch (error) {
      console.error('Error deleting person completeness:', error)
      throw error
    }
  })

  // ============================================================================
  // WATCHLIST SYNC (Trakt / Letterboxd)
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.syncPlexWatchlist, async () => {
    try {
      // Get Plex token from saved settings
      const plexToken = await db.getSetting(SETTING_KEYS.plex_token)
      if (!plexToken) throw new Error('No Plex account connected. Add a Plex source first.')
      const { getWatchlistSyncService } = await import('../services/WatchlistSyncService')
      return await getWatchlistSyncService().syncPlex(plexToken)
    } catch (error) {
      console.error('Error syncing Plex watchlist:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.syncTrakt, async (username: unknown) => {
    try {
      const validUsername = validateInput(z.string().min(1).max(100), username, 'sync:trakt')
      const { getWatchlistSyncService } = await import('../services/WatchlistSyncService')
      return await getWatchlistSyncService().syncTrakt(validUsername)
    } catch (error) {
      console.error('Error syncing Trakt watchlist:', error)
      throw error
    }
  })



  createIpcHandler(IPC_CHANNELS.syncFetchPlex, async () => {
    try {
      const plexToken = await db.getSetting(SETTING_KEYS.plex_token)
      if (!plexToken) throw new Error('No Plex account connected.')
      const { getWatchlistSyncService } = await import('../services/WatchlistSyncService')
      return await getWatchlistSyncService().fetchPlex(plexToken)
    } catch (error) {
      console.error('Error fetching Plex watchlist:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.syncFetchTrakt, async (username: unknown) => {
    try {
      const validUsername = validateInput(z.string().min(1).max(100), username, 'sync:fetchTrakt')
      const { getWatchlistSyncService } = await import('../services/WatchlistSyncService')
      return await getWatchlistSyncService().fetchTrakt(validUsername)
    } catch (error) {
      console.error('Error fetching Trakt watchlist:', error)
      throw error
    }
  })

  // ============================================================================
  // RELEASE ALERTS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.releaseAlertsCheck, async () => {
    try {
      const { getReleaseAlertService } = await import('../services/ReleaseAlertService')
      return await getReleaseAlertService().checkForReleases()
    } catch (error) {
      console.error('Error checking release alerts:', error)
      throw error
    }
  })

  // ============================================================================
  // MATCH FIXING - Fix incorrect TMDB matches for movies
  // ============================================================================

  /**
   * Search TMDB for movies to fix a match
   */
  const OptionalYearSchema = z.number().int().min(1800).max(2100).optional()

  createIpcHandler(IPC_CHANNELS.movieSearchTMDB, async (query: unknown, year?: unknown) => {
    try {
      const validQuery = validateInput(NonEmptyStringSchema, query, 'movie:searchTMDB')
      const validYear = validateInput(OptionalYearSchema, year, 'movie:searchTMDB')
      console.log('[movie:searchTMDB] Searching for:', validQuery, 'year:', validYear)
      const tmdb = getTMDBService()
      await tmdb.initialize()
      const response = await tmdb.searchMovie(validQuery, validYear)
      console.log('[movie:searchTMDB] Got response:', JSON.stringify(response).substring(0, 500))

      // Handle null/undefined results
      if (!response || !response.results) {
        console.log('[movie:searchTMDB] No results in response')
        return []
      }

      console.log('[movie:searchTMDB] Got', response.results.length, 'results')

      // Transform results and enrich with physical/digital release dates
      const region = (await db.getSetting(SETTING_KEYS.store_region) || 'US').toUpperCase()
      const results = await Promise.all(response.results.slice(0, 10).map(async movie => {
        let physical_release_date: string | null = null
        try {
          const releaseDates = await tmdb.getMovieReleaseDates(movie.id.toString())
          let countryReleases = releaseDates.results.find(r => r.iso_3166_1 === region)
          if (!countryReleases && region !== 'US') countryReleases = releaseDates.results.find(r => r.iso_3166_1 === 'US')
          if (countryReleases) {
            // Prefer Physical (5), fall back to Digital (4)
            const physical = countryReleases.release_dates.find(r => r.type === 5)
            const digital = countryReleases.release_dates.find(r => r.type === 4)
            const best = physical || digital
            if (best) physical_release_date = best.release_date.split('T')[0]
          }
        } catch (error) {
          console.warn(`[movie:searchTMDB] Could not load release dates for "${movie.title}":`, error)
        }
        return {
          id: movie.id,
          title: movie.title,
          release_date: movie.release_date,
          physical_release_date,
          overview: movie.overview,
          poster_url: tmdb.buildImageUrl(movie.poster_path, 'w500'),
          vote_average: movie.vote_average,
        }
      }))
      console.log('[movie:searchTMDB] Returning', results.length, 'transformed results')
      return results
    } catch (error) {
      console.error('Error searching TMDB for movies:', error)
      throw error
    }
  })

  /**
   * Fix the TMDB match for a movie
   */
  createIpcHandler(IPC_CHANNELS.movieFixMatch, async (mediaItemId: unknown, tmdbId: unknown) => {
    try {
      const validMediaItemId = validateInput(PositiveIntSchema, mediaItemId, 'movie:fixMatch')
      const validTmdbId = validateInput(PositiveIntSchema, tmdbId, 'movie:fixMatch')
      const tmdb = getTMDBService()

      // Get movie details from TMDB for the poster, title, and year
      await tmdb.initialize()
      const movieDetails = await tmdb.getMovieDetails(validTmdbId.toString())
      const posterUrl = tmdb.buildImageUrl(movieDetails.poster_path, 'w500') || undefined
      const title = movieDetails.title
      const year = movieDetails.release_date
        ? parseInt(movieDetails.release_date.split('-')[0], 10)
        : undefined

      // Update the movie with the new TMDB ID, poster, title, and year
      await db.updateMovieMatch(validMediaItemId, validTmdbId.toString(), posterUrl, title, year, movieDetails.original_language)

      // Send library update for live refresh
      emitLibraryUpdated({ type: 'media' })

      return {
        success: true,
        tmdbId: validTmdbId,
        posterUrl,
        title,
        year,
      }
    } catch (error) {
      console.error('Error fixing movie match:', error)
      throw error
    }
  })

  // ============================================================================
  // DATA MANAGEMENT - Export/Import/Reset
  // ============================================================================

  /**
   * Get the database file path
   */
  createIpcHandler(IPC_CHANNELS.dbGetPath, async () => {
    try {
      return db.getDbPath()
    } catch (error) {
      console.error('Error getting database path:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbOpenFolder, async () => {
    try {
      const dbPath = db.getDbPath()
      const folder = path.dirname(dbPath)
      await shell.openPath(folder)
      return { success: true }
    } catch (error) {
      console.error('Error opening database folder:', error)
      return { success: false }
    }
  })

  /**
   * Export database to JSON file
   */
  createIpcHandlerWithEvent(IPC_CHANNELS.dbExport, async (event) => {
    try {
      const win = getWindowFromEvent(event)
      if (!win) throw new Error('No window found')

      // Show save dialog
      const result = await dialog.showSaveDialog(win, {
        title: 'Export Database',
        defaultPath: `totality-backup-${new Date().toISOString().split('T')[0]}.json`,
        filters: [
          { name: 'JSON Files', extensions: ['json'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) {
        return { success: false, cancelled: true }
      }

      // Export data
      const data = db.exportData()
      await fs.writeFile(result.filePath, JSON.stringify(data, null, 2), 'utf-8')

      return { success: true, path: result.filePath }
    } catch (error: unknown) {
      console.error('Error exporting database:', error)
      throw error
    }
  })

  /**
   * Export working document CSV for tracking upgrades and completions
   */
  createIpcHandlerWithEvent(IPC_CHANNELS.dbExportCSV, async (event, options: unknown) => {
    try {
      const validOptions = validateInput(ExportCSVOptionsSchema, options, 'db:exportCSV')
      const win = getWindowFromEvent(event)
      if (!win) throw new Error('No window found')

      // Show save dialog
      const result = await dialog.showSaveDialog(win, {
        title: 'Export Working Document',
        defaultPath: `totality-working-${new Date().toISOString().split('T')[0]}.csv`,
        filters: [
          { name: 'CSV Files', extensions: ['csv'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) {
        return { success: false, cancelled: true }
      }

      // Export data as CSV
      const csv = await db.exportWorkingCSV({
        includeUpgrades: validOptions.includeUpgrades ?? false,
        includeMissingMovies: validOptions.includeMissingMovies ?? false,
        includeMissingEpisodes: validOptions.includeMissingEpisodes ?? false,
        includeMissingAlbums: validOptions.includeMissingAlbums ?? false,
        includeMusicUpgrades: validOptions.includeMusicUpgrades,
      })
      await fs.writeFile(result.filePath, csv, 'utf-8')

      return { success: true, path: result.filePath }
    } catch (error: unknown) {
      console.error('Error exporting CSV:', error)
      throw error
    }
  })

  /**
   * Import database from JSON file
   */
  createIpcHandlerWithEvent(IPC_CHANNELS.dbImport, async (event) => {
    try {
      const win = getWindowFromEvent(event)
      if (!win) throw new Error('No window found')

      // Show open dialog
      const result = await dialog.showOpenDialog(win, {
        title: 'Import Database',
        filters: [
          { name: 'JSON Files', extensions: ['json'] },
          { name: 'All Files', extensions: ['*'] },
        ],
        properties: ['openFile'],
      })

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, cancelled: true }
      }

      // Read and parse file
      const content = await fs.readFile(result.filePaths[0], 'utf-8')
      const data = JSON.parse(content)

      // Validate it looks like our export format
      if (!data._meta || !Array.isArray(data._meta)) {
        throw new Error('Invalid export file format')
      }

      // Import data
      const importResult = await db.importData(data)

      return {
        success: true,
        imported: importResult.imported,
        errors: importResult.errors,
      }
    } catch (error: unknown) {
      console.error('Error importing database:', error)
      throw error
    }
  })

  /**
   * Reset the database (delete all data)
   */
  createIpcHandler(IPC_CHANNELS.dbReset, async () => {
    try {
      await db.resetDatabase()
      return { success: true }
    } catch (error: unknown) {
      console.error('Error resetting database:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbResetLibraryData, async () => {
    try {
      await db.resetLibraryData()
      return { success: true }
    } catch (error: unknown) {
      console.error('Error resetting library data:', error)
      throw error
    }
  })

  // ============================================================================
  // GLOBAL SEARCH
  // ============================================================================

  /**
   * Search across all media types for global search bar
   */
  createIpcHandler(IPC_CHANNELS.mediaSearch, async (query: unknown) => {
    const validQuery = validateInput(NonEmptyStringSchema, query, 'media:search')
    return db.globalSearch(validQuery)
  })

  /**
   * Check ownership + quality for a batch of TMDB IDs
   */
  createIpcHandler(IPC_CHANNELS.mediaCheckOwnership, async (tmdbIds: unknown) => {
    try {
      const ids = validateInput(z.array(z.string()), tmdbIds, 'media:checkOwnership')
      if (ids.length === 0) return {}
      const items = db.getMediaItemsByTmdbIds(ids)
      const result: Record<string, { quality_tier?: string; tier_quality?: string }> = {}
      for (const [tmdbId, item] of items) {
        const score = db.getQualityScore(item.id!)
        result[tmdbId] = {
          quality_tier: score?.quality_tier || undefined,
          tier_quality: score?.tier_quality || undefined,
        }
      }
      return result
    } catch (error) {
      console.error('Error checking ownership:', error)
      return {}
    }
  })

  // ============================================================================
  // EXCLUSIONS
  // ============================================================================

  createIpcHandler(IPC_CHANNELS.dbAddExclusion, async (exclusionType: unknown, referenceId?: unknown, referenceKey?: unknown, parentKey?: unknown, title?: unknown) => {
    try {
      const validArgs = validateInput(AddExclusionSchema, { exclusionType, referenceId, referenceKey, parentKey, title }, 'db:addExclusion')
      console.log('[IPC db:addExclusion]', validArgs.exclusionType, validArgs.title || validArgs.referenceKey || '')
      const result = db.addExclusion(validArgs.exclusionType, validArgs.referenceId, validArgs.referenceKey, validArgs.parentKey, validArgs.title)
      emitLibraryUpdated({ type: 'exclusions' })
      return result
    } catch (error) {
      console.error('Error adding exclusion:', error)
      throw error
    }
  })

  createIpcHandler(IPC_CHANNELS.dbRemoveExclusion, async (id: unknown) => {
    try {
      const validId = validateInput(PositiveIntSchema, id, 'db:removeExclusion')
      console.log('[IPC db:removeExclusion] id:', validId)
      db.removeExclusion(validId)
      emitLibraryUpdated({ type: 'exclusions' })
    } catch (error) {
      console.error('Error removing exclusion:', error)
      throw error
    }
  })

  const OptionalStringSchema = z.string().max(500).optional()

  createIpcHandler(IPC_CHANNELS.dbGetExclusions, async (exclusionType?: unknown, parentKey?: unknown) => {
    try {
      const validExclusionType = validateInput(OptionalStringSchema, exclusionType, 'db:getExclusions')
      const validParentKey = validateInput(OptionalStringSchema, parentKey, 'db:getExclusions')
      return db.getExclusions(validExclusionType, validParentKey)
    } catch (error) {
      console.error('Error getting exclusions:', error)
      return []
    }
  })

  console.log('Database IPC handlers registered')
}
