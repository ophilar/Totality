import { IPC_CHANNELS } from './ipcChannels'
import { CREDENTIAL_SETTING_KEYS, SETTING_KEYS } from './settingKeys'
/**
 * IPC Channel Map
 *
 * Maps ElectronAPI method names to their IPC channel strings.
 * Used by the WebSocket transport proxy to resolve method calls to channels.
 * Channel strings are defined in the shared IPC channel registry.
 */

/** Request-response channels (ipcRenderer.invoke) */
export const RPC_CHANNEL_MAP: Record<string, string> = {
  // App lifecycle
  appReady: IPC_CHANNELS.appReady, // Note: this is ipcRenderer.send, not invoke
  getAppVersion: IPC_CHANNELS.appGetVersion,
  openExternal: IPC_CHANNELS.appOpenExternal,

  // Media Sources
  sourcesAdd: IPC_CHANNELS.sourcesAdd,
  sourcesUpdate: IPC_CHANNELS.sourcesUpdate,
  sourcesRemove: IPC_CHANNELS.sourcesRemove,
  sourcesList: IPC_CHANNELS.sourcesList,
  sourcesGet: IPC_CHANNELS.sourcesGet,
  sourcesGetEnabled: IPC_CHANNELS.sourcesList,
  sourcesToggle: IPC_CHANNELS.sourcesToggle,
  sourcesTestConnection: IPC_CHANNELS.sourcesTestConnection,
  sourcesGetLibraries: IPC_CHANNELS.sourcesGetLibraries,
  sourcesToggleLibrary: IPC_CHANNELS.sourcesToggleLibrary,
  sourcesSetLibraryUpgradeTier: IPC_CHANNELS.sourcesSetLibraryUpgradeTier,
  sourcesSetLibrariesEnabled: IPC_CHANNELS.sourcesSetLibrariesEnabled,
  sourcesGetEnabledLibraryIds: IPC_CHANNELS.sourcesGetEnabledLibraryIds,
  sourcesScanLibrary: IPC_CHANNELS.sourcesScanLibrary,
  sourcesScanAll: IPC_CHANNELS.sourcesScanAll,
  sourcesStopScan: IPC_CHANNELS.sourcesStopScan,
  sourcesScanItem: IPC_CHANNELS.sourcesScanItem,
  sourcesGetStats: IPC_CHANNELS.sourcesGetStats,
  sourcesGetSupportedProviders: IPC_CHANNELS.sourcesGetSupportedProviders,

  // Plex Auth
  plexStartAuth: IPC_CHANNELS.plexStartAuth,
  plexCheckAuth: IPC_CHANNELS.plexCheckAuth,
  plexAuthenticateAndDiscover: IPC_CHANNELS.plexAuthenticateAndDiscover,
  plexSelectServerForSource: IPC_CHANNELS.plexSelectServer,
  plexGetServersForSource: IPC_CHANNELS.plexGetServers,

  // Kodi
  kodiDetectLocal: IPC_CHANNELS.kodiDetectLocal,
  kodiIsRunning: IPC_CHANNELS.kodiIsRunning,
  kodiImportCollections: IPC_CHANNELS.kodiImportCollections,
  kodiGetCollections: IPC_CHANNELS.kodiGetCollections,
  kodiTestMySQLConnection: IPC_CHANNELS.kodiTestMySQLConnection,
  kodiDetectMySQLDatabases: IPC_CHANNELS.kodiDetectMySQLDatabases,
  kodiAuthenticateMySQL: IPC_CHANNELS.kodiAuthenticateMySQL,

  // MediaMonkey
  mediamonkeyDetectLocal: IPC_CHANNELS.mediamonkeyDetectLocal,
  mediamonkeySelectDatabase: IPC_CHANNELS.mediamonkeySelectDatabase,
  mediamonkeyIsRunning: IPC_CHANNELS.mediamonkeyIsRunning,

  // Mood sync
  moodCheckMediaMonkeyWrite: IPC_CHANNELS.moodCheckMediaMonkeyWrite,
  moodGetSources: IPC_CHANNELS.moodGetSources,
  moodGetComparison: IPC_CHANNELS.moodGetComparison,
  moodSyncToTarget: IPC_CHANNELS.moodSyncToTarget,

  // FFprobe
  ffprobeIsAvailable: IPC_CHANNELS.ffprobeIsAvailable,
  ffprobeGetVersion: IPC_CHANNELS.ffprobeGetVersion,
  ffprobeAnalyzeFile: IPC_CHANNELS.ffprobeAnalyzeFile,
  ffprobeSetEnabled: IPC_CHANNELS.ffprobeSetEnabled,
  ffprobeIsEnabled: IPC_CHANNELS.ffprobeIsEnabled,
  ffprobeIsAvailableForSource: IPC_CHANNELS.ffprobeIsAvailableForSource,
  ffprobeCanInstall: IPC_CHANNELS.ffprobeCanInstall,
  ffprobeInstall: IPC_CHANNELS.ffprobeInstall,
  ffprobeUninstall: IPC_CHANNELS.ffprobeUninstall,
  ffprobeIsBundled: IPC_CHANNELS.ffprobeIsBundled,
  ffmpegIsAvailable: IPC_CHANNELS.ffmpegIsAvailable,
  ffprobeCheckForUpdate: IPC_CHANNELS.ffprobeCheckForUpdate,

  // Local Folder
  localSelectFolder: IPC_CHANNELS.localSelectFolder,
  localSelectVideoFile: IPC_CHANNELS.localSelectVideoFile,
  localAddSingleFileSource: IPC_CHANNELS.localAddSingleFileSource,
  localDetectSubfolders: IPC_CHANNELS.localDetectSubfolders,
  localAddSource: IPC_CHANNELS.localAddSource,
  localAddSourceWithLibraries: IPC_CHANNELS.localAddSourceWithLibraries,

  // Shared Jellyfin/Emby server operations
  mediaServerDiscover: IPC_CHANNELS.mediaServerDiscover,
  mediaServerTestUrl: IPC_CHANNELS.mediaServerTestUrl,
  mediaServerAuthenticateApiKey: IPC_CHANNELS.mediaServerAuthenticateApiKey,

  // Jellyfin Quick Connect and credentials
  jellyfinIsQuickConnectEnabled: IPC_CHANNELS.jellyfinIsQuickConnectEnabled,
  jellyfinInitiateQuickConnect: IPC_CHANNELS.jellyfinInitiateQuickConnect,
  jellyfinCheckQuickConnectStatus: IPC_CHANNELS.jellyfinCheckQuickConnectStatus,
  jellyfinCompleteQuickConnect: IPC_CHANNELS.jellyfinCompleteQuickConnect,
  jellyfinAuthenticateCredentials: IPC_CHANNELS.jellyfinAuthenticateCredentials,

  // Emby

  // Quality
  qualityAnalyzeAll: IPC_CHANNELS.qualityAnalyzeAll,
  qualityGetDistribution: IPC_CHANNELS.qualityGetDistribution,
  qualityGetRecommendedFormat: IPC_CHANNELS.qualityGetRecommendedFormat,

  // Timelines
  timelinesGetPlexPlaylists: IPC_CHANNELS.timelinesGetPlexPlaylists,
  timelinesGetPlaylists: IPC_CHANNELS.timelinesGetPlaylists,
  timelinesGetRecipe: IPC_CHANNELS.timelinesGetRecipe,
  timelinesListParserPlugins: IPC_CHANNELS.timelinesListParserPlugins,
  timelinesListRecipes: IPC_CHANNELS.timelinesListRecipes,
  timelinesRemoveParserPlugin: IPC_CHANNELS.timelinesRemoveParserPlugin,
  timelinesResolveTimeline: IPC_CHANNELS.timelinesResolveTimeline,
  timelinesSaveParserPlugin: IPC_CHANNELS.timelinesSaveParserPlugin,
  timelinesSyncPlexPlaylist: IPC_CHANNELS.timelinesSyncPlexPlaylist,
  timelinesPublishPlaylist: IPC_CHANNELS.timelinesPublishPlaylist,

  // Database - Media Items
  getMediaItems: IPC_CHANNELS.dbGetMediaItems,
  getMediaItemsSlim: IPC_CHANNELS.dbGetMediaItems,
  countMediaItems: IPC_CHANNELS.dbCountMediaItems,
  getOptimizationMetrics: IPC_CHANNELS.dbGetOptimizationMetrics,
  musicGetTrackById: IPC_CHANNELS.musicGetTrackById,
  duplicatesGetPending: IPC_CHANNELS.duplicatesGetPending,
  duplicatesScan: IPC_CHANNELS.duplicatesScan,
  duplicatesGetRecommendation: IPC_CHANNELS.duplicatesGetRecommendation,
  duplicatesResolve: IPC_CHANNELS.duplicatesResolve,
  listPlaybackTargetProfiles: IPC_CHANNELS.dbPlaybackTargetProfilesList,
  createPlaybackTargetProfile: IPC_CHANNELS.dbPlaybackTargetProfilesCreate,
  updatePlaybackTargetProfile: IPC_CHANNELS.dbPlaybackTargetProfilesUpdate,
  duplicatePlaybackTargetProfile: IPC_CHANNELS.dbPlaybackTargetProfilesDuplicate,
  deletePlaybackTargetProfile: IPC_CHANNELS.dbPlaybackTargetProfilesDelete,
  evaluatePlaybackCompatibility: IPC_CHANNELS.dbPlaybackCompatibilityEvaluate,
  optimizationGetPending: IPC_CHANNELS.optimizationGetPending,
  optimizationGetDecision: IPC_CHANNELS.optimizationGetDecision,
  cleanupOptimizationArtifacts: IPC_CHANNELS.transcodingCleanupArtifacts,
  seriesGetEpisodesByIdentity: IPC_CHANNELS.seriesGetEpisodes,
  seriesGetAudioLanguagesByIdentity: IPC_CHANNELS.seriesGetAudioLanguagesByIdentity,
  seriesAnalyzeByIdentity: IPC_CHANNELS.seriesAnalyze,
  preflightShow: IPC_CHANNELS.transcodingPreflightShow,
  discoverShowOptimization: IPC_CHANNELS.transcodingDiscoverShow,
  startPreflightShow: IPC_CHANNELS.transcodingStartPreflightShow,
  getShowPreflight: IPC_CHANNELS.transcodingGetShowPreflight,
  findShowPreflight: IPC_CHANNELS.transcodingFindShowPreflight,
  setShowSampleApproval: IPC_CHANNELS.transcodingSetShowSampleApproval,
  queueShow: IPC_CHANNELS.transcodingQueueShow,
  selectRecommendation: IPC_CHANNELS.transcodingSelectRecommendation,
  approveShow: IPC_CHANNELS.transcodingApproveShow,
  discardShow: IPC_CHANNELS.transcodingDiscardShow,
  openShowSample: IPC_CHANNELS.transcodingOpenShowSample,
  openOptimStreamPreview: IPC_CHANNELS.transcodingOpenOptimStreamPreview,
  listShowQuarantine: IPC_CHANNELS.transcodingListShowQuarantine,
  purgeShowQuarantine: IPC_CHANNELS.transcodingPurgeShowQuarantine,
  optimStreamRuntimeStatus: IPC_CHANNELS.optimStreamRuntimeStatus,
  configureOptimStreamRuntime: IPC_CHANNELS.configureOptimStreamRuntime,
  optimStreamManagedRuntimeInstall: IPC_CHANNELS.optimStreamManagedRuntimeInstall,
  transcodingGetCapabilities: IPC_CHANNELS.transcodingGetCapabilities,
  transcodingPreflightRemux: IPC_CHANNELS.transcodingPreflightRemux,
  transcodingCancel: IPC_CHANNELS.transcodingCancel,
  getMediaItem: IPC_CHANNELS.dbGetMediaItemById,
  getCapabilities: IPC_CHANNELS.transcodingGetCapabilities,
  refreshCapabilities: IPC_CHANNELS.transcodingGetCapabilities,
  checkAvailability: IPC_CHANNELS.transcodingCheckAvailability,
  setSelectedGpu: IPC_CHANNELS.transcodingSetSelectedGpu,
  getParameters: IPC_CHANNELS.transcodingGetParameters,
  cancel: IPC_CHANNELS.transcodingCancel,
  logRendererEvent: IPC_CHANNELS.logsRendererEvent,
  getTVShows: IPC_CHANNELS.dbGetTVShows,
  countTV: IPC_CHANNELS.dbCountTV,
  getLetterOffset: IPC_CHANNELS.dbGetLetterOffset,
  getMediaItemById: IPC_CHANNELS.dbGetMediaItemById,
  upsertMediaItem: IPC_CHANNELS.dbUpsertMediaItem,
  deleteMediaItem: IPC_CHANNELS.dbDeleteMediaItem,
  getMediaItemVersions: IPC_CHANNELS.dbGetMediaItemVersions,

  // Database - Quality Scores
  getQualityScores: IPC_CHANNELS.dbGetQualityScores,
  getQualityScoreByMediaId: IPC_CHANNELS.dbGetQualityScoreByMediaId,
  upsertQualityScore: IPC_CHANNELS.dbUpsertQualityScore,

  // Database - Settings
  getSetting: IPC_CHANNELS.dbGetSetting,
  setSetting: IPC_CHANNELS.dbSetSetting,
  getAllSettings: IPC_CHANNELS.dbGetAllSettings,

  // NFS Mappings
  getNfsMappings: IPC_CHANNELS.settingsGetNfsMappings,
  setNfsMappings: IPC_CHANNELS.settingsSetNfsMappings,
  testNfsMapping: IPC_CHANNELS.settingsTestNfsMapping,

  // Database - Data Management
  dbGetPath: IPC_CHANNELS.dbGetPath,
  dbOpenFolder: IPC_CHANNELS.dbOpenFolder,
  dbExport: IPC_CHANNELS.dbExport,
  dbExportCSV: IPC_CHANNELS.dbExportCSV,
  dbImport: IPC_CHANNELS.dbImport,
  dbReset: IPC_CHANNELS.dbReset,
  dbResetLibraryData: IPC_CHANNELS.dbResetLibraryData,

  // Series Completeness
  seriesAnalyzeAll: IPC_CHANNELS.seriesAnalyzeAll,
  seriesAnalyze: IPC_CHANNELS.seriesAnalyze,
  seriesListCompleteness: IPC_CHANNELS.seriesListCompleteness,
  seriesGetStats: IPC_CHANNELS.seriesGetStats,
  seriesGetEpisodes: IPC_CHANNELS.seriesGetEpisodes,
  seriesDelete: IPC_CHANNELS.seriesDelete,
  tmdbTestApiKey: IPC_CHANNELS.tmdbTestApiKey,
  tmdbGetMovieDetails: IPC_CHANNELS.tmdbGetMovieDetails,
  tmdbGetTVShowDetails: IPC_CHANNELS.tmdbGetTVShowDetails,
  seriesGetSeasonDetails: IPC_CHANNELS.seriesGetSeasonDetails,
  seriesGetSeasonPoster: IPC_CHANNELS.seriesGetSeasonPoster,
  seriesGetEpisodeStill: IPC_CHANNELS.seriesGetEpisodeStill,
  seriesCancelAnalysis: IPC_CHANNELS.seriesCancelAnalysis,
  seriesSearchTMDB: IPC_CHANNELS.seriesSearchTMDB,
  seriesFixMatch: IPC_CHANNELS.seriesFixMatch,

  // Movie Match
  movieSearchTMDB: IPC_CHANNELS.movieSearchTMDB,
  movieFixMatch: IPC_CHANNELS.movieFixMatch,

  // Collections
  collectionsAnalyzeAll: IPC_CHANNELS.collectionsAnalyzeAll,
  collectionsListCompleteness: IPC_CHANNELS.collectionsListCompleteness,
  collectionsGetStats: IPC_CHANNELS.collectionsGetStats,
  collectionsDelete: IPC_CHANNELS.collectionsDelete,
  collectionsCancelAnalysis: IPC_CHANNELS.collectionsCancelAnalysis,

  // Music
  musicScanLibrary: IPC_CHANNELS.musicScanLibrary,
  musicGetArtists: IPC_CHANNELS.musicGetArtists,
  musicGetArtistById: IPC_CHANNELS.musicGetArtistById,
  musicGetAlbums: IPC_CHANNELS.musicGetAlbums,
  musicGetAlbumsByArtist: IPC_CHANNELS.musicGetAlbums,
  musicGetAlbumById: IPC_CHANNELS.musicGetAlbumById,
  musicGetTracks: IPC_CHANNELS.musicGetTracks,
  musicGetTracksByAlbum: IPC_CHANNELS.musicGetTracks,
  musicGetStats: IPC_CHANNELS.musicGetStats,
  musicCountArtists: IPC_CHANNELS.musicCountArtists,
  musicCountAlbums: IPC_CHANNELS.musicCountAlbums,
  musicCountTracks: IPC_CHANNELS.musicCountTracks,
  musicGetAlbumQuality: IPC_CHANNELS.musicGetAlbumQuality,
  musicGetAlbumsNeedingUpgrade: IPC_CHANNELS.musicGetAlbumsNeedingUpgrade,
  musicAnalyzeAllQuality: IPC_CHANNELS.musicAnalyzeAllQuality,
  musicAnalyzeAll: IPC_CHANNELS.musicAnalyzeAll,
  musicCancelAnalysis: IPC_CHANNELS.musicCancelAnalysis,
  musicSearchMusicBrainzArtist: IPC_CHANNELS.musicSearchMusicBrainzArtist,
  musicAnalyzeArtistCompleteness: IPC_CHANNELS.musicAnalyzeArtistCompleteness,
  musicGetArtistCompleteness: IPC_CHANNELS.musicGetArtistCompleteness,
  musicGetAllArtistCompleteness: IPC_CHANNELS.musicGetAllArtistCompleteness,
  musicAnalyzeAlbumTrackCompleteness: IPC_CHANNELS.musicAnalyzeAlbumTrackCompleteness,
  musicGetAlbumCompleteness: IPC_CHANNELS.musicGetAlbumCompleteness,
  musicListAlbumCompleteness: IPC_CHANNELS.musicListAlbumCompleteness,
  musicFixArtistMatch: IPC_CHANNELS.musicFixArtistMatch,
  musicSearchMusicBrainzRelease: IPC_CHANNELS.musicSearchMusicBrainzRelease,
  musicFixAlbumMatch: IPC_CHANNELS.musicFixAlbumMatch,
  musicCancelScan: IPC_CHANNELS.musicCancelScan,

  // Statistics
  getLibraryStats: IPC_CHANNELS.dbGetLibraryStats,
  getDashboardLifecycle: IPC_CHANNELS.dbGetDashboardLifecycle,
  getStorageAnalytics: IPC_CHANNELS.dbGetStorageAnalytics,
  getDuplicateMedia: IPC_CHANNELS.dbGetDuplicateMedia,
  getLibraryHealthScores: IPC_CHANNELS.dbGetLibraryHealthScores,
  getRecentlyUpgraded: IPC_CHANNELS.dbGetRecentlyUpgraded,
  getRecentlyAdded: IPC_CHANNELS.dbGetRecentlyAdded,

  // Person completeness
  personGetCompleteness: IPC_CHANNELS.personGetCompleteness,
  personSearchTMDB: IPC_CHANNELS.personSearchTMDB,
  personAnalyze: IPC_CHANNELS.personAnalyze,
  personDelete: IPC_CHANNELS.personDelete,

  // Watchlist sync
  syncPlexWatchlist: IPC_CHANNELS.syncPlexWatchlist,
  syncTrakt: IPC_CHANNELS.syncTrakt,
  fetchPlexWatchlist: IPC_CHANNELS.syncFetchPlex,
  fetchTraktWatchlist: IPC_CHANNELS.syncFetchTrakt,

  // Release alerts
  releaseAlertsCheck: IPC_CHANNELS.releaseAlertsCheck,

  // Search
  mediaSearch: IPC_CHANNELS.mediaSearch,
  mediaCheckOwnership: IPC_CHANNELS.mediaCheckOwnership,

  // Exclusions
  addExclusion: IPC_CHANNELS.dbAddExclusion,
  removeExclusion: IPC_CHANNELS.dbRemoveExclusion,
  getExclusions: IPC_CHANNELS.dbGetExclusions,

  // Wishlist
  wishlistAdd: IPC_CHANNELS.wishlistAdd,
  wishlistUpdate: IPC_CHANNELS.wishlistUpdate,
  wishlistRemove: IPC_CHANNELS.wishlistRemove,
  wishlistGetAll: IPC_CHANNELS.wishlistGetAll,
  wishlistGetById: IPC_CHANNELS.wishlistGetById,
  wishlistGetCount: IPC_CHANNELS.wishlistGetCount,
  wishlistCheckExists: IPC_CHANNELS.wishlistCheckExists,
  wishlistAddBulk: IPC_CHANNELS.wishlistAddBulk,
  wishlistGetCountsByReason: IPC_CHANNELS.wishlistGetCountsByReason,
  wishlistGetStoreLinks: IPC_CHANNELS.wishlistGetStoreLinks,
  wishlistOpenStoreLink: IPC_CHANNELS.wishlistOpenStoreLink,
  wishlistSetRegion: IPC_CHANNELS.wishlistSetRegion,
  wishlistGetRegion: IPC_CHANNELS.wishlistGetRegion,
  wishlistExportCsv: IPC_CHANNELS.wishlistExportCsv,

  // Monitoring
  monitoringGetConfig: IPC_CHANNELS.monitoringGetConfig,
  monitoringSetConfig: IPC_CHANNELS.monitoringSetConfig,
  monitoringSetActive: IPC_CHANNELS.monitoringSetActive,
  monitoringIsActive: IPC_CHANNELS.monitoringIsActive,
  monitoringForceCheck: IPC_CHANNELS.monitoringForceCheck,
  getMonitoringStatus: IPC_CHANNELS.monitoringGetStatus,

  // Notifications
  notificationsGetAll: IPC_CHANNELS.notificationsGetAll,
  notificationsGetCount: IPC_CHANNELS.notificationsGetCount,
  notificationsMarkRead: IPC_CHANNELS.notificationsMarkRead,
  notificationsMarkAllRead: IPC_CHANNELS.notificationsMarkAllRead,
  notificationsDelete: IPC_CHANNELS.notificationsDelete,
  notificationsClear: IPC_CHANNELS.notificationsClear,

  // Background activity
  dbCancelOperation: IPC_CHANNELS.dbCancelOperation,
  operationsDismiss: IPC_CHANNELS.operationsDismiss,
  operationsGetActivity: IPC_CHANNELS.operationsGetActivity,
  operationsGetResult: IPC_CHANNELS.operationsGetResult,
  operationsSetPaused: IPC_CHANNELS.operationsSetPaused,

  // Task Queue
  taskQueueGetState: IPC_CHANNELS.taskQueueGetState,
  taskQueueAddTask: IPC_CHANNELS.taskQueueAddTask,
  taskQueueRemoveTask: IPC_CHANNELS.taskQueueRemoveTask,
  taskQueueReorderQueue: IPC_CHANNELS.taskQueueReorderQueue,
  taskQueueClearQueue: IPC_CHANNELS.taskQueueClearQueue,
  taskQueueSetPaused: IPC_CHANNELS.taskQueueSetPaused,
  taskQueueCancelCurrent: IPC_CHANNELS.taskQueueCancelCurrent,
  taskQueueGetTaskHistory: IPC_CHANNELS.taskQueueGetHistory,
  taskQueueGetMonitoringHistory: IPC_CHANNELS.taskQueueGetHistory,
  taskQueueClearTaskHistory: IPC_CHANNELS.taskQueueClearHistory,
  taskQueueClearMonitoringHistory: IPC_CHANNELS.taskQueueClearHistory,

  // Auto Update
  autoUpdateGetState: IPC_CHANNELS.autoUpdateGetState,
  autoUpdateCheckForUpdates: IPC_CHANNELS.autoUpdateCheckForUpdates,
  autoUpdateDownloadUpdate: IPC_CHANNELS.autoUpdateDownloadUpdate,
  autoUpdateInstallUpdate: IPC_CHANNELS.autoUpdateInstallUpdate,


  // Barcode
  barcodeLookup: IPC_CHANNELS.barcodeLookup,

  // Logging
  getLogs: IPC_CHANNELS.logsGetAll,
  clearLogs: IPC_CHANNELS.logsClear,
  exportLogs: IPC_CHANNELS.logsExport,
  setVerboseLogging: IPC_CHANNELS.logsSetVerbose,
  isVerboseLogging: IPC_CHANNELS.logsIsVerbose,
  clientLog: IPC_CHANNELS.logsClientLog,
  getFileLoggingSettings: IPC_CHANNELS.logsGetFileLoggingSettings,
  setFileLoggingSettings: IPC_CHANNELS.logsSetFileLoggingSettings,
  openLogFolder: IPC_CHANNELS.logsOpenLogFolder,

  // Web Access
  webAccessGetStatus: IPC_CHANNELS.webAccessGetStatus,
  webAccessSetRunning: IPC_CHANNELS.webAccessSetRunning,
}

