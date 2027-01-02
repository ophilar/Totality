import type { BetterSQLiteService } from './BetterSQLiteService'
import type { PlaybackTargetProfileRepository } from './repositories/PlaybackTargetProfileRepository'
import type { MediaRemuxJobRepository } from './repositories/MediaRemuxJobRepository'

import type {
  MediaItem, MediaItemVersion, MediaSource,
  QualityScore,
  SeriesCompleteness, MovieCollection,
  MusicArtist, MusicAlbum, MusicTrack, MusicFilters,
  ArtistCompleteness, AlbumCompleteness,
  WishlistItem,
  TVShowFilters,
} from '../types/database'
import type {
  Notification, NotificationCountResult,
} from '../types/monitoring'

/** Compare-and-set metadata for a reviewed optimization admission. */
export interface QueueReviewUpdate {
  key: string
  expected: string
  value: string | null
}

export interface DatabaseServiceInterface {
  readonly playbackTargetProfiles: PlaybackTargetProfileRepository
  readonly mediaRemuxJobs: MediaRemuxJobRepository
  readonly media: BetterSQLiteService['media']
  readonly sources: BetterSQLiteService['sources']
  // --- Lifecycle ---
  isInitialized: boolean
  initialize(): Promise<void> | void
  close(): Promise<void> | void
  forceSave(): Promise<void> | void
  startBatch(): void
  transaction<T>(operation: () => T): T
  endBatch(): Promise<void>
  isInBatchMode(): boolean
  getDbPath(): string

  // --- Settings ---
  readonly config: BetterSQLiteService['config']
  getSetting(key: string): Promise<string | null>
  setSetting(key: string, value: string): void | Promise<void>
  deleteSetting(key: string): void | Promise<void>
  getAllSettings(): Promise<Record<string, string>>
  getSettingsByPrefix(prefix: string): Promise<Record<string, string>>
  getRawSetting(key: string): string | null

  // --- TMDB Cache ---
  getTmdbCache(key: string): { data: string; cached_at: number } | null
  setTmdbCache(key: string, data: string): void | Promise<void>

  // --- Media Items ---
  getMediaItems: BetterSQLiteService['getMediaItems']
  getMediaItem(id: number): MediaItem | null
  getMediaItemByPath: BetterSQLiteService['getMediaItemByPath']
  getMediaItemByProviderId(providerId: string, sourceId?: string): MediaItem | null
  getMediaItemsByTmdbIds(tmdbIds: string[]): Map<string, MediaItem>
  countMediaItems: BetterSQLiteService['countMediaItems']
  getMediaItemsCountBySource(sourceId: string): number
  getPlexVideoRevisions: BetterSQLiteService['getPlexVideoRevisions']
  clearPlexVideoRevision: BetterSQLiteService['clearPlexVideoRevision']
  recordPlexVideoRevision: BetterSQLiteService['recordPlexVideoRevision']
  upsertMediaItem: BetterSQLiteService['upsertMediaItem']
  deleteMediaItem(id: number): void | Promise<void>
  deleteMediaItemsForSource(sourceId: string): void | Promise<void>
  updateMediaItemArtwork: BetterSQLiteService['updateMediaItemArtwork']
  cleanupOrphanedMediaData(): number

  // --- Media Item Versions ---
  upsertMediaItemVersion(version: MediaItemVersion): number
  getMediaItemVersions(mediaItemId: number): MediaItemVersion[]
  getItemVersionsForMediaIds(mediaItemIds: number[]): Map<number, MediaItemVersion[]>
  updateMediaItemVersionQuality: BetterSQLiteService['updateMediaItemVersionQuality']
  deleteMediaItemVersions(mediaItemId: number): void
  syncMediaItemVersions(mediaItemId: number, versions: MediaItemVersion[], mode?: 'replace' | 'merge'): void
  updateBestVersion(mediaItemId: number): void

  // --- Quality Scores ---
  upsertQualityScore: BetterSQLiteService['upsertQualityScore']
  getQualityScore(mediaItemId: number): QualityScore | null
  getQualityScoreByMediaId(mediaItemId: number): QualityScore | null
  getQualityScores(): QualityScore[]

  // --- Media Sources ---
  getMediaSources(type?: string): Promise<MediaSource[]>
  getEnabledMediaSources(): Promise<MediaSource[]>
  getMediaSource(sourceId: string): Promise<MediaSource | null>
  getMediaSourceById(sourceId: string): Promise<MediaSource | null>
  upsertMediaSource(source: Partial<MediaSource> & { source_id: string; source_type: string; display_name: string }): void | Promise<void>
  deleteMediaSource(sourceId: string): void | Promise<void>
  updateSourceConnectionTime(sourceId: string): void | Promise<void>
  updateSourceScanTime(sourceId: string): void | Promise<void>

