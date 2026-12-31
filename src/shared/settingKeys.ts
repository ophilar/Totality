/**
 * Shared setting key constants used across main and renderer processes.
 * Prevents typos and enables IDE autocompletion for setting keys.
 */
export const SETTING_KEYS = {
  // Completeness settings
  completeness_include_eps: 'completeness_include_eps',
  completeness_include_singles: 'completeness_include_singles',
  exclude_empty_seasons: 'exclude_empty_seasons',
  collection_theatrical_lag_days: 'collection_theatrical_lag_days',
  auto_dismiss_rules: 'auto_dismiss_rules',

  // API keys & services
  tmdb_api_key: 'tmdb_api_key',
  musicbrainz_api_token: 'musicbrainz_api_token',
  musicbrainz_name_correction: 'musicbrainz_name_correction',
  plex_token: 'plex_token',
  plex_server_id: 'plex_server_id',
  plex_server_url: 'plex_server_url',

  // Dashboard sort preferences
  dashboard_upgrade_sort: 'dashboard_upgrade_sort',
  dashboard_collection_sort: 'dashboard_collection_sort',
  dashboard_series_sort: 'dashboard_series_sort',
  dashboard_artist_sort: 'dashboard_artist_sort',
  dashboard_person_sort: 'dashboard_person_sort',
  optimstream_runtime_binding: 'optimstream_runtime_binding',
  optimization_quality_preferences: 'optimization_quality_preferences',
  optimization_calibration: 'optimization_calibration',
  optimization_quality_reanalysis_pending: 'optimization.quality_reanalysis_pending',
  optimization_savings_reanalysis_pending: 'optimization.savings_reanalysis_pending',
  task_queue_paused_on_shutdown: 'task_queue_paused_on_shutdown',

  // Quality settings
  quality_video_sd_medium: 'quality_video_sd_medium',
  quality_video_sd_high: 'quality_video_sd_high',
  quality_video_720p_medium: 'quality_video_720p_medium',
  quality_video_720p_high: 'quality_video_720p_high',
  quality_video_1080p_medium: 'quality_video_1080p_medium',
  quality_video_1080p_high: 'quality_video_1080p_high',
  quality_video_4k_medium: 'quality_video_4k_medium',
  quality_video_4k_high: 'quality_video_4k_high',
  quality_video_weight: 'quality_video_weight',
  quality_codec_h264: 'quality_codec_h264',
  quality_codec_h265: 'quality_codec_h265',
  quality_codec_av1: 'quality_codec_av1',
  quality_codec_vp9: 'quality_codec_vp9',
  quality_audio_sd_medium: 'quality_audio_sd_medium',
  quality_audio_sd_high: 'quality_audio_sd_high',
  quality_audio_720p_medium: 'quality_audio_720p_medium',
  quality_audio_720p_high: 'quality_audio_720p_high',
  quality_audio_1080p_medium: 'quality_audio_1080p_medium',
  quality_audio_1080p_high: 'quality_audio_1080p_high',
  quality_audio_4k_medium: 'quality_audio_4k_medium',
  quality_audio_4k_high: 'quality_audio_4k_high',
  quality_music_low_bitrate: 'quality_music_low_bitrate',
  quality_music_high_bitrate: 'quality_music_high_bitrate',
  quality_music_hires_samplerate: 'quality_music_hires_samplerate',
  quality_music_hires_bitdepth: 'quality_music_hires_bitdepth',
  subtitle_preferred_languages: 'subtitle_preferred_languages',
  optimization_default_target_profile_id: 'optimization_default_target_profile_id',
  transcoding_default_output_mode: 'transcoding_default_output_mode',
  selected_transcoding_gpu_id: 'selected_transcoding_gpu_id',
  transcoding_temp_directory: 'transcoding_temp_directory',

  // FFprobe settings
  ffprobe_enabled: 'ffprobe_enabled',
  ffprobe_parallel_enabled: 'ffprobe_parallel_enabled',
  ffprobe_batch_size: 'ffprobe_batch_size',

  // Library view preferences
  library_view_prefs: 'library_view_prefs',

  // Monitoring settings
  monitoring_enabled: 'monitoring_enabled',
  monitoring_start_on_launch: 'monitoring_start_on_launch',
  monitoring_pause_during_scan: 'monitoring_pause_during_scan',

  // App settings
  minimize_to_tray: 'minimize_to_tray',
  start_minimized_to_tray: 'start_minimized_to_tray',
  onboarding_completed: 'onboarding_completed',
  auto_update_enabled: 'auto_update_enabled',
  theme: 'theme',
  theme_mode: 'theme_mode',
  mood_source_of_truth: 'mood_source_of_truth',
  store_region: 'store_region',
  nfs_mount_mappings: 'nfs_mount_mappings',
  last_scan_time: 'last_scan_time',

  // Sync settings (Trakt)
  trakt_username: 'trakt_username',

  // Release alerts
  release_alerts_enabled: 'release_alerts_enabled',
  release_alert_days_ahead: 'release_alert_days_ahead',

  // Logging settings
  verbose_logging_enabled: 'verbose_logging_enabled',
  file_logging_enabled: 'file_logging_enabled',
  file_logging_min_level: 'file_logging_min_level',
  log_retention_days: 'log_retention_days',

  // Web access
  web_access_enabled: 'web_access_enabled',
  web_access_port: 'web_access_port',
  web_access_pin: 'web_access_pin',
  web_access_session_timeout: 'web_access_session_timeout',
  web_access_https: 'web_access_https',
  web_access_ip_allowlist: 'web_access_ip_allowlist',
  web_sessions: 'web_sessions',
} as const

/** Persisted optimization request namespaces shared by queue, recovery and cleanup. */
export const BACKGROUND_PREFLIGHT_SETTING_PREFIX = 'transcoding.backgroundPreflight.'
export const PREFLIGHT_CHECKPOINT_SETTING_PREFIX = 'transcoding.preflightCheckpoint.'
export const CALIBRATION_CHECKPOINT_SETTING_PREFIX = 'optimization.calibration.'

export type SettingKey = typeof SETTING_KEYS[keyof typeof SETTING_KEYS]

/** Credentials encrypted by the application's settings repository. */
export const CREDENTIAL_SETTING_KEYS: ReadonlySet<string> = new Set([
  SETTING_KEYS.plex_token,
  SETTING_KEYS.tmdb_api_key,
  SETTING_KEYS.musicbrainz_api_token,
  SETTING_KEYS.web_access_pin,
])