/** Event channels (ipcRenderer.on) — maps listener method name to channel */
export const EVENT_CHANNEL_MAP: Record<string, string> = {
  onSourcesScanProgress: IPC_CHANNELS.sourcesScanProgress,
  onLibraryUpdated: IPC_CHANNELS.libraryUpdated,
  onAutoRefreshStarted: IPC_CHANNELS.scanAutoRefreshStarted,
  onAutoRefreshComplete: IPC_CHANNELS.scanAutoRefreshComplete,
  onMoodSyncProgress: IPC_CHANNELS.moodSyncProgress,
  onKodiCollectionProgress: IPC_CHANNELS.kodiCollectionProgress,
  onFFprobeInstallProgress: IPC_CHANNELS.ffprobeInstallProgress,
  onQualityAnalysisProgress: IPC_CHANNELS.qualityAnalysisProgress,
  onSettingsChanged: IPC_CHANNELS.settingsChanged,
  onSeriesProgress: IPC_CHANNELS.seriesProgress,
  onCollectionsProgress: IPC_CHANNELS.collectionsProgress,
  onMusicScanProgress: IPC_CHANNELS.musicScanProgress,
  onMusicQualityProgress: IPC_CHANNELS.musicQualityProgress,
  onMusicAnalysisProgress: IPC_CHANNELS.musicAnalysisProgress,
  onMonitoringStatusChanged: IPC_CHANNELS.monitoringStatusChanged,
  onMonitoringSourceChecked: IPC_CHANNELS.monitoringSourceChecked,
  onMonitoringStatus: IPC_CHANNELS.monitoringStatus,
  onMonitoringEvent: IPC_CHANNELS.monitoringEvent,
  onNotification: IPC_CHANNELS.notification,
  onNotificationsNew: IPC_CHANNELS.notificationsNew,
  onOperationsUpdated: IPC_CHANNELS.operationsUpdated,
  onTaskQueueUpdated: IPC_CHANNELS.taskQueueUpdated,
  onTaskQueueTaskComplete: IPC_CHANNELS.taskQueueTaskComplete,
  onScanCompleted: IPC_CHANNELS.scanCompleted,
  onTaskQueueHistoryUpdated: IPC_CHANNELS.taskQueueHistoryUpdated,
  onWishlistAutoCompleted: IPC_CHANNELS.wishlistAutoCompleted,
  onWishlistChanged: IPC_CHANNELS.wishlistChanged,
  onMessage: IPC_CHANNELS.mainProcessMessage,
  onAutoUpdateStateChanged: IPC_CHANNELS.autoUpdateStateChanged,
  onNewLog: IPC_CHANNELS.logsNew,
  onTranscodingProgress: IPC_CHANNELS.transcodingProgress,
  onProgress: IPC_CHANNELS.transcodingProgress,
}

