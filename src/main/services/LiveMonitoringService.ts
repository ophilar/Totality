import { SETTING_KEYS } from '@shared/settingKeys'

import { getErrorMessage } from './utils/errorUtils'
/**
 * LiveMonitoringService - Background service for detecting media library changes
 *
 * Features:
 * - File watching for local sources using chokidar
 * - Polling for remote sources (Plex, Jellyfin, Emby, Kodi)
 * - Pauses during manual scans to avoid conflicts
 * - Respects user_fixed_match during scans
 * - Configurable polling intervals per provider type
 * - Notifications for both added AND updated items
 */

import { BrowserWindow } from 'electron'
import * as chokidar from 'chokidar'
import * as path from 'node:path'
import * as fs from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getDatabase } from '../database/getDatabase'
import { getSourceManager } from './SourceManager'
import { MediaPathAuthorization } from './MediaPathAuthorization'
import { getLoggingService } from './LoggingService'
import { getSeriesCompletenessService } from './SeriesCompletenessService'
import { getTMDBService } from './TMDBService'
import { getTaskQueueService } from './TaskQueueService'
import { getWishlistCompletionService } from './WishlistCompletionService'
import { analyzeAlbumQuality } from './MusicQualityAnalyzer'
import { PlexProvider } from '../providers/plex/PlexProvider'
import { scanProviderMusic } from '../providers/utils/scanProviderMusic'
import { getSupportedProviders } from '../providers/ProviderFactory'
import type { ScanResult } from '../providers/base/MediaProvider'
import { safeSend } from '../ipc/utils/safeSend'
import { emitLibraryUpdated } from '../ipc/utils/libraryEvents'
import { emitNotificationCreated } from '../ipc/utils/notificationEmitter'
import {
  MonitoringConfig,
  DEFAULT_MONITORING_CONFIG,
  ProviderType,
  SourceChangeEvent,
  ChangedItem,
} from '../types/monitoring'

// Media file extensions to watch
const MEDIA_EXTENSIONS = new Set([
  // Video
  '.mkv', '.mp4', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.ts', '.m2ts',
  // Audio
  '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.wav', '.wma', '.alac', '.aiff', '.opus',
])

const execFileAsync = promisify(execFile)

/** Cache of mapped Windows network drives, detected once at startup. */
let networkDriveLetters: Set<string> = new Set()
let networkDriveDetectionError: unknown = null

async function detectWindowsNetworkDrivesAsync(): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-PSDrive -PSProvider FileSystem | Select-Object -Property Name,DisplayRoot | ConvertTo-Json -Compress',
    ], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
    const drives = JSON.parse(stdout) as Array<{ Name: string; DisplayRoot: string | null }> | { Name: string; DisplayRoot: string | null }
    networkDriveLetters = new Set((Array.isArray(drives) ? drives : [drives])
      .filter(drive => Boolean(drive.DisplayRoot))
      .map(drive => drive.Name.toUpperCase()))
    networkDriveDetectionError = null
  } catch (error) {
    networkDriveDetectionError = error
    getLoggingService().warn('[LiveMonitoring]', 'Could not determine Windows drive types; drive-letter sources will not be watched until detection succeeds:', error)
  }
}

/**
 * Detect if a path is likely a network/NAS path where native watchers are unreliable.
 * On Windows, uses the current user session's mapped filesystem drives.
 */
export function isNetworkPath(filePath: string): boolean {
  // Windows UNC paths: \\server\share
  if (filePath.startsWith('\\\\')) return true

  // Windows mapped drives — check actual drive type from cached CIM result
  if (process.platform === 'win32') {
    const driveLetter = filePath.match(/^([A-Za-z]):/)?.[1]?.toUpperCase()
    if (driveLetter && networkDriveDetectionError) {
      throw new Error(`Cannot classify Windows drive ${driveLetter}: while drive type detection is unavailable`)
    }
    if (driveLetter && networkDriveLetters.has(driveLetter)) {
      return true
    }
  }

  // Linux/Mac network mounts
  if (filePath.startsWith('/mnt/') || filePath.startsWith('/Volumes/') ||
      filePath.includes('/smb/') || filePath.includes('/nfs/')) {
    return true
  }

  return false
}

export class LiveMonitoringService {
  private config: MonitoringConfig = { ...DEFAULT_MONITORING_CONFIG }
  private isActive = false
  private startupGeneration: symbol | undefined
  private isPausedByTaskQueue = false // Track if paused by task queue (vs user manually stopping)
  private mainWindow: BrowserWindow | null = null

  // Polling state (for remote sources)
  private pollingTimers: Map<string, NodeJS.Timeout> = new Map()
  private readonly monitoringGenerations = new Map<string, symbol>()
  private readonly pollingInFlight = new Set<string>()
  private lastCheckTimes: Map<string, Date> = new Map()

  // File watching state (for local sources)
  private fileWatchers: Map<string, chokidar.FSWatcher> = new Map()
  private fileChangeDebounce: Map<string, NodeJS.Timeout> = new Map()
  private pendingFileChanges: Map<string, Set<string>> = new Map()
  private startupTimer: NodeJS.Timeout | null = null

  // Timing constants
  private static readonly MIN_POLL_INTERVAL_MS = 30000 // Minimum 30s between polls
  private static readonly FILE_CHANGE_DEBOUNCE_MS = 2000 // Wait 2s after last file change
  private static readonly STARTUP_DELAY_MS = 5000 // Delay before starting monitoring on app launch
  private static readonly FIRST_POLL_DELAY_MS = 5000 // Delay before first poll after starting
  private static readonly NETWORK_POLL_INTERVAL_MS = 60000 // 60s polling interval for network paths
  private static readonly WRITE_STABILITY_THRESHOLD_MS = 2000 // Wait for file writes to stabilize
  private static readonly CHOKIDAR_POLL_INTERVAL_MS = 500 // Poll interval for chokidar awaitWriteFinish
  private static readonly MAX_REASONABLE_CHANGES = 50 // Max file changes to process at once
  private static readonly POLL_TIMEOUT_MS = 120000 // 2-minute timeout for polling a source