  // --- Library Scans ---
  updateLibraryScanTime(sourceId: string, libraryId: string, libraryName: string, libraryType: string, itemsScanned?: number): void
  getLibraryScanTime(sourceId: string, libraryId: string): string | null
  getLibraryScanTimes(sourceId: string): Map<string, { lastScanAt: string; itemsScanned: number }>
  deleteLibraryScanTimes(sourceId: string): void | Promise<void>
  isLibraryEnabled(sourceId: string, libraryId: string): boolean
  getSourceLibraries: BetterSQLiteService['getSourceLibraries']
  toggleLibrary(sourceId: string, libraryId: string, enabled: boolean): void | Promise<void>
  setLibraryEnabled(sourceId: string, libraryId: string, libraryName: string, libraryType: string, enabled: boolean): void | Promise<void>
  setLibrariesEnabled(sourceId: string, libraries: Array<{ id: string; name: string; type: string; enabled: boolean }>): void | Promise<void>
  setLibraryUpgradeTier(sourceId: string, libraryId: string, minTier: string | null): void | Promise<void>
  getEnabledLibraryIds(sourceId: string): string[]

  // --- Library Stats ---
  getLibraryStats: BetterSQLiteService['getLibraryStats']
  getDashboardLifecycle: BetterSQLiteService['getDashboardLifecycle']
  getStorageAnalytics: BetterSQLiteService['getStorageAnalytics']
  getDuplicateMedia: BetterSQLiteService['getDuplicateMedia']
  getLibraryHealthScores: BetterSQLiteService['getLibraryHealthScores']
  getRecentlyAdded: BetterSQLiteService['getRecentlyAdded']
  getRecentlyUpgraded: BetterSQLiteService['getRecentlyUpgraded']
  getRecentlyUpgradedMusic: BetterSQLiteService['getRecentlyUpgradedMusic']
  getAggregatedSourceStats: BetterSQLiteService['getAggregatedSourceStats']

  // --- TV Shows ---
  readonly tvShows: BetterSQLiteService['tvShows']
  getTVShows: BetterSQLiteService['getTVShows']
  countTVShows: BetterSQLiteService['countTVShows']
  countTVEpisodes(filters?: TVShowFilters): number
  getEpisodes(seriesTitle: string, sourceId: string, seriesIdentityKey: string, libraryId: string): MediaItem[]
  getLetterOffset(schema: string, letter: string, filters?: Record<string, unknown>): number
  getEpisodeCountBySeriesTmdbId(tmdbId: string, seasonNumber?: number): number

  // --- Series Completeness ---
  upsertSeriesCompleteness: BetterSQLiteService['upsertSeriesCompleteness']
  getSeriesCompleteness(sourceId?: string): SeriesCompleteness[]
  getAllSeriesCompleteness(sourceId?: string, libraryId?: string): SeriesCompleteness[]
  getIncompleteSeries(sourceId?: string): SeriesCompleteness[]
  deleteSeriesCompleteness(id: number): boolean | Promise<boolean>
  getSeriesCompletenessStats: BetterSQLiteService['getSeriesCompletenessStats']
  invalidateStaleSeriesCompleteness(sourceId?: string): number

  // --- Movie Collections ---
  upsertMovieCollection: BetterSQLiteService['upsertMovieCollection']
  getMovieCollections(sourceId?: string): MovieCollection[]
  getMovieCollectionByTmdbId(tmdbCollectionId: string): MovieCollection | null
  getIncompleteMovieCollections(sourceId?: string): MovieCollection[]
  deleteMovieCollection(id: number): boolean | Promise<boolean>
  clearMovieCollections(sourceId?: string): void | Promise<void>
  deleteSingleMovieCollections(): number | Promise<number>
  getMovieCollectionStats: BetterSQLiteService['getMovieCollectionStats']
  updateCollectionsAfterDeletion(deletedTmdbIds: string[], sourceId: string): void | Promise<void>

  // --- Music Artists ---
  upsertMusicArtist(artist: Partial<MusicArtist> & { name: string; source_id: string; provider_id: string }): number | Promise<number>
  getMusicArtists(filters?: MusicFilters): MusicArtist[]
  countMusicArtists(filters?: MusicFilters): number
  getMusicArtistById(id: number): MusicArtist | null
  getMusicArtistByName(name: string, sourceId: string): MusicArtist | null
  getMusicAlbumsByArtistName(artistName: string, limit?: number): MusicAlbum[]
  updateMusicArtistCounts(artistId: number, albumCount: number, trackCount: number): void | Promise<void>
  updateMusicArtistMbid(artistId: number, musicbrainzId: string): void | Promise<void>
  updateMusicArtistArtwork(sourceId: string, providerId: string, artwork: { thumbUrl?: string; artUrl?: string }): void | Promise<void>