/** Channels that must NOT be exposed to web clients */
export const WEB_DENIED_CHANNELS = new Set<string>([
  // File system / shell operations
  IPC_CHANNELS.appOpenExternal,
  IPC_CHANNELS.transcodingOpenShowSample,
  IPC_CHANNELS.transcodingOpenOptimStreamPreview,
  IPC_CHANNELS.optimStreamRuntimeStatus,
  IPC_CHANNELS.configureOptimStreamRuntime,
  IPC_CHANNELS.optimStreamManagedRuntimeInstall,
  IPC_CHANNELS.dbOpenFolder,
  IPC_CHANNELS.dbExport,
  IPC_CHANNELS.dbExportCSV,
  IPC_CHANNELS.dbImport,
  IPC_CHANNELS.dbGetPath,
  IPC_CHANNELS.sourcesScanItem,
  IPC_CHANNELS.localSelectFolder,
  IPC_CHANNELS.localSelectVideoFile,
  IPC_CHANNELS.localAddSingleFileSource,
  IPC_CHANNELS.logsExport,
  IPC_CHANNELS.logsOpenLogFolder,
  IPC_CHANNELS.wishlistOpenStoreLink,
  IPC_CHANNELS.wishlistExportCsv,
  IPC_CHANNELS.mediamonkeySelectDatabase,
  // Auto-update (desktop only)
  IPC_CHANNELS.autoUpdateGetState,
  IPC_CHANNELS.autoUpdateCheckForUpdates,
  IPC_CHANNELS.autoUpdateDownloadUpdate,
  IPC_CHANNELS.autoUpdateInstallUpdate,
  // Destructive operations
  IPC_CHANNELS.dbReset,
  IPC_CHANNELS.dbResetLibraryData,
  // db:getAllSettings — handled separately via response filtering (strips sensitive values)
  // Sources with raw credentials (handled separately via response filtering)
  IPC_CHANNELS.sourcesGet,             // Single source with decrypted connection_config
  // Web access control (prevent web clients from modifying their own auth)
  IPC_CHANNELS.webAccessGetStatus,
  IPC_CHANNELS.webAccessSetRunning,
])

/** Settings keys that web clients must NOT read via db:getSetting */
export const WEB_SENSITIVE_SETTINGS: ReadonlySet<string> = new Set([
  ...CREDENTIAL_SETTING_KEYS,
  SETTING_KEYS.optimstream_runtime_binding,
  SETTING_KEYS.web_access_enabled,
  SETTING_KEYS.web_access_port,
  SETTING_KEYS.web_access_session_timeout,
  SETTING_KEYS.web_access_ip_allowlist,
  'web_sessions',
])

/** Remote clients cannot change their own authentication or transport policy. */
export const WEB_PROTECTED_SETTINGS: ReadonlySet<string> = new Set([
  ...WEB_SENSITIVE_SETTINGS,
  SETTING_KEYS.web_access_https,
])