  /**
   * Initialize the monitoring service
   */
  async initialize(): Promise<void> {
    // Detect network drives early (async, non-blocking)
    await detectWindowsNetworkDrivesAsync()

    const db = getDatabase()
    const enabled = await db.getSetting(SETTING_KEYS.monitoring_enabled)
    this.config.enabled = enabled === 'true'

    const startOnLaunch = await db.getSetting(SETTING_KEYS.monitoring_start_on_launch)
    this.config.startOnLaunch = startOnLaunch !== 'false' // Default true

    const pauseDuringManualScan = await db.getSetting(SETTING_KEYS.monitoring_pause_during_scan)
    this.config.pauseDuringManualScan = pauseDuringManualScan !== 'false' // Default true

    // Load per-provider intervals
    for (const provider of getSupportedProviders()) {
      const interval = await db.getSetting(`monitoring_interval_${provider}`)
      if (interval) {
        const parsed = parseInt(interval, 10)
        if (!Number.isNaN(parsed)) {
          this.config.pollingIntervals[provider] = Math.max(
            parsed,
            LiveMonitoringService.MIN_POLL_INTERVAL_MS
          )
        }
      }
    }

    // Auto-start if enabled
    if (this.config.enabled && this.config.startOnLaunch) {
      // Delay start to allow app initialization
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null
        void this.start().catch(error => console.error('[LiveMonitoring] Failed to start monitoring:', error))
      }, LiveMonitoringService.STARTUP_DELAY_MS)
    }
  }

  /**
   * Set the main window reference for IPC events
   */
  setMainWindow(window: BrowserWindow | null): void {
    this.mainWindow = window
  }

  /**
   * Get current configuration
   */
  getConfig(): MonitoringConfig {
    return { ...this.config }
  }

  /**
   * Update configuration
   */
  async setConfig(config: Partial<MonitoringConfig>): Promise<void> {
    const wasActive = this.isActive
    const wasEnabled = this.config.enabled

    // Update config
    this.config = { ...this.config, ...config }

    // Persist to database
    const db = getDatabase()
    if (config.enabled !== undefined) {
      await db.setSetting(SETTING_KEYS.monitoring_enabled, config.enabled.toString())
    }
    if (config.startOnLaunch !== undefined) {
      await db.setSetting(SETTING_KEYS.monitoring_start_on_launch, config.startOnLaunch.toString())
    }
    if (config.pauseDuringManualScan !== undefined) {
      await db.setSetting(SETTING_KEYS.monitoring_pause_during_scan, config.pauseDuringManualScan.toString())
    }
    if (config.pollingIntervals) {
      for (const [provider, interval] of Object.entries(config.pollingIntervals)) {
        await db.setSetting(`monitoring_interval_${provider}`, interval.toString())
      }
    }

    // Handle enable/disable
    if (wasEnabled && !this.config.enabled && wasActive) {
      this.stop()
    } else if (!wasEnabled && this.config.enabled) {
      await this.start()
    } else if (wasActive && config.pollingIntervals) {
      // Restart with new intervals
      this.stop()
      await this.start()
    }
  }

  /**
   * Check if monitoring is currently active
   */
  isMonitoringActive(): boolean {
    return this.isActive
  }

  /**
   * Start monitoring all enabled sources
   */
  async start(): Promise<void> {
    if (this.isActive) {
      console.log('[LiveMonitoring] Already active')
      return
    }

    if (!this.config.enabled) {
      console.log('[LiveMonitoring] Monitoring is disabled')
      return
    }

    console.log('[LiveMonitoring] Starting...')
    this.isActive = true
    const generation = Symbol('monitoring-start')
    this.startupGeneration = generation

    // Get all enabled sources
    const db = getDatabase()
    const sources = await db.getEnabledMediaSources()
    if (this.startupGeneration !== generation || !this.isActive) return

    await Promise.all(sources.map(source => this.startMonitoringSource(source.source_id, source.source_type as ProviderType, source.connection_config)))

    this.sendStatusUpdate()
  }

  /**
   * Stop all monitoring
   */
  stop(): void {
    this.startupGeneration = undefined
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (!this.isActive) {
      console.log('[LiveMonitoring] Already stopped')
      return
    }

    console.log('[LiveMonitoring] Stopping...')

    // Clear all polling timers
    for (const [sourceId, timer] of this.pollingTimers) {
      clearTimeout(timer)
      console.log(`[LiveMonitoring] Stopped polling for ${sourceId}`)
    }
    this.pollingTimers.clear()
    this.monitoringGenerations.clear()

    // Close all file watchers (fire-and-forget, but log errors)
    for (const [sourceId, watcher] of this.fileWatchers) {
      watcher.close().catch((err) => {
        console.error(`[LiveMonitoring] Error closing watcher for ${sourceId}:`, err)
      })
      console.log(`[LiveMonitoring] Stopped watching ${sourceId}`)
    }
    this.fileWatchers.clear()

    // Clear debounce timers
    for (const timer of this.fileChangeDebounce.values()) {
      clearTimeout(timer)
    }
    this.fileChangeDebounce.clear()
    this.pendingFileChanges.clear()
    this.lastCheckTimes.clear()

    this.isActive = false
    this.sendStatusUpdate()
  }

  /**
   * Pause monitoring (called by TaskQueueService during scans)
   * Unlike stop(), this remembers we were active and can be resumed
   */
  pause(): void {
    if (!this.isActive) {
      return
    }

    console.log('[LiveMonitoring] Pausing for task queue - stopping all timers')
    this.emitDebugEvent('info', 'Monitoring paused for scan')

    // Clear all polling timers
    for (const [, timer] of this.pollingTimers) {
      clearTimeout(timer)
    }
    this.pollingTimers.clear()

    // Clear debounce timers for file changes
    for (const timer of this.fileChangeDebounce.values()) {
      clearTimeout(timer)
    }
    this.fileChangeDebounce.clear()

    // Clear pending file changes to avoid processing stale data on resume
    this.pendingFileChanges.clear()

    // Keep file watchers running but they won't trigger scans while paused
    // New changes will accumulate in pendingFileChanges but get cleared on resume

    this.isPausedByTaskQueue = true
    this.isActive = false
    this.sendStatusUpdate()
  }

  /**
   * Resume monitoring after task queue completes
   * Only resumes if we were paused by the task queue (not manually stopped)
   */
  resume(): void {
    if (!this.isPausedByTaskQueue) {
      return
    }

    console.log('[LiveMonitoring] Resuming after task queue - restarting timers')
    this.emitDebugEvent('info', 'Monitoring resumed after scan')

    // Clear any accumulated file changes to avoid flooding
    this.pendingFileChanges.clear()

    this.isPausedByTaskQueue = false

    // Restart monitoring
    this.start()
  }

  /**
   * Check if monitoring is currently active (for TaskQueueService to check before pausing)
   */
  isActiveAndEnabled(): boolean {
    return this.isActive && this.config.enabled
  }

  /**
   * Start monitoring a specific source
   */
  private async startMonitoringSource(sourceId: string, sourceType: ProviderType, connectionConfig: string): Promise<void> {
    if (!this.isActive) return
    this.removeSource(sourceId)
    const generation = Symbol(sourceId)
    this.monitoringGenerations.set(sourceId, generation)
    const isLocalSource = sourceType === 'local' || sourceType === 'kodi-local'

    if (isLocalSource) {
      await this.startFileWatcher(sourceId, sourceType, connectionConfig, generation)
    } else {
      this.startPolling(sourceId, sourceType, generation)
    }
  }

  /**
   * Start file system watching for a local source using chokidar
   * Uses polling for network paths to ensure reliability
   */
  private async startFileWatcher(sourceId: string, sourceType: ProviderType, connectionConfig: string, generation: symbol): Promise<void> {
    try {
      const config = JSON.parse(connectionConfig)
      let watchPath: string | undefined
      const singleFile = sourceType === 'local' ? MediaPathAuthorization.singleLocalFile(config) : undefined

      if (sourceType === 'local') {
        watchPath = singleFile !== undefined ? singleFile : config.folderPath
      } else if (sourceType === 'kodi-local') {
        // For kodi-local, we watch the database file for changes
        watchPath = config.databasePath
      }

      if (!watchPath) {
        console.log(`[LiveMonitoring] No path to watch for ${sourceId}`)
        return
      }

      // Get source display name for debug output
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)
      if (!this.isCurrentMonitoring(sourceId, generation)) return
      const sourceName = source?.display_name || config.name || sourceId

      // Determine if we should use polling (for network paths)
      const usePolling = isNetworkPath(watchPath)

      console.log(`[LiveMonitoring] Starting file watcher for ${sourceName} (usePolling: ${usePolling})`)
      this.emitDebugEvent('info', `Starting file watcher: ${sourceName} (${usePolling ? 'polling' : 'native'})`)

      const watcher = chokidar.watch(watchPath, {
        ignored: /(^|[/\\])\./, // Ignore hidden files (starting with dot)
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: {
          stabilityThreshold: LiveMonitoringService.WRITE_STABILITY_THRESHOLD_MS,
          pollInterval: LiveMonitoringService.CHOKIDAR_POLL_INTERVAL_MS,
        },
        usePolling,
        interval: usePolling ? LiveMonitoringService.NETWORK_POLL_INTERVAL_MS : undefined,
        binaryInterval: usePolling ? LiveMonitoringService.NETWORK_POLL_INTERVAL_MS : undefined,
      })

      const isScopedMediaFile = (filePath: string) => {
        if (singleFile !== undefined && !MediaPathAuthorization.matchesSingleLocalFile(filePath, singleFile)) {
          this.emitDebugEvent('error', `[${sourceName}] Ignored event outside the exclusive file scope`)
          return false
        }
        return this.isMediaFile(filePath)
      }

      watcher.on('add', (filePath) => {
        if (!this.isCurrentMonitoring(sourceId, generation) || this.fileWatchers.get(sourceId) !== watcher) return
        try {
          if (isScopedMediaFile(filePath)) {
            void this.handleFileChange(sourceId, 'add', filePath, generation).catch(error => console.error(`[LiveMonitoring] Error handling file add for ${sourceName}:`, error))
          }
        } catch (error) {
          console.error(`[LiveMonitoring] Error handling file add for ${sourceName}:`, error)
        }
      })

      watcher.on('change', (filePath) => {
        if (!this.isCurrentMonitoring(sourceId, generation) || this.fileWatchers.get(sourceId) !== watcher) return
        try {
          if (isScopedMediaFile(filePath)) {
            void this.handleFileChange(sourceId, 'change', filePath, generation).catch(error => console.error(`[LiveMonitoring] Error handling file change for ${sourceName}:`, error))
          }
        } catch (error) {
          console.error(`[LiveMonitoring] Error handling file change for ${sourceName}:`, error)
        }
      })

      watcher.on('unlink', (filePath) => {
        if (!this.isCurrentMonitoring(sourceId, generation) || this.fileWatchers.get(sourceId) !== watcher) return
        try {
          if (isScopedMediaFile(filePath)) {
            void this.handleFileChange(sourceId, 'unlink', filePath, generation).catch(error => console.error(`[LiveMonitoring] Error handling file unlink for ${sourceName}:`, error))
          }
        } catch (error) {
          console.error(`[LiveMonitoring] Error handling file unlink for ${sourceName}:`, error)
        }
      })

      watcher.on('error', (error) => {
        if (!this.isCurrentMonitoring(sourceId, generation) || this.fileWatchers.get(sourceId) !== watcher) return
        console.error(`[LiveMonitoring] Watcher error for ${sourceName}:`, error)
        this.emitDebugEvent('error', `[${sourceName}] Watcher error: ${getErrorMessage(error) || error}`)
        try {
          this.handleWatcherError(sourceId, sourceType, watchPath!, generation, singleFile !== undefined)
        } catch (handlerError) {
          console.error(`[LiveMonitoring] Error in watcher error handler for ${sourceName}:`, handlerError)
        }
      })

      watcher.on('ready', () => {
        if (!this.isCurrentMonitoring(sourceId, generation) || this.fileWatchers.get(sourceId) !== watcher) return
        console.log(`[LiveMonitoring] Watcher ready for ${sourceName}`)
        this.emitDebugEvent('info', `[${sourceName}] File watcher ready`)
      })

      this.fileWatchers.set(sourceId, watcher)
    } catch (error) {
      console.error(`[LiveMonitoring] Failed to start watcher for ${sourceId}:`, error)
    }
  }

  /**
   * Check if a file is a media file based on extension
   */
  private isMediaFile(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase()
    return MEDIA_EXTENSIONS.has(ext)
  }

  /**
   * Handle watcher error by falling back to polling
   */
  private handleWatcherError(sourceId: string, sourceType: ProviderType, _watchPath: string, generation: symbol, exclusiveFile: boolean): void {
    // Close the failed watcher (fire-and-forget with error logging)
    const watcher = this.fileWatchers.get(sourceId)
    if (watcher) {
      this.fileWatchers.delete(sourceId) // Remove from map first to prevent double-close
      watcher.close().catch((err) => {
        console.error(`[LiveMonitoring] Error closing failed watcher for ${sourceId}:`, err)
      })
    }

    // Clear any pending debounce timer for this source
    const debounceTimer = this.fileChangeDebounce.get(sourceId)
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      this.fileChangeDebounce.delete(sourceId)
    }
    this.pendingFileChanges.delete(sourceId)

    if (exclusiveFile) {
      this.emitDebugEvent('error', `[${sourceId}] Exclusive file watcher failed; monitoring stopped for this source`)
      return
    }
    console.log(`[LiveMonitoring] Watcher failed for ${sourceId}, falling back to polling`)

    // Fall back to polling for this source
    this.startPolling(sourceId, sourceType, generation)
  }

  /**
   * Handle a file system change event
   */
  private async handleFileChange(sourceId: string, event: 'add' | 'change' | 'unlink', filePath: string, generation: symbol): Promise<void> {
    // Skip all file changes during manual scan to avoid interference
    if (this.shouldPause()) {
      return
    }

    // Get source name for debug output
    const db = getDatabase()
    const source = await db.getMediaSourceById(sourceId)
    if (!this.isCurrentMonitoring(sourceId, generation)) return
    const sourceName = source?.display_name || sourceId

    console.log(`[LiveMonitoring] File ${event}: ${path.basename(filePath)}`)
    const fileName = path.basename(filePath)
    this.emitDebugEvent(event === 'unlink' ? 'removed' : 'info', `[${sourceName}] File ${event}: ${fileName}`)

    // Track pending changes
    if (!this.pendingFileChanges.has(sourceId)) {
      this.pendingFileChanges.set(sourceId, new Set())
    }
    this.pendingFileChanges.get(sourceId)!.add(filePath)

    // Debounce - wait for changes to settle
    if (this.fileChangeDebounce.has(sourceId)) {
      clearTimeout(this.fileChangeDebounce.get(sourceId)!)
    }

    this.fileChangeDebounce.set(
      sourceId,
      setTimeout(() => { if (this.isCurrentMonitoring(sourceId, generation)) void this.processFileChanges(sourceId) }, LiveMonitoringService.FILE_CHANGE_DEBOUNCE_MS)
    )
  }

  /**
   * Process accumulated file changes for a source
   */
  private async processFileChanges(sourceId: string): Promise<void> {
    const changes = this.pendingFileChanges.get(sourceId)
    if (!changes || changes.size === 0) return

    // Clear pending changes immediately to prevent re-processing
    const changedFiles = Array.from(changes)
    this.pendingFileChanges.delete(sourceId)
    this.fileChangeDebounce.delete(sourceId)

    try {
      // Check if manual scan is in progress
      if (this.shouldPause()) {
        console.log(`[LiveMonitoring] Manual scan in progress, discarding ${changedFiles.length} file changes for ${sourceId}`)
        return
      }

      // Safety check: if too many files changed at once, it's probably from scan interference
      // Normal user operations would be adding/removing a few files at a time
      if (changedFiles.length > LiveMonitoringService.MAX_REASONABLE_CHANGES) {
        console.log(`[LiveMonitoring] Too many file changes (${changedFiles.length}), likely scan interference - skipping`)
        return
      }

      console.log(`[LiveMonitoring] Processing ${changedFiles.length} file changes for ${sourceId}`)
      getLoggingService().verbose('[LiveMonitoring]',
        `Processing file changes for ${sourceId}`,
        changedFiles.map(f => path.basename(f)).join(', '))

      // Use targeted file scanning (much faster than full scan)
      await this.checkSourceWithTargetedFiles(sourceId, changedFiles)
    } catch (error) {
      console.error(`[LiveMonitoring] Error processing file changes for ${sourceId}:`, error)
    }
  }

  /**
   * Check a source using targeted file scanning (for file watcher changes)
   */
  private async checkSourceWithTargetedFiles(sourceId: string, filePaths: string[]): Promise<SourceChangeEvent[]> {
    return getSourceManager().withSourceOperation(sourceId, () => this.checkSourceWithTargetedFilesImpl(sourceId, filePaths))
  }

  private async checkSourceWithTargetedFilesImpl(sourceId: string, filePaths: string[]): Promise<SourceChangeEvent[]> {
    const scanStartedAt = new Date().toISOString()
    const sourceManager = getSourceManager()
    const db = getDatabase()

    // Get source info
    const source = await db.getMediaSourceById(sourceId)
    if (!source) {
      console.log(`[LiveMonitoring] Source ${sourceId} not found`)
      return []
    }

    // Get libraries for this source
    type LibraryInfo = { libraryId: string; libraryName: string; libraryType: string; isEnabled: boolean; lastScanAt: string | null; itemsScanned: number }
    const libraries = db.getSourceLibraries(sourceId) as LibraryInfo[]
    const enabledLibraries = libraries.filter((lib: LibraryInfo) => lib.isEnabled)

    const events: SourceChangeEvent[] = []

    // Determine which library the files belong to (for local sources, usually just one library)
    for (const library of enabledLibraries) {
      try {
        // Run targeted scan with specific files
        const result = await sourceManager.scanTargetedFiles(
          sourceId,
          library.libraryId,
          filePaths,
          () => {} // Silent progress
        )

        console.log(`[LiveMonitoring] Scan result for ${library.libraryId}: success=${result.success}, added=${result.itemsAdded}, updated=${result.itemsUpdated}, removed=${result.itemsRemoved}`)

        // Check for changes
        if (result.success && (result.itemsAdded > 0 || result.itemsUpdated > 0 || result.itemsRemoved > 0)) {
          // Build list of changed items
          const changedItems: ChangedItem[] = []

          // Look up the actual items that were changed by their file paths
          if (result.itemsAdded > 0 || result.itemsUpdated > 0) {
            // Determine if this is a music library
            const libraryType = library.libraryId.split(':')[0]
            const isMusic = libraryType === 'music'

            // Only look up files that still exist (added/updated, not deleted)
            const existingFiles = filePaths.filter(filePath => fs.existsSync(filePath))

            if (isMusic) {
              // Look up each track by its file path
              for (const filePath of existingFiles) {
                const track = db.getMusicTrackByPath(filePath)
                if (track) {
                  // Get album artwork if available
                  let posterUrl: string | undefined
                  if (track.album_id) {
                    const album = db.getMusicAlbumById(track.album_id)
                    posterUrl = album?.thumb_url || undefined
                  }

                  changedItems.push({
                    id: track.id?.toString() || '',
                    title: track.title,
                    type: 'track',
                    artistName: track.artist_name || undefined,
                    posterUrl,
                  })
                }
              }
            } else {
              // Look up each video item by its file path
              for (const filePath of existingFiles) {
                const item = db.getMediaItemByPath(filePath)
                if (item) {
                  changedItems.push({
                    id: item.id?.toString() || '',
                    title: item.title,
                    type: item.type as 'movie' | 'episode',
                    year: item.year || undefined,
                    posterUrl: item.poster_url || undefined,
                    seriesTitle: item.series_title || undefined,
                  })
                }
              }
            }
          }

          // Determine change type
          let changeType: 'added' | 'updated' | 'removed' | 'mixed' = 'added'
          if (result.itemsRemoved > 0 && result.itemsAdded === 0 && result.itemsUpdated === 0) {
            changeType = 'removed'
          } else if (result.itemsAdded > 0 && result.itemsUpdated > 0) {
            changeType = 'mixed'
          } else if (result.itemsUpdated > 0) {
            changeType = 'updated'
          }

          const totalChanges = result.itemsAdded + result.itemsUpdated + result.itemsRemoved

          const event: SourceChangeEvent = {
            sourceId,
            sourceName: source.display_name,
            sourceType: source.source_type as ProviderType,
            libraryId: library.libraryId,
            libraryName: library.libraryName,
            changeType,
            itemCount: totalChanges,
            items: changedItems,
            detectedAt: new Date().toISOString(),
          }

          events.push(event)

          // Build notification message
          const parts: string[] = []
          if (result.itemsAdded > 0) {
            parts.push(`${result.itemsAdded} new`)
          }
          if (result.itemsUpdated > 0) {
            parts.push(`${result.itemsUpdated} updated`)
          }
          if (result.itemsRemoved > 0) {
            parts.push(`${result.itemsRemoved} removed`)
          }
          const changeDescription = parts.join(', ')

          // Emit debug events for detected changes
          if (result.itemsAdded > 0) {
            for (const item of changedItems.slice(0, result.itemsAdded)) {
              this.emitDebugEvent('added', `[${source.display_name}] Added: ${item.title}`)
            }
          }
          if (result.itemsUpdated > 0) {
            this.emitDebugEvent('info', `[${source.display_name}] ${result.itemsUpdated} item(s) updated in ${library.libraryName}`)
          }
          if (result.itemsRemoved > 0) {
            this.emitDebugEvent('removed', `[${source.display_name}] ${result.itemsRemoved} item(s) removed from ${library.libraryName}`)
          }

          console.log(`[LiveMonitoring] Targeted scan complete for ${library.libraryName}: ${changeDescription}`)

          // Create notification for library changes
          if (totalChanges > 0) {
            try {
              getDatabase().createNotification({
                type: 'source_change',
                title: 'Library updated',
                message: `${source.display_name}: ${changeDescription}`,
                sourceId,
                sourceName: source.display_name,
                itemCount: totalChanges,
              })
              emitNotificationCreated()
            } catch (error) {
              getLoggingService().warn('[LiveMonitoring]', `Library-change notification could not be created for ${library.libraryName}:`, error)
            }
          }
        }
      } catch (error) {
        console.error(`[LiveMonitoring] Error in targeted scan for library ${library.libraryId}:`, error)
      }
    }

    // Emit library:updated for each event type so Dashboard/MediaBrowser refresh
    if (events.length > 0) {
      const hasMusicChanges = events.some(e => {
        const libType = e.libraryId?.split(':')[0]
        return libType === 'music'
      })
      const hasMediaChanges = events.some(e => {
        const libType = e.libraryId?.split(':')[0]
        return libType !== 'music'
      })
      if (hasMediaChanges) {
        emitLibraryUpdated({ type: 'media' })
      }
      if (hasMusicChanges) {
        emitLibraryUpdated({ type: 'music' })
      }
    }

    // Notify renderer
    this.sendToRenderer('monitoring:sourceChecked', {
      sourceId,
      hasChanges: events.length > 0,
    })

    this.notifyQualityUpgrades(sourceId, source.display_name, events, scanStartedAt)

    // Check wishlist for auto-completion after items were added or updated
    if (events.some((e) => e.changeType === 'added' || e.changeType === 'updated' || e.changeType === 'mixed')) {
      await getWishlistCompletionService().checkAndComplete().catch((err) => {
        console.error('[LiveMonitoring] Wishlist completion check failed:', getErrorMessage(err))
      })
    }

    // Auto-analyze affected series/collections after changes detected
    if (events.length > 0) {
      await this.autoAnalyzeCompleteness(sourceId, events)
    }

    return events
  }

  /**
   * Start polling for a remote source
   */
  private notifyQualityUpgrades(sourceId: string, sourceName: string, events: SourceChangeEvent[], scanStartedAt: string): void {
    const updated = events.filter(event => event.changeType === 'updated' || event.changeType === 'mixed')
    if (updated.length === 0) return
    const db = getDatabase()
    const since = Math.floor(Date.parse(scanStartedAt) / 1000) * 1000
    const recent = (timestamp: string) => Date.parse(timestamp.includes(' ')
      ? timestamp.replace(' ', 'T') + 'Z' : timestamp) >= since
    const video = db.getRecentlyUpgraded(1, sourceId)
      .filter(item => recent(item.upgraded_at))
      .map(item => `${item.title}: ${item.previous_quality_tier} → ${item.quality_tier}`)
    const music = db.getRecentlyUpgradedMusic(1, sourceId)
      .filter(item => recent(item.upgraded_at))
      .map(item => `${item.title} (${item.artist_name}): ${item.previous_quality_tier} → ${item.quality_tier}`)
    const upgrades = [...video, ...music]
    if (upgrades.length === 0) return
    db.createNotification({
      type: 'info',
      title: `${upgrades.length} quality upgrade${upgrades.length === 1 ? '' : 's'} detected`,
      message: upgrades.slice(0, 5).join(', ') + (upgrades.length > 5 ? ` +${upgrades.length - 5} more` : ''),
      sourceId, sourceName, itemCount: upgrades.length,
    })
    emitNotificationCreated()
  }

  private isCurrentMonitoring(sourceId: string, generation: symbol): boolean {
    return this.isActive && this.monitoringGenerations.get(sourceId) === generation
  }

  private startPolling(sourceId: string, sourceType: ProviderType, generation: symbol): void {
    if (!this.isCurrentMonitoring(sourceId, generation)) return
    const interval = this.config.pollingIntervals[sourceType] || DEFAULT_MONITORING_CONFIG.pollingIntervals[sourceType] || 300000

    console.log(`[LiveMonitoring] Starting polling for ${sourceId} (${sourceType}) every ${interval / 1000}s`)

    // Schedule first check after a short delay
    const timer = setTimeout(() => this.pollSource(sourceId, sourceType, generation), LiveMonitoringService.FIRST_POLL_DELAY_MS)
    this.pollingTimers.set(sourceId, timer)
  }

  /**
   * Poll a source for changes
   */
  private async pollSource(sourceId: string, sourceType: ProviderType, generation: symbol): Promise<void> {
    if (!this.isCurrentMonitoring(sourceId, generation)) return
    if (this.pollingInFlight.has(sourceId)) {
      this.scheduleNextPoll(sourceId, sourceType, generation)
      return
    }
    this.pollingInFlight.add(sourceId)
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      // Check if we should pause
      if (this.shouldPause()) {
        console.log(`[LiveMonitoring] Manual scan in progress, skipping poll for ${sourceId}`)
        return
      }

      if (!this.isActive) return

      // Get source name for debug output
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)
      const sourceName = source?.display_name || sourceId

      console.log(`[LiveMonitoring] Polling ${sourceName}...`)
      this.emitDebugEvent('poll', `Polling: ${sourceName}`)
      this.lastCheckTimes.set(sourceId, new Date())

      const pollStart = Date.now()
      if (!this.isCurrentMonitoring(sourceId, generation)) return
      // A timeout is diagnostic, not completion: the underlying scan still owns
      // its operation until it settles. Never start overlapping polls.
      timeout = setTimeout(() => {
        console.error(`[LiveMonitoring] Poll exceeded timeout for ${sourceName}`)
        this.emitDebugEvent('error', `Polling timeout: ${sourceId}`)
      }, LiveMonitoringService.POLL_TIMEOUT_MS)
      await this.checkSource(sourceId)
      getLoggingService().verbose('[LiveMonitoring]',
        `Poll complete: "${sourceName}" in ${((Date.now() - pollStart) / 1000).toFixed(1)}s`)
    } catch (error) {
      console.error(`[LiveMonitoring] Error polling ${sourceId}:`, error)
      this.emitDebugEvent('error', `Polling error: ${sourceId}`)
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      this.pollingInFlight.delete(sourceId)
      if (this.isCurrentMonitoring(sourceId, generation)) {
        this.scheduleNextPoll(sourceId, sourceType, generation)
      }
    }
  }

  /**
   * Schedule the next poll for a source
   */
  private scheduleNextPoll(sourceId: string, sourceType: ProviderType, generation: symbol): void {
    if (!this.isCurrentMonitoring(sourceId, generation)) return

    // Clear any existing timer to prevent accumulation
    const existingTimer = this.pollingTimers.get(sourceId)
    if (existingTimer) {
      clearTimeout(existingTimer)
    }

    const interval = this.config.pollingIntervals[sourceType] || DEFAULT_MONITORING_CONFIG.pollingIntervals[sourceType] || 300000
    const timer = setTimeout(() => this.pollSource(sourceId, sourceType, generation), interval)
    this.pollingTimers.set(sourceId, timer)
  }

  /**
   * Check a source for changes using incremental scan
   */
  private async checkSource(sourceId: string): Promise<SourceChangeEvent[]> {
    return getSourceManager().withSourceOperation(sourceId, () => this.checkSourceImpl(sourceId))
  }

  private async checkSourceImpl(sourceId: string): Promise<SourceChangeEvent[]> {
    const scanStartedAt = new Date().toISOString()
    const sourceManager = getSourceManager()
    const db = getDatabase()

    // Get source info
    const source = await db.getMediaSourceById(sourceId)
    if (!source) {
      console.log(`[LiveMonitoring] Source ${sourceId} not found`)
      return []
    }

    // Get libraries for this source
    type LibraryInfo = { libraryId: string; libraryName: string; libraryType: string; isEnabled: boolean; lastScanAt: string | null; itemsScanned: number }
    const libraries = db.getSourceLibraries(sourceId) as LibraryInfo[]
    const enabledLibraries = libraries.filter((lib: LibraryInfo) => lib.isEnabled)

    const events: SourceChangeEvent[] = []

    getLoggingService().verbose('[LiveMonitoring]',
      `checkSource ${source.display_name}: ${libraries.length} libraries, ${enabledLibraries.length} enabled (${enabledLibraries.map(l => `${l.libraryName}:${l.libraryType}`).join(', ')})`)

    let sourceUnreachable = false

    for (const library of enabledLibraries) {
      // If a previous library failed with a connection error, skip remaining libraries
      // (they'll all fail the same way since the server is down)
      if (sourceUnreachable) continue

      try {
        let result: ScanResult

        if (library.libraryType === 'music') {
          // Music libraries: check if track count changed before doing expensive full scan
          const needsScan = await this.musicLibraryHasChanges(sourceId, library.libraryId, source.source_type as ProviderType)
          getLoggingService().verbose('[LiveMonitoring]', `Music library "${library.libraryName}" needsScan: ${needsScan}`)
          if (!needsScan) continue
          result = await this.scanMusicLibrary(sourceId, library.libraryId, source.source_type as ProviderType)
        } else {
          getLoggingService().verbose('[LiveMonitoring]', `Running incremental scan for "${library.libraryName}" (${library.libraryType})`)
          // Run incremental scan for video libraries
          result = await sourceManager.scanLibraryIncremental(
            sourceId,
            library.libraryId,
            () => {} // Silent progress
          )

        }

        // Check for both added AND updated items
        if (result.success && (result.itemsAdded > 0 || result.itemsUpdated > 0)) {
          // Get recently changed items from THIS library (sorted by updated_at)
          const recentItems = db.getMediaItems({
            sourceId,
            libraryId: library.libraryId,
            sortBy: 'updated_at',
            sortOrder: 'desc',
            limit: result.itemsAdded + result.itemsUpdated,
          }) as Array<{ id?: number; title: string; type: string; year?: number; poster_url?: string; series_title?: string }>

          const changedItems: ChangedItem[] = recentItems.map((item: typeof recentItems[0]) => ({
            id: item.id?.toString() || '',
            title: item.title,
            type: item.type as 'movie' | 'episode',
            year: item.year || undefined,
            posterUrl: item.poster_url || undefined,
            seriesTitle: item.series_title || undefined,
          }))

          // Determine change type
          let changeType: 'added' | 'updated' | 'mixed' = 'added'
          if (result.itemsAdded > 0 && result.itemsUpdated > 0) {
            changeType = 'mixed'
          } else if (result.itemsUpdated > 0) {
            changeType = 'updated'
          }

          const event: SourceChangeEvent = {
            sourceId,
            sourceName: source.display_name,
            sourceType: source.source_type as ProviderType,
            libraryId: library.libraryId,
            libraryName: library.libraryName,
            changeType,
            itemCount: result.itemsAdded + result.itemsUpdated,
            items: changedItems,
            detectedAt: new Date().toISOString(),
          }

          events.push(event)

          // Emit debug events for detected changes
          if (result.itemsAdded > 0) {
            for (const item of changedItems.slice(0, result.itemsAdded)) {
              this.emitDebugEvent('added', `[${source.display_name}] Added: ${item.title}${item.seriesTitle ? ` (${item.seriesTitle})` : ''}`)
            }
          }
          if (result.itemsUpdated > 0) {
            this.emitDebugEvent('info', `[${source.display_name}] ${result.itemsUpdated} item(s) updated in ${library.libraryName}`)
          }

          const changeDescription = result.itemsAdded > 0 && result.itemsUpdated > 0
            ? `${result.itemsAdded} new, ${result.itemsUpdated} updated`
            : result.itemsAdded > 0 ? `${result.itemsAdded} new` : `${result.itemsUpdated} updated`

          console.log(`[LiveMonitoring] Detected changes in ${library.libraryName}: ${changeDescription}`)
        }

        // Handle removed items
        if (result.success && result.itemsRemoved > 0) {
          const event: SourceChangeEvent = {
            sourceId,
            sourceName: source.display_name,
            sourceType: source.source_type as ProviderType,
            libraryId: library.libraryId,
            libraryName: library.libraryName,
            changeType: 'removed',
            itemCount: result.itemsRemoved,
            items: [],
            detectedAt: new Date().toISOString(),
          }
          events.push(event)

          // Emit debug event for removals
          this.emitDebugEvent('removed', `[${source.display_name}] ${result.itemsRemoved} item(s) removed from ${library.libraryName}`)

          console.log(`[LiveMonitoring] Detected ${result.itemsRemoved} removed items in ${library.libraryName}`)
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        // Detect connection-level failures (server down, network error)
        if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT') || msg.includes('ENOTFOUND')) {
          console.warn(`[LiveMonitoring] ${source.display_name} unreachable, skipping remaining libraries (${msg})`)
          sourceUnreachable = true
        } else {
          console.error(`[LiveMonitoring] Error checking library ${library.libraryId}:`, error)
        }
      }
    }

    // Create batched notification for polling changes
    if (events.length > 0) {
      const totalAdded = events.filter(e => e.changeType === 'added').reduce((sum, e) => sum + e.itemCount, 0)
      const totalRemoved = events.filter(e => e.changeType === 'removed').reduce((sum, e) => sum + e.itemCount, 0)
      const totalUpdated = events.filter(e => e.changeType === 'updated').reduce((sum, e) => sum + e.itemCount, 0)
      const parts: string[] = []
      if (totalAdded > 0) parts.push(`${totalAdded} added`)
      if (totalUpdated > 0) parts.push(`${totalUpdated} updated`)
      if (totalRemoved > 0) parts.push(`${totalRemoved} removed`)
      try {
        getDatabase().createNotification({
          type: 'source_change',
          title: 'Library updated',
          message: `${source.display_name}: ${parts.join(', ')}`,
          sourceId,
          sourceName: source.display_name,
          itemCount: totalAdded + totalUpdated + totalRemoved,
        })
        emitNotificationCreated()
      } catch (error) {
        getLoggingService().warn('[LiveMonitoring]', `Library-change notification could not be created for ${source.display_name}:`, error)
      }
    }

    // Emit library:updated for each event type so Dashboard/MediaBrowser refresh
    if (events.length > 0) {
      const libraryTypes = new Set(
        enabledLibraries
          .filter(l => events.some(e => e.libraryId === l.libraryId))
          .map(l => l.libraryType)
      )
      if (libraryTypes.has('movie') || libraryTypes.has('show')) {
        emitLibraryUpdated({ type: 'media' })
      }
      if (libraryTypes.has('music')) {
        emitLibraryUpdated({ type: 'music' })
      }
      // Fallback: if we can't determine type, emit media
      if (!libraryTypes.has('movie') && !libraryTypes.has('show') && !libraryTypes.has('music')) {
        emitLibraryUpdated({ type: 'media' })
      }
    }

    // Notify renderer of source check completion
    this.sendToRenderer('monitoring:sourceChecked', {
      sourceId,
      hasChanges: events.length > 0,
    })

    this.notifyQualityUpgrades(sourceId, source.display_name, events, scanStartedAt)

    // Check wishlist for auto-completion after items were added or updated
    if (events.some((e) => e.changeType === 'added' || e.changeType === 'updated' || e.changeType === 'mixed')) {
      await getWishlistCompletionService().checkAndComplete().catch((err) => {
        console.error('[LiveMonitoring] Wishlist completion check failed:', getErrorMessage(err))
      })
    }

    // Auto-analyze affected series/collections after changes detected
    if (events.length > 0) {
      await this.autoAnalyzeCompleteness(sourceId, events)
    }

    return events
  }

  /**
   * Check if monitoring should pause (during manual scan)
   */
  private shouldPause(): boolean {
    if (!this.config.pauseDuringManualScan) return false

    const sourceManager = getSourceManager()
    return sourceManager.isManualScanInProgress()
  }

  /**
   * Send status update to renderer
   */
  private sendStatusUpdate(): void {
    this.sendToRenderer('monitoring:statusChanged', {
      isActive: this.isActive,
      lastCheck: this.lastCheckTimes.size > 0
        ? Array.from(this.lastCheckTimes.values()).sort((a, b) => b.getTime() - a.getTime())[0]?.toISOString()
        : undefined,
    })
    // Also send to the debug panel's expected channel
    this.sendToRenderer('monitoring:status', { isActive: this.isActive })
    // Emit info event about status change
    this.emitDebugEvent('info', this.isActive ? 'Monitoring started' : 'Monitoring stopped')
  }

  /**
   * Send event to renderer process
   */
  /**
   * Lightweight check: compare Plex music library item count against DB track count.
   * Returns true if counts differ (scan needed), false if unchanged.
   */
  private async musicLibraryHasChanges(sourceId: string, libraryId: string, sourceType: ProviderType): Promise<boolean> {
    const db = getDatabase()
    const dbTrackCount = db.countMusicTracks({ sourceId })

    // For Plex, query the library section to get total track count
    if (sourceType === 'plex') {
      const provider = await getSourceManager().getConnectedProvider(sourceId)
      if (!(provider instanceof PlexProvider)) throw new Error(`Plex provider is unavailable for source ${sourceId}`)

      const plexTrackCount = await provider.getMusicTrackCount(libraryId)
      if (plexTrackCount !== dbTrackCount) {
        console.log(`[LiveMonitoring] Music library track count changed: Plex=${plexTrackCount}, DB=${dbTrackCount}`)
        return true
      }
      return false
    }

    // For other providers, always scan (no lightweight check available)
    return true
  }

  /**
   * Scan a music library using the provider-specific music scanning method.
   * Routes to the correct scan method based on provider type.
   */
  private async scanMusicLibrary(sourceId: string, libraryId: string, sourceType: ProviderType): Promise<ScanResult> {
    return getSourceManager().withSourceScan(sourceId, async provider => {
      if (provider.providerType !== sourceType) throw new Error('Media source changed before music scan')
      return scanProviderMusic(provider, libraryId)
    })
  }

  /**
   * Auto-analyze completeness for series/collections/music affected by live monitoring changes.
   * For 'show' libraries: analyzes only the specific series that changed (requires TMDB).
   * For 'movie' libraries: queues a scoped collection-completeness task (requires TMDB).
   * For 'music' libraries: runs music quality analysis.
   */
  private async autoAnalyzeCompleteness(sourceId: string, events: SourceChangeEvent[]): Promise<void> {
    const db = getDatabase()
    const tmdbApiKey = await db.getSetting(SETTING_KEYS.tmdb_api_key)

    const libraries = db.getSourceLibraries(sourceId) as Array<{
      libraryId: string; libraryName: string; libraryType: string; isEnabled: boolean
    }>
    const libraryMap = new Map(libraries.map(l => [l.libraryId, l]))

    for (const event of events) {
      if (!event.libraryId) continue
      const lib = libraryMap.get(event.libraryId)
      if (!lib) continue

      if (lib.libraryType === 'show' && tmdbApiKey) {
        this.analyzeAffectedSeries(sourceId, lib.libraryId, lib.libraryName)
      } else if (lib.libraryType === 'movie' && tmdbApiKey) {
        getTaskQueueService().addTask({
          type: 'collection-completeness',
          label: `Collection completeness: ${lib.libraryName}`,
          sourceId,
          libraryId: lib.libraryId,
        })
      } else if (lib.libraryType === 'music') {
        this.autoRunMusicQualityAnalysis(sourceId, lib.libraryName)
      }
    }
  }

  /**
   * Run music quality analysis after live monitoring detects music library changes.
   */
  private autoRunMusicQualityAnalysis(sourceId: string, libraryName: string): void {
    const doAnalysis = async () => {
      const db = getDatabase()
      console.log(`[LiveMonitoring] Auto-analyzing music quality for ${libraryName}...`)
      await analyzeAlbumQuality(db, sourceId)

      // Sync completeness — remove newly-owned items from missing lists (no API calls)
      const artistsSynced = db.syncArtistCompletenessAfterScan(sourceId)
      const albumsSynced = db.syncAlbumCompletenessAfterScan(sourceId)
      if (artistsSynced > 0 || albumsSynced > 0) {
        console.log(`[LiveMonitoring] Updated completeness for ${artistsSynced} artists, ${albumsSynced} albums in ${libraryName}`)
      }

      console.log(`[LiveMonitoring] Music quality analysis complete for ${libraryName}`)
      emitLibraryUpdated({ type: 'music' })
    }

    doAnalysis().catch(err => {
      console.error('[LiveMonitoring] Auto music quality analysis failed:', getErrorMessage(err))
    })
  }

  /**
   * Analyze only series whose episode counts changed.
   * Removes completeness records for series with no remaining episodes.
   */
  private analyzeAffectedSeries(sourceId: string, libraryId: string, libraryName: string): void {
    const doAnalysis = async () => {
      const db = getDatabase()
      const service = getSeriesCompletenessService()

      // Get distinct series in this library from media_items
      const episodes = db.getMediaItems({ type: 'episode' as const, sourceId, libraryId }) as Array<{ series_title?: string; series_identity_key?: string | null }>
      const currentSeries = new Map<string, { title: string; count: number }>()
      for (const ep of episodes) {
        const identityKey = ep.series_identity_key
        if (!identityKey) throw new Error('Episode is missing its canonical series identity key')
        const series = currentSeries.get(identityKey)
        currentSeries.set(identityKey, { title: ep.series_title || identityKey, count: (series?.count || 0) + 1 })
      }

      // Get existing completeness records for this library
      const existing = db.getAllSeriesCompleteness(sourceId, libraryId)
      const existingMap = new Map<string, { owned_episodes: number }>(
        existing.filter(sc => sc.series_identity_key).map(sc => [sc.series_identity_key!, { owned_episodes: sc.owned_episodes }])
      )

      // Find affected series
      const affectedSeries: Array<{ identityKey: string; title: string }> = []
      for (const [identityKey, { title, count }] of currentSeries) {
        const record = existingMap.get(identityKey)
        if (!record || record.owned_episodes !== count) {
          affectedSeries.push({ identityKey, title })
        }
      }

      // Removed series — delete completeness records
      for (const sc of existing) {
        if (sc.series_identity_key && !currentSeries.has(sc.series_identity_key) && sc.id) {
          db.deleteSeriesCompleteness(sc.id)
          console.log(`[LiveMonitoring] Removed completeness for deleted series: ${sc.series_title}`)
        }
      }

      if (affectedSeries.length === 0) {
        console.log(`[LiveMonitoring] No series changes detected in ${libraryName}`)
        return
      }

      console.log(`[LiveMonitoring] Analyzing ${affectedSeries.length} affected series in ${libraryName}: ${affectedSeries.map(series => series.title).join(', ')}`)

      const tmdb = getTMDBService()
      await tmdb.initialize()

      for (const { identityKey, title } of affectedSeries) {
        try {
          await service.analyzeSeries(identityKey, sourceId, libraryId)
          console.log(`[LiveMonitoring] Completed series analysis: ${title}`)
        } catch (err) {
          console.error(`[LiveMonitoring] Failed to analyze series "${title}":`, getErrorMessage(err))
        }
      }

      // Emit library updated so dashboard refreshes
      emitLibraryUpdated({ type: 'media' })
    }

    doAnalysis().catch(err => {
      console.error('[LiveMonitoring] Auto-analyze affected series failed:', getErrorMessage(err))
    })
  }

  private sendToRenderer(channel: string, data: unknown): void {
    safeSend(this.mainWindow, channel, data)
  }

  /**
   * Emit a debug event to the monitoring panel
   */
  private emitDebugEvent(type: 'poll' | 'added' | 'removed' | 'error' | 'info', message: string): void {
    this.sendToRenderer('monitoring:event', { type, message })
  }

  /**
   * Get current monitoring status
   */
  getStatus(): { isActive: boolean } {
    return { isActive: this.isActive }
  }

  /**
   * Force check a specific source immediately
   */
  async forceCheck(sourceId: string): Promise<SourceChangeEvent[]> {
    if (this.shouldPause()) {
      console.log(`[LiveMonitoring] Manual scan in progress, cannot force check`)
      return []
    }

    console.log(`[LiveMonitoring] Force checking ${sourceId}...`)
    return this.checkSource(sourceId)
  }

  /**
   * Add a new source to monitoring (when source is added)
   */
  addSource(sourceId: string, sourceType: ProviderType, connectionConfig: string): void {
    if (!this.isActive) return

    void this.startMonitoringSource(sourceId, sourceType, connectionConfig).catch(error => console.error(`[LiveMonitoring] Failed to add source ${sourceId}:`, error))
  }

  /**
   * Remove a source from monitoring (when source is removed)
   */
  removeSource(sourceId: string): void {
    this.monitoringGenerations.delete(sourceId)
    console.log(`[LiveMonitoring] Removing source ${sourceId} from monitoring`)

    // Stop polling timer
    const timer = this.pollingTimers.get(sourceId)
    if (timer) {
      clearTimeout(timer)
      this.pollingTimers.delete(sourceId)
    }

    // Stop file watcher (fire-and-forget with error logging)
    const watcher = this.fileWatchers.get(sourceId)
    if (watcher) {
      this.fileWatchers.delete(sourceId) // Remove from map first to prevent double-close
      watcher.close().catch((err) => {
        console.error(`[LiveMonitoring] Error closing watcher for removed source ${sourceId}:`, err)
      })
    }

    // Clear debounce timer
    const debounce = this.fileChangeDebounce.get(sourceId)
    if (debounce) {
      clearTimeout(debounce)
      this.fileChangeDebounce.delete(sourceId)
    }

    // Clear pending changes and check times
    this.pendingFileChanges.delete(sourceId)
    this.lastCheckTimes.delete(sourceId)
  }
}

// ==========================================================================
// Singleton Export
// ==========================================================================

let liveMonitoringService: LiveMonitoringService | null = null

export function getLiveMonitoringService(): LiveMonitoringService {
  if (!liveMonitoringService) {
    liveMonitoringService = new LiveMonitoringService()
  }
  return liveMonitoringService
}