  // --- Music Albums ---
  upsertMusicAlbum(album: Partial<MusicAlbum> & { title: string; source_id: string; provider_id: string }): number | Promise<number>
  getMusicAlbums: BetterSQLiteService['getMusicAlbums']
  countMusicAlbums: BetterSQLiteService['countMusicAlbums']
  getMusicAlbumById(id: number): MusicAlbum | null
  getMusicAlbumByName(title: string, artistId: number): MusicAlbum | null
  updateMusicAlbumMbid(albumId: number, musicbrainzId: string): void | Promise<void>
  updateMusicAlbumArtwork(albumId: number, artworkUrl: string): void | Promise<void>

  // --- Music Tracks ---
  upsertMusicTrack(track: Partial<MusicTrack> & { title: string; source_id: string; provider_id: string }): number | Promise<number>
  getMusicTracks: BetterSQLiteService['getMusicTracks']
  countMusicTracks(filters?: MusicFilters): number
  getMusicTrackById(id: number): MusicTrack | null
  getMusicTrackByPath(filePath: string): MusicTrack | null
  getMusicTrackByMusicbrainzId(id: string): MusicTrack | null
  getMusicTracksByMusicbrainzIds(ids: string[]): Map<string, MusicTrack>
  deleteMusicTrack(id: number): void | Promise<void>
  updateMusicTrackMood(trackId: number, mood: string): void | Promise<void>
  updateMusicTrackTag(trackId: number, field: 'mood' | 'genre', value: string): void | Promise<void>

  // --- Music Quality ---
  upsertMusicQualityScore: BetterSQLiteService['upsertMusicQualityScore']
  getMusicQualityScore: BetterSQLiteService['getMusicQualityScore']
  getAlbumsNeedingUpgrade: BetterSQLiteService['getAlbumsNeedingUpgrade']
  getMusicStats: BetterSQLiteService['getMusicStats']

  // --- Music Completeness ---
  upsertArtistCompleteness(data: Partial<ArtistCompleteness> & { artist_name: string }): void | Promise<void>
  getArtistCompleteness(artistName: string): ArtistCompleteness | null
  getAllArtistCompleteness: BetterSQLiteService['getAllArtistCompleteness']
  upsertAlbumCompleteness(data: Partial<AlbumCompleteness> & { album_id: number }): void | Promise<void>
  getAlbumCompleteness(albumId: number): AlbumCompleteness | null
  getAllAlbumCompleteness(): AlbumCompleteness[]
  getAlbumCompletenessByArtist(artistName: string): AlbumCompleteness[]
  getIncompleteAlbums(): AlbumCompleteness[]

  // --- Wishlist ---
  addWishlistItem: BetterSQLiteService['addWishlistItem']
  addWishlistItemsBulk: BetterSQLiteService['addWishlistItemsBulk']
  updateWishlistItem: BetterSQLiteService['updateWishlistItem']
  removeWishlistItem(id: number): void | Promise<void>
  getWishlistItems: BetterSQLiteService['getWishlistItems']
  getWishlistItemById(id: number): WishlistItem | null
  getWishlistCount(): number
  getWishlistCountsByReason(): Record<string, number>
  getActiveWishlistItems: BetterSQLiteService['getActiveWishlistItems']
  wishlistItemExists: BetterSQLiteService['wishlistItemExists']

  // --- Notifications ---
  createNotification: BetterSQLiteService['createNotification']
  createNotifications: BetterSQLiteService['createNotifications']
  getNotifications: BetterSQLiteService['getNotifications']
  getUnreadNotifications(): Notification[]
  getNotificationCount(): NotificationCountResult
  markNotificationsRead(ids: number[]): void | Promise<void>
  markAllNotificationsRead(): void | Promise<void>
  deleteNotifications(ids: number[]): void | Promise<void>
  clearAllNotifications(): void | Promise<void>

  // --- Exclusions ---
  addExclusion(exclusionType: string, referenceId?: number, referenceKey?: string, parentKey?: string, title?: string): number
  removeExclusion(id: number): void
  getExclusions(exclusionType?: string, parentKey?: string): Array<Record<string, unknown>>
  isExcluded(exclusionType: string, referenceId?: number, referenceKey?: string, parentKey?: string): boolean

  // --- Task History & Monitoring ---
  saveTaskHistory: BetterSQLiteService['saveTaskHistory']
  getTaskHistory: BetterSQLiteService['getTaskHistory']
  saveActivityLogEntry: BetterSQLiteService['saveActivityLogEntry']
  getActivityLog: BetterSQLiteService['getActivityLog']
  clearTaskHistory(): void
  clearActivityLog(entryType?: string): void
  savePendingTasks: BetterSQLiteService['savePendingTasks']
  getPendingTasks: BetterSQLiteService['getPendingTasks']
  clearPreflightRequestArtifacts(requestId: string): void
  compareAndSetOptimizationReview(update: QueueReviewUpdate): void
  prepareOptimizationReviewDiscard(key: string, expected: string): string
  clearPendingTasks(): void

  // --- Person Completeness ---
  upsertPersonCompleteness(data: Record<string, unknown>): number | Promise<number>
  getPersonCompleteness(personType?: string, sourceId?: string): Array<Record<string, unknown>>
  deletePersonCompleteness(id: number): void | Promise<void>

  // --- Metadata Matching ---
  updateSeriesMatch(seriesIdentityKey: string, sourceId: string, libraryId: string | null | undefined, tmdbId: string, posterUrl?: string, newSeriesTitle?: string, originalLanguage?: string): number | Promise<number>
  updateMovieMatch(mediaItemId: number, tmdbId: string, posterUrl?: string, title?: string, year?: number, originalLanguage?: string): void | Promise<void>
  updateArtistMatch(artistId: number, musicbrainzId: string): void | Promise<void>
  updateAlbumMatch(albumId: number, musicbrainzReleaseGroupId: string): void | Promise<void>

  // --- Data Export/Import ---
  exportData(): Record<string, unknown[]>
  exportWorkingCSV(options: { includeUpgrades: boolean; includeMissingMovies: boolean; includeMissingEpisodes: boolean; includeMissingAlbums: boolean; includeMusicUpgrades?: boolean }): string
  importData(data: Record<string, unknown[]>): { imported: number; errors: string[] }

  // --- Database Management ---
  resetDatabase(): void | Promise<void>
  resetLibraryData(): void | Promise<void>
  globalSearch: BetterSQLiteService['globalSearch']

  // --- Aliases ---
  getMediaItemById(id: number): MediaItem | null
  toggleMediaSource(sourceId: string, enabled: boolean): void | Promise<void>
  syncArtistCompletenessAfterScan(sourceId: string): number
  syncAlbumCompletenessAfterScan(sourceId: string): number
  getEpisodeCountForSeason(seriesTitle: string, seasonNumber: number): number
  getEpisodeCountForSeasonEpisode(seriesTitle: string, seasonNumber: number, episodeNumber: number): number
  getSeriesCompletenessByTmdbId?(tmdbId: string): { owned_episodes: number } | null
  getMusicAlbumsByMusicbrainzIds(ids: string[]): Map<string, MusicAlbum>
  getQualityScoresByMediaItemIds(ids: number[]): Map<number, QualityScore>

  // --- Backend-owned operations ---
  getOptimizationMetrics: BetterSQLiteService['getOptimizationMetrics']
  setSeriesCompletenessInvalidationHandler: BetterSQLiteService['setSeriesCompletenessInvalidationHandler']
  consumeInvalidatedSeriesCompletenessScopes: BetterSQLiteService['consumeInvalidatedSeriesCompletenessScopes']
  upsertQualityRatings: BetterSQLiteService['upsertQualityRatings']
  updateQualitySavings: BetterSQLiteService['updateQualitySavings']
  getQualityScoresForSource: BetterSQLiteService['getQualityScoresForSource']
  getQualityDistribution: BetterSQLiteService['getQualityDistribution']
  getSeriesCompletenessByIdentity: BetterSQLiteService['getSeriesCompletenessByIdentity']

  updatePathAndStats: BetterSQLiteService['updatePathAndStats']
  updateDeepAnalysisByPath: BetterSQLiteService['updateDeepAnalysisByPath']
  getRawSettings: BetterSQLiteService['getRawSettings']
  getPendingDuplicates: BetterSQLiteService['getPendingDuplicates']
  upsertDuplicate: BetterSQLiteService['upsertDuplicate']
  resolveDuplicate: BetterSQLiteService['resolveDuplicate']
  getDuplicateById: BetterSQLiteService['getDuplicateById']
  cleanupOrphanedMusicData: BetterSQLiteService['cleanupOrphanedMusicData']
  upsertQualityScores: BetterSQLiteService['upsertQualityScores']
  getRawMediaSources: BetterSQLiteService['getRawMediaSources']
  getMusicTracksByAlbumIds: BetterSQLiteService['getMusicTracksByAlbumIds']
  setSeriesOriginalLanguage: BetterSQLiteService['setSeriesOriginalLanguage']
  updateMovieWithTMDBId: BetterSQLiteService['updateMovieWithTMDBId']
  removeStaleMediaItems: BetterSQLiteService['removeStaleMediaItems']
  pruneNotifications: BetterSQLiteService['pruneNotifications']
}
