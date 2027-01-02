
/**
 * SourceManager Service
 *
 * Central service for managing media sources (Plex, Jellyfin, Emby, Kodi).
 * Handles source CRUD operations, provider lifecycle, and aggregated scanning.
 */

import { getDatabase } from '../database/getDatabase'
import { MediaPathAuthorization } from './MediaPathAuthorization'
import { resolveSourceId } from '../providers/utils/SourceIdentity'
import { sourceMutations } from './utils/sourceMutationGate'
import { getLiveMonitoringService } from './LiveMonitoringService'
import { getTaskQueueService } from './TaskQueueService'
import { getLoggingService } from './LoggingService'
import { emitNotificationCreated } from '../ipc/utils/notificationEmitter'
import { emitLibraryUpdated } from '../ipc/utils/libraryEvents'
import { app } from 'electron'
import * as path from 'node:path'
import * as fs from 'fs/promises'
import { createProvider, getSupportedProviders } from '../providers/ProviderFactory'
import { PlexProvider } from '../providers/plex/PlexProvider'
import type {
  MediaProvider,
  ProviderType,
  SourceConfig,
  ConnectionTestResult,
  ScanResult,
  ProgressCallback,
  ServerInstance,
  MediaLibrary,
} from '../providers/base/MediaProvider'
import type { MediaSource } from '../types/database'

// Progress callback that includes source information
export type AggregateProgressCallback = (
  sourceId: string,
  sourceName: string,
  progress: {
    current: number
    total: number
    phase: 'fetching' | 'processing' | 'analyzing' | 'saving'
    currentItem?: string
    percentage: number
  }
) => void

export interface SourceLibrary extends MediaLibrary {
  isEnabled: boolean
  lastScanAt: string | null
  itemsScanned: number
  upgradeMinTier: string | null
}

export class SourceManager {
  private providers: Map<string, MediaProvider> = new Map()
  private readonly activeSourceOperations = new Map<string, number>()
  private readonly scanningSources = new Set<string>()
  private manualScanSource: string | undefined
  private initPromise: Promise<void> | null = null
  private scanCancelled: boolean = false
  private isScanning: boolean = false
  private getLibrariesPromises: Map<string, Promise<SourceLibrary[]>> = new Map()
  private pendingConnections = new Map<string, Promise<void>>()

  constructor() {
    // Initialize will be called explicitly
  }

  /**
   * Check if a scan is currently in progress
   */
  isScanInProgress(): boolean {
    return this.isScanning
  }

  /**
   * Check if a manual scan is in progress
   * Used by LiveMonitoringService to pause during manual scans
   */
  isManualScanInProgress(): boolean {
    return this.isScanning
  }

  /**
   * Check if scan has been cancelled
   */
  isScanCancelled(): boolean {
    return this.scanCancelled
  }

  /**
   * Stop the current scan
   */
  stopScan(): void {
    if (!this.isScanning) return
    console.log('[SourceManager] Stopping scan...')
    this.scanCancelled = true
    if (this.manualScanSource) {
      const provider = this.providers.get(this.manualScanSource)
      provider?.cancelScan?.()
    }
  }

  cancelMusicScan(sourceId: string): void {
    const provider = this.providers.get(sourceId)
    provider?.cancelMusicScan?.()
    provider?.cancelScan?.()
  }

  /**
   * Initialize the source manager - loads all sources from database
   */
  async initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.loadSources()
    }
    return this.initPromise
  }

  private async loadSources(): Promise<void> {
    const db = getDatabase()
    const sources = await db.getMediaSources()
    const unavailableSources: Array<{ name: string; type: string }> = []
    await Promise.all(sources.map((source: MediaSource) => this.loadSingleSource(source, db, unavailableSources)))

    console.log(`[SourceManager] Initialized with ${this.providers.size} providers`)

    void Promise.allSettled(this.pendingConnections.values()).then(() => {
      // Create notifications for unavailable sources after all restoration attempts settle.
      if (unavailableSources.length > 0) {
        const names = unavailableSources.map(s => s.name).join(', ')
        console.warn(`[SourceManager] Unavailable sources at startup: ${names}`)
        try {
          db.createNotification({
            type: 'error',
            title: 'Media source unavailable',
            message: unavailableSources.length === 1
              ? `"${unavailableSources[0].name}" could not be reached at startup. Please check the connection.`
              : `${unavailableSources.length} sources could not be reached at startup: ${names}. Please check their connections.`,
          })
          emitNotificationCreated()
        } catch (err) {
          console.warn('[SourceManager] Could not create notification for unavailable sources:', err)
        }
      }
    })
  }

  private async loadSingleSource(
    source: MediaSource,
    db: ReturnType<typeof getDatabase>,
    unavailableSources: Array<{ name: string; type: string }>
  ): Promise<void> {
    try {
      const connectionConfig = JSON.parse(source.connection_config)
      const config: SourceConfig = {
        sourceId: source.source_id,
        sourceType: source.source_type,
        displayName: source.display_name,
        connectionConfig,
        isEnabled: source.is_enabled,
      }

      const provider = createProvider(source.source_type, config)
      this.providers.set(source.source_id, provider)

      // For Plex providers with saved serverId, restore server selection with timeout
      if (source.source_type === 'plex' && connectionConfig.serverId && connectionConfig.token) {
        const plexProvider = provider as PlexProvider
        let pending!: Promise<void>
        pending = (async () => {
          try {
            // Network timeout aborts selection itself; a timed-out startup cannot
            // later publish a server or write stale source configuration.
            const restored = await plexProvider.selectServer(connectionConfig.serverId, AbortSignal.timeout(5000))
            if (this.providers.get(source.source_id) !== provider || this.pendingConnections.get(source.source_id) !== pending) return
            if (!restored) {
              if (source.is_enabled) unavailableSources.push({ name: source.display_name, type: source.source_type })
            } else if (source.is_enabled) {
              try {
                await this.refreshPlexLibraryPaths(plexProvider, source.source_id, db, () =>
                  this.providers.get(source.source_id) === provider && this.pendingConnections.get(source.source_id) === pending)
              } catch (error) {
                const persistedSource = await db.getMediaSourceById(source.source_id)
                if (persistedSource?.is_enabled && this.providers.get(source.source_id) === provider &&
                    this.pendingConnections.get(source.source_id) === pending &&
                    JSON.parse(persistedSource.connection_config).serverId === connectionConfig.serverId) {
                  const persistedConfig = JSON.parse(persistedSource.connection_config) as Record<string, unknown>
                  delete persistedConfig.plexLibraryPaths
                  await db.upsertMediaSource({
                    ...persistedSource,
                    connection_config: JSON.stringify(persistedConfig),
                  })
                }
                getLoggingService().warn('[SourceManager]', `Could not refresh Plex library paths for ${source.display_name}:`, error)
              }
            }
          } catch (error) {
            console.warn(`[SourceManager] Could not restore server for ${source.display_name}:`, error)
            if (source.is_enabled && this.providers.get(source.source_id) === provider &&
                this.pendingConnections.get(source.source_id) === pending) {
              unavailableSources.push({ name: source.display_name, type: source.source_type })
            }
          }
        })()
        this.pendingConnections.set(source.source_id, pending)
        void pending.finally(() => {
          if (this.pendingConnections.get(source.source_id) === pending) this.pendingConnections.delete(source.source_id)
          if (this.providers.get(source.source_id) === provider) {
            emitLibraryUpdated({ type: 'libraryToggle', sourceId: source.source_id })
          }
        })
      }

      console.log(`[SourceManager] Loaded provider: ${source.display_name} (${source.source_type})`)
    } catch (error) {
      console.error(`[SourceManager] Failed to load provider ${source.source_id}:`, error)
    }
  }

  // ============================================================================
  // SOURCE CRUD
  // ============================================================================

  /**
   * Add a new media source
   */
  async addSource(config: SourceConfig, authenticatedProvider?: MediaProvider): Promise<MediaSource> {
    const sourceId = resolveSourceId(config.sourceType, config.sourceId)
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      if (this.providers.has(sourceId) || await db.getMediaSourceById(sourceId)) {
        throw new Error(`Source already exists: ${sourceId}`)
      }
      if (authenticatedProvider && (authenticatedProvider.sourceId !== sourceId || authenticatedProvider.providerType !== config.sourceType)) {
        throw new Error('Authenticated provider does not match source identity')
      }

      // Create the provider instance
      const provider = authenticatedProvider ?? createProvider(config.sourceType, {
        ...config,
        sourceId,
      })

      // Store in database
      const sourceRecord: Omit<MediaSource, 'id' | 'created_at' | 'updated_at'> = {
        source_id: sourceId,
        source_type: config.sourceType,
        display_name: config.displayName,
        connection_config: JSON.stringify(config.connectionConfig),
        is_enabled: config.isEnabled !== false,
      }

      await db.upsertMediaSource(sourceRecord)

      // Add to active providers
      await this.installProvider(sourceId, provider)

      // Return the full source record
      const source = await db.getMediaSourceById(sourceId)
      if (!source) {
        throw new Error('Failed to retrieve created source')
      }

      console.log(`[SourceManager] Added source: ${config.displayName} (${sourceId})`)
      try {
        db.createNotification({ type: 'info', title: 'Source added', message: `${config.displayName} (${config.sourceType})`, sourceId, sourceName: config.displayName })
        emitNotificationCreated()
      } catch (error) {
        getLoggingService().warn('[SourceManager]', `Source ${config.displayName} was added, but its notification could not be created:`, error)
      }
      return source
    })
  }

  /**
   * Update an existing media source
   */
  async updateSource(sourceId: string, updates: Partial<SourceConfig>): Promise<void> {
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      const existing = await db.getMediaSourceById(sourceId)

      if (!existing) {
        throw new Error(`Source not found: ${sourceId}`)
      }

      const updatedSource: Omit<MediaSource, 'id' | 'created_at' | 'updated_at'> = {
        ...existing,
        source_id: sourceId,
        source_type: updates.sourceType || existing.source_type,
        display_name: updates.displayName || existing.display_name,
        connection_config: updates.connectionConfig
          ? JSON.stringify(updates.connectionConfig)
          : existing.connection_config,
        is_enabled: updates.isEnabled !== undefined ? updates.isEnabled : existing.is_enabled,
      }

      const oldConfig = existing.source_type === 'local' ? JSON.parse(existing.connection_config) : {}
      const newConfig = updatedSource.source_type === 'local' ? JSON.parse(updatedSource.connection_config) : {}
      MediaPathAuthorization.assertSingleLocalFileScopeUnchanged(oldConfig, newConfig)

      // Construct the replacement before persistence so invalid configuration
      // cannot leave the database and active provider describing different sources.
      const replacement = updates.connectionConfig || updatedSource.source_type !== existing.source_type || !this.providers.has(sourceId)
        ? createProvider(updatedSource.source_type, {
          sourceId,
          sourceType: updatedSource.source_type,
          displayName: updatedSource.display_name,
          connectionConfig: JSON.parse(updatedSource.connection_config),
          isEnabled: updatedSource.is_enabled,
        })
        : undefined

      if (replacement?.providerType === 'plex') {
        const config = JSON.parse(updatedSource.connection_config)
        if (config.serverId && config.token && !await replacement.selectServer?.(config.serverId)) {
          throw new Error('Could not restore selected Plex server for updated source')
        }
      }
      await db.upsertMediaSource(updatedSource)
      if (replacement) await this.installProvider(sourceId, replacement)
      if (replacement || updatedSource.is_enabled !== existing.is_enabled) {
        const monitoring = getLiveMonitoringService()
        monitoring.removeSource(sourceId)
        if (updatedSource.is_enabled) monitoring.addSource(sourceId, updatedSource.source_type, updatedSource.connection_config)
      }

      console.log(`[SourceManager] Updated source: ${sourceId}`)
    })
  }

  /**
   * Remove a media source and all its data
   */
  async removeSource(sourceId: string): Promise<void> {
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)
      const sourceName = source?.display_name || sourceId

      // Cancel queued tasks before deleting their source. The mutation gate
      // prevents new applicable tasks or scans from starting.
      getTaskQueueService().removeTasksForSource(sourceId)

      // Preserve the active provider and monitoring until deletion is durable.
      await db.deleteMediaSource(sourceId)
      getLiveMonitoringService().removeSource(sourceId)
      const retired = this.providers.get(sourceId)
      this.providers.delete(sourceId)
      this.getLibrariesPromises.delete(sourceId)
      if (retired) await this.retireProvider(retired)

      // 5. Clean up cached artwork files
      await this.cleanupArtworkCache(sourceId)

      try {
        db.createNotification({ type: 'info', title: 'Source removed', message: sourceName })
        emitNotificationCreated()
      } catch (error) {
        getLoggingService().warn('[SourceManager]', `Source ${sourceName} was removed, but its notification could not be created:`, error)
      }
      console.log(`[SourceManager] Removed source: ${sourceId}`)
    })
  }

  /**
   * Clean up cached artwork files for a deleted source
   */
  private async cleanupArtworkCache(sourceId: string): Promise<void> {
    const root = path.resolve(app.getPath('userData'), 'artwork')
    const artworkPath = path.resolve(root, sourceId)
    if (path.dirname(artworkPath) !== root || /[\\/]/.test(sourceId)) {
      console.error('[SourceManager] Refusing artwork cleanup outside the source directory')
      return
    }
    try {
      await fs.rm(artworkPath, { recursive: true, force: true })
      console.log(`[SourceManager] Cleaned up artwork cache for ${sourceId}`)
    } catch (error) {
      console.warn(`[SourceManager] Failed to clean artwork cache for ${sourceId}:`, error)
    }
  }

  /**
   * Get all configured sources
   */
  async getSources(type?: ProviderType): Promise<MediaSource[]> {
    await this.initialize()

    const db = getDatabase()
    return await db.getMediaSources(type)
  }

  /**
   * Get a specific source by ID
   */
  async getSource(sourceId: string): Promise<MediaSource | null> {
    await this.initialize()

    const db = getDatabase()
    return await db.getMediaSourceById(sourceId)
  }

  /**
   * Get enabled sources only
   */
  async getEnabledSources(): Promise<MediaSource[]> {
    await this.initialize()

    const db = getDatabase()
    return db.getEnabledMediaSources()
  }

  /**
   * Toggle source enabled status
   */
  async toggleSource(sourceId: string, enabled: boolean): Promise<void> {
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)
      if (!source) throw new Error(`Source not found: ${sourceId}`)
      await db.toggleMediaSource(sourceId, enabled)
      const monitoring = getLiveMonitoringService()
      monitoring.removeSource(sourceId)
      if (enabled) monitoring.addSource(sourceId, source.source_type, source.connection_config)
    })
  }

  // ============================================================================
  // PROVIDER MANAGEMENT
  // ============================================================================

  /**
   * Get a provider instance by source ID
   */
  getProvider(sourceId: string): MediaProvider | undefined {
    return this.providers.get(sourceId)
  }

  async getConnectedProvider(sourceId: string): Promise<MediaProvider | undefined> {
    await this.initialize()
    const pending = this.pendingConnections.get(sourceId)
    if (pending) await pending
    return this.providers.get(sourceId)
  }

  /**
   * Get Plex provider (typed version)
   */
  async getPlexProvider(sourceId: string): Promise<PlexProvider | undefined> {
    const provider = await this.getConnectedProvider(sourceId)
    if (provider?.providerType === 'plex') {
      return provider as PlexProvider
    }
    return undefined
  }

  /**
   * Test connection for a source
   */
  async testConnection(sourceId: string): Promise<ConnectionTestResult> {
    await this.initialize()
    await this.pendingConnections.get(sourceId)
    const provider = this.providers.get(sourceId)
    if (!provider) return { success: false, error: `Source not found: ${sourceId}` }

    // A password-based authentication may persist new credentials and replace
    // the provider. Keep that entire path exclusive.
    try {
      if (provider.providerType === 'jellyfin' || provider.providerType === 'emby') {
        return await this.withSourceMutation(sourceId, async () => {
          const current = this.providers.get(sourceId)
          if (!current) throw new Error(`Source not found: ${sourceId}`)
          return this.testProviderConnection(sourceId, current)
        })
      }
      return await this.withSourceOperation(sourceId, current => this.testProviderConnection(sourceId, current))
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async testProviderConnection(sourceId: string, provider: MediaProvider): Promise<ConnectionTestResult> {

    // For Plex sources, check if a server is selected before testing connection
    if (provider.providerType === 'plex') {
      const plexProvider = provider as PlexProvider
      if (!plexProvider.hasSelectedServer()) {
        return { success: false, error: 'No server selected - please complete setup' }
      }
    }

    const db = getDatabase()

    // For Jellyfin/Emby: authenticate with credentials if no access token
    if (provider.providerType === 'jellyfin' || provider.providerType === 'emby') {
      const authResult = await this.authenticateJellyfinEmbyIfNeeded(sourceId, provider, db)
      if (authResult) return authResult // Returns error result if auth failed
    }

    // Run the actual connection test
    const currentProvider = this.providers.get(sourceId) || provider
    const startTime = Date.now()
    const result = await currentProvider.testConnection()
    const elapsed = Date.now() - startTime

    if (result.success) {
      await db.updateSourceConnectionTime(sourceId)
      getLoggingService().verbose('[SourceManager]', `Connection test passed for ${currentProvider.providerType} source in ${elapsed}ms`, result.serverVersion ? `Server version: ${result.serverVersion}` : undefined)
    } else {
      getLoggingService().verbose('[SourceManager]', `Connection test failed for ${currentProvider.providerType} source in ${elapsed}ms`, result.error || undefined)
    }

    return result
  }

  /**
   * Authenticate Jellyfin/Emby with username/password if no access token exists.
   * Returns a ConnectionTestResult on failure, or null if auth succeeded or wasn't needed.
   */
  private async authenticateJellyfinEmbyIfNeeded(
    sourceId: string,
    provider: MediaProvider,
    db: ReturnType<typeof getDatabase>,
  ): Promise<ConnectionTestResult | null> {
    const source = await db.getMediaSourceById(sourceId)
    if (!source) return null

    try {
      const config = JSON.parse(source.connection_config)
      if (!config.username || !config.password || config.accessToken) return null

      console.log(`[SourceManager] Authenticating ${provider.providerType} with username/password`)

      const candidate = createProvider(source.source_type, {
        sourceId,
        sourceType: source.source_type,
        displayName: source.display_name,
        connectionConfig: config,
        isEnabled: source.is_enabled,
      })
      const authResult = await candidate.authenticate({
        serverUrl: config.serverUrl,
        username: config.username,
        password: config.password,
      })

      if (!authResult.success || !authResult.token) {
        return { success: false, error: authResult.error || 'Authentication failed' }
      }

      // Save token and remove password from stored config
      const updatedConfig = {
        ...config,
        accessToken: authResult.token,
        userId: authResult.userId,
        password: undefined,
      }

      await db.upsertMediaSource({
        ...source,
        source_id: sourceId,
        source_type: source.source_type,
        display_name: source.display_name,
        connection_config: JSON.stringify(updatedConfig),
        is_enabled: source.is_enabled,
      })

      // Authentication initialized the candidate; publish only after persistence.
      await this.installProvider(sourceId, candidate)

      console.log(`[SourceManager] ${provider.providerType} authenticated and credentials saved`)
      return null // Auth succeeded
    } catch (err: unknown) {
      console.error(`[SourceManager] Error during ${provider.providerType} authentication:`, err)
      return { success: false, error: err instanceof Error ? err.message : 'Authentication error' }
    }
  }

  // ============================================================================
  // PLEX-SPECIFIC AUTHENTICATION
  // ============================================================================

  /**
   * Start Plex OAuth flow
   */
  async plexStartAuth(): Promise<{ pinId: number; code: string; authUrl: string }> {
    // Create a temporary provider for auth
    const tempProvider = new PlexProvider({
      sourceId: 'temp-auth',
      sourceType: 'plex',
      displayName: 'Temp Auth',
      connectionConfig: {},
    })

    const pin = await tempProvider.requestAuthPin()
    const authUrl = tempProvider.getAuthUrl(pin.id, pin.code)

    return {
      pinId: pin.id,
      code: pin.code,
      authUrl,
    }
  }

  /**
   * Complete Plex OAuth flow
   */
  async plexCompleteAuth(pinId: number): Promise<string | null> {
    const tempProvider = new PlexProvider({
      sourceId: 'temp-auth',
      sourceType: 'plex',
      displayName: 'Temp Auth',
      connectionConfig: {},
    })

    return tempProvider.checkAuthPin(pinId)
  }

  /**
   * Authenticate with Plex token and get servers
   */
  async plexAuthenticateAndDiscover(
    token: string,
    displayName: string
  ): Promise<{ source: MediaSource; servers: ServerInstance[] }> {
    // Create provider with token
    const config: SourceConfig = {
      sourceType: 'plex',
      displayName,
      connectionConfig: { token },
    }

    const provider = new PlexProvider(config) as PlexProvider
    const authResult = await provider.authenticate({ token })

    if (!authResult.success) {
      throw new Error(authResult.error || 'Authentication failed')
    }

    // Discover servers
    const servers = await provider.discoverServers()

    // Add the source
    const source = await this.addSource({
      ...config,
      sourceId: provider.sourceId,
      connectionConfig: { token },
    }, provider)

    return { source, servers }
  }

  /**
   * Select a Plex server for a source
   */
  async plexSelectServer(
    sourceId: string,
    serverId: string
  ): Promise<{ success: boolean; libraries?: MediaLibrary[] }> {
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)
      if (!source || source.source_type !== 'plex') {
        throw new Error(`Plex source not found: ${sourceId}`)
      }
      const config = JSON.parse(source.connection_config)
      const candidate = createProvider('plex', {
        sourceId,
        sourceType: 'plex',
        displayName: source.display_name,
        connectionConfig: config,
        isEnabled: source.is_enabled,
      }) as PlexProvider
      let installed = false
      try {
        if (!await candidate.selectServer(serverId)) return { success: false }
        const server = candidate.getSelectedServer()
        if (!server || server.machineIdentifier !== serverId) throw new Error('Plex selection did not return the requested server')

        const { libraries, paths: libraryPaths, errors: pathErrors } = await candidate.getLibrariesWithPaths()
        for (const error of pathErrors) {
          getLoggingService().warn('[SourceManager]', `Could not load Plex library path for ${sourceId}:`, error)
        }
        const updatedConfig = {
          ...config,
          serverId: server.machineIdentifier,
          serverUrl: server.uri,
          plexLibraryPaths: libraryPaths,
        }
        await db.upsertMediaSource({
          ...source,
          display_name: server.name || source.display_name,
          connection_config: JSON.stringify(updatedConfig),
        })
        await this.installProvider(sourceId, candidate)
        installed = true
        const monitoring = getLiveMonitoringService()
        monitoring.removeSource(sourceId)
        if (source.is_enabled) monitoring.addSource(sourceId, 'plex', JSON.stringify(updatedConfig))
        return { success: true, libraries }
      } finally {
        if (!installed) await this.retireProvider(candidate)
      }
    })
  }

  private async refreshPlexLibraryPaths(
    provider: PlexProvider,
    sourceId: string,
    db: ReturnType<typeof getDatabase>,
    isCurrent: () => boolean = () => true
  ): Promise<void> {
    const { paths, errors } = await provider.getLibrariesWithPaths()
    for (const error of errors) {
      getLoggingService().warn('[SourceManager]', `Could not load Plex library path for ${sourceId}:`, error)
    }
    const source = await db.getMediaSourceById(sourceId)
    if (!source) throw new Error(`Plex source not found: ${sourceId}`)
    if (!source.is_enabled || !isCurrent()) return

    const config = JSON.parse(source.connection_config) as Record<string, unknown>
    const server = provider.getSelectedServer()
    const displayName = server?.name || source.display_name
    if (JSON.stringify(config.plexLibraryPaths) === JSON.stringify(paths) && displayName === source.display_name) return

    config.plexLibraryPaths = paths
    if (!isCurrent()) return
    await db.upsertMediaSource({ ...source, display_name: displayName, connection_config: JSON.stringify(config) })
  }

  /**
   * Get Plex servers for a source
   */
  async plexGetServers(sourceId: string): Promise<ServerInstance[]> {
    return this.withSourceOperation(sourceId, async provider => {
      if (provider.providerType !== 'plex') {
        throw new Error(`Plex source not found: ${sourceId}`)
      }

      if (!provider.discoverServers) {
        throw new Error('Provider does not support server discovery')
      }

      return provider.discoverServers()
    })
  }

  // ============================================================================
  // SCANNING
  // ============================================================================

  /** Invoke the provider with the inventory mode's exact timestamp semantics.
   * Targeted file scans intentionally do not use inventory checkpoints.
   */
  private async scanInventoryLibrary(
    provider: MediaProvider,
    sourceId: string,
    libraryId: string,
    mode: 'full' | 'incremental',
    onProgress?: ProgressCallback,
  ): Promise<ScanResult> {
    if (mode === 'full') return provider.scanLibrary(libraryId, { onProgress })
    const lastScanTime = getDatabase().getLibraryScanTime(sourceId, libraryId)
    // A missing checkpoint means the initial complete inventory.
    const sinceTimestamp = lastScanTime ? new Date(lastScanTime) : undefined
    return provider.scanLibrary(libraryId, { onProgress, sinceTimestamp })
  }

  /** A successful, non-cancelled inventory is the only checkpoint owner. */
  private async recordInventoryScan(
    sourceId: string,
    library: MediaLibrary | undefined,
    result: ScanResult,
    manual: boolean,
  ): Promise<void> {
    if (!library || !result.success || result.cancelled || (manual && this.scanCancelled)) return
    await getDatabase().updateLibraryScanTime(sourceId, library.id, library.name, library.type, result.itemsScanned)
  }

  /**
   * Scan a library for a specific source
   * Updates the library scan timestamp after successful scan
   */
  async scanLibrary(
    sourceId: string,
    libraryId: string,
    onProgress?: ProgressCallback
  ): Promise<ScanResult> {
    return this.withSourceScan(sourceId, async provider => {
      if (this.isScanning) throw new Error('A manual scan is already in progress')

      // Set scanning state
      this.isScanning = true
      this.manualScanSource = sourceId
      this.scanCancelled = false

      try {
        // Get library info for timestamp recording
        const libraries = await provider.getLibraries()
        const library = libraries.find(lib => lib.id === libraryId)

        // Wrap progress callback to check for cancellation
        const wrappedProgress: ProgressCallback = (progress) => {
          if (this.scanCancelled) {
            throw new Error('Scan cancelled by user')
          }
          onProgress?.(progress)
        }

        if (this.scanCancelled) throw new Error('Scan cancelled by user')
        console.log(`[SourceManager] Starting scan: provider=${provider.providerType}, sourceId=${sourceId}, libraryId=${libraryId}`)
        const result = await this.scanInventoryLibrary(provider, sourceId, libraryId, 'full', wrappedProgress)
        console.log(`[SourceManager] Scan result: itemsScanned=${result.itemsScanned}, itemsAdded=${result.itemsAdded}, itemsUpdated=${result.itemsUpdated}, itemsRemoved=${result.itemsRemoved}, success=${result.success}, errors=${result.errors.length}`)

        // Verbose scan summary
        const durationSec = (result.durationMs / 1000).toFixed(1)
        getLoggingService().verbose('[SourceManager]',
          `Scan complete: ${library?.name || libraryId} â€” ${result.itemsScanned} items (${result.itemsAdded} new, ${result.itemsUpdated} updated, ${result.itemsRemoved} removed) in ${durationSec}s`,
          result.errors.length > 0 ? `Errors: ${result.errors.join('; ')}` : undefined)

        // Check if cancelled
        if (this.scanCancelled) {
          return {
            success: false,
            cancelled: true,
            itemsScanned: result.itemsScanned,
            itemsAdded: result.itemsAdded,
            itemsUpdated: result.itemsUpdated,
            itemsRemoved: 0,
            errors: ['Scan cancelled by user'],
            durationMs: result.durationMs,
          }
        }

        await this.recordInventoryScan(sourceId, library, result, true)

        return result
      } finally {
        this.manualScanSource = undefined
        this.isScanning = false
        this.scanCancelled = false
      }
    })
  }

  /**
   * Scan all libraries across all enabled sources
   */
  async scanAllSources(onProgress?: AggregateProgressCallback): Promise<Map<string, ScanResult>> {
    await this.initialize()

    if (this.isScanning) throw new Error('A manual scan is already in progress')
    this.isScanning = true
    this.scanCancelled = false

    const results = new Map<string, ScanResult>()

    try {
      const enabledSources = await this.getEnabledSources()
      for (const source of enabledSources) {
        // Check for cancellation before each source
        if (this.scanCancelled) {
          console.log('[SourceManager] Scan cancelled by user')
          break
        }

        const provider = await this.getConnectedProvider(source.source_id)
        if (!provider) {
          console.warn(`[SourceManager] Provider not found for source: ${source.source_id}`)
          continue
        }

        // Skip Plex sources without a server selected
        if (provider.providerType === 'plex') {
          const plexProvider = provider as PlexProvider
          if (!plexProvider.hasSelectedServer()) {
            console.log(`[SourceManager] Skipping Plex source ${source.source_id} - no server selected`)
            continue
          }
        }

        try {
          await this.withSourceScan(source.source_id, async current => {
            if (current !== provider) throw new Error('Media source changed before scan')
            this.manualScanSource = source.source_id
            // Get libraries for this source
            const libraries = await provider.getLibraries()
            const db = getDatabase()

            for (const library of libraries) {
              // Check for cancellation before each library
              if (this.scanCancelled) {
                console.log('[SourceManager] Scan cancelled by user')
                break
              }

              // Music libraries are scanned separately via music:scanLibrary
              if (library.type === 'music') continue

              // Skip disabled libraries
              if (!db.isLibraryEnabled(source.source_id, library.id)) {
                console.log(`[SourceManager] Skipping disabled library: ${library.name}`)
                continue
              }

              getLoggingService().verbose('[SourceManager]', `Scanning library: ${library.name} (${library.type}) from ${source.display_name}`)

              const result = await this.scanInventoryLibrary(provider, source.source_id, library.id, 'full', progress => {
                if (this.scanCancelled) throw new Error('Scan cancelled by user')
                onProgress?.(source.source_id, source.display_name, progress)
              })

              const durationSec = (result.durationMs / 1000).toFixed(1)
              getLoggingService().verbose('[SourceManager]',
                `Scan complete: "${source.display_name}/${library.name}" â€” ${result.itemsScanned} items (${result.itemsAdded} new, ${result.itemsUpdated} updated, ${result.itemsRemoved} removed) in ${durationSec}s`,
                result.errors.length > 0 ? `Errors:\n${result.errors.join('\n')}` : undefined)

              results.set(`${source.source_id}:${library.id}`, result)
              await this.recordInventoryScan(source.source_id, library, result, true)
            }
          })
        } catch (error) {
          // If cancelled, just break out
          if (this.scanCancelled) {
            break
          }
          console.error(`[SourceManager] Failed to scan source ${source.source_id}:`, error)
          results.set(source.source_id, {
            success: false,
            itemsScanned: 0,
            itemsAdded: 0,
            itemsUpdated: 0,
            itemsRemoved: 0,
            errors: [(error as Error).message],
            durationMs: 0,
          })
        }
      }

      return results
    } finally {
      this.manualScanSource = undefined
      this.isScanning = false
      this.scanCancelled = false
    }
  }

  // ============================================================================
  // INCREMENTAL SCANNING
  // ============================================================================

  /**
   * Perform an incremental scan of a library (only items added/modified since last scan)
   * Falls back to full scan if no previous scan timestamp exists
   */
  async scanLibraryIncremental(
    sourceId: string,
    libraryId: string,
    onProgress?: ProgressCallback
  ): Promise<ScanResult> {
    return this.withSourceScan(sourceId, async provider => {
      const libraries = await provider.getLibraries()
      const library = libraries.find(l => l.id === libraryId)
      const result = await this.scanInventoryLibrary(provider, sourceId, libraryId, 'incremental', onProgress)
      await this.recordInventoryScan(sourceId, library, result, false)

      return result
    })
  }

  /**
   * Scan specific files (for live monitoring when file changes detected)
   * Much faster than full or incremental scan
   */
  async scanTargetedFiles(
    sourceId: string,
    libraryId: string | null,
    filePaths: string[],
    onProgress?: (progress: Parameters<ProgressCallback>[0], libraryId: string) => void
  ): Promise<ScanResult> {
    return this.withSourceScan(sourceId, async provider => {
      let resolvedLibraryId = libraryId
      if (resolvedLibraryId === null) {
        if (filePaths.length !== 1) throw new Error('A library identity is required for a multi-file targeted scan')
        resolvedLibraryId = await MediaPathAuthorization.resolveTargetedLibraryId(
          getDatabase(), sourceId, filePaths[0], await provider.getLibraries(),
        )
      }
      console.log(`[SourceManager] Targeted scan of ${filePaths.length} files for ${sourceId}:${resolvedLibraryId}`)

      const actualLibraryId = resolvedLibraryId
      const result = await provider.scanLibrary(actualLibraryId, {
        onProgress: onProgress ? progress => onProgress(progress, actualLibraryId) : undefined,
        targetFiles: filePaths,
      })

      return result
    })
  }

  /**
   * Perform incremental scan of all libraries across all enabled sources
   * This is intended for quick refresh on app startup
   */
  async scanAllIncremental(
    onProgress?: AggregateProgressCallback
  ): Promise<Map<string, ScanResult>> {
    await this.initialize()

    const db = getDatabase()
    const enabledSources = await db.getEnabledMediaSources()
    const results = new Map<string, ScanResult>()

    console.log(`[SourceManager] Starting incremental scan of ${enabledSources.length} sources`)

    for (const source of enabledSources) {
      const provider = this.providers.get(source.source_id)
      if (!provider) continue

      try {
        await this.withSourceScan(source.source_id, async current => {
          if (current !== provider) throw new Error('Media source changed before scan')
          const libraries = await provider.getLibraries()

          for (const library of libraries) {
            // Skip music libraries
            if (library.type === 'music') continue

            // Skip disabled libraries
            if (!db.isLibraryEnabled(source.source_id, library.id)) {
              console.log(`[SourceManager] Skipping disabled library: ${source.display_name}/${library.name}`)
              continue
            }

            const result = await this.scanInventoryLibrary(
              provider, source.source_id, library.id, 'incremental',
              onProgress ? progress => onProgress(source.source_id, source.display_name, progress) : undefined,
            )
            await this.recordInventoryScan(source.source_id, library, result, false)

            results.set(`${source.source_id}:${library.id}`, result)
          }
        })
      } catch (error) {
        console.error(`[SourceManager] Incremental scan failed for ${source.source_id}:`, error)
      }
    }

    console.log(`[SourceManager] Incremental scan complete: ${results.size} libraries processed`)
    return results
  }

  /**
   * Get libraries for a source
   * Libraries are enriched with scan timestamps from the database
   */
  async getLibraries(sourceId: string): Promise<SourceLibrary[]> {
    return this.withSourceOperation(sourceId, async provider => {

      // For Plex sources, check if a server is selected before trying to get libraries
      if (provider.providerType === 'plex') {
        const plexProvider = provider as PlexProvider
        if (!plexProvider.hasSelectedServer()) {
          console.log(`[SourceManager] Plex source ${sourceId} has no server selected, returning empty libraries`)
          return []
        }
      }

      // Deduplicate concurrent calls for the same source
      const existing = this.getLibrariesPromises.get(sourceId)
      if (existing) {
        return existing
      }

      const promise = this.fetchLibraries(sourceId, provider)
      this.getLibrariesPromises.set(sourceId, promise)
      try {
        return await promise
      } finally {
        if (this.getLibrariesPromises.get(sourceId) === promise) this.getLibrariesPromises.delete(sourceId)
      }
    })
  }

  private async fetchLibraries(sourceId: string, provider: MediaProvider): Promise<SourceLibrary[]> {
    console.log(`[SourceManager] Getting libraries for ${sourceId} (${provider.providerType})`)
    const libraries = await provider.getLibraries()
    if (this.providers.get(sourceId) !== provider) throw new Error('Media source changed while loading libraries')

    // One authoritative database snapshot for both inventory and status.
    const stored = new Map(getDatabase().getSourceLibraries(sourceId).map(row => [row.libraryId, row]))
    return libraries.map(lib => {
      const state = stored.get(lib.id)
      return {
        ...lib,
        scannedAt: state?.lastScanAt || lib.scannedAt,
        itemCount: state?.lastScanAt ? state.itemsScanned : lib.itemCount,
        isEnabled: state ? state.isEnabled : true,
        lastScanAt: state?.lastScanAt || null,
        itemsScanned: state?.itemsScanned || 0,
        upgradeMinTier: state?.upgradeMinTier ?? null,
      }
    })
  }

  // ============================================================================
  // STATISTICS
  // ============================================================================

  /**
   * Get aggregated stats across all sources
   */
  async getAggregatedStats(): Promise<{
    totalSources: number
    enabledSources: number
    totalItems: number
    bySource: Array<{
      sourceId: string
      displayName: string
      sourceType: string
      itemCount: number
      lastScanAt?: string
    }>
  }> {
    await this.initialize()

    const db = getDatabase()
    return db.getAggregatedSourceStats()
  }

  // ============================================================================
  // UTILITY
  // ============================================================================


  /**
   * Get supported provider types
   */
  getSupportedProviders(): ProviderType[] {
    return getSupportedProviders()
  }

  /** Keep a source stable for the complete lifetime of a provider operation. */
  async withSourceOperation<T>(sourceId: string, operation: (provider: MediaProvider) => Promise<T>): Promise<T> {
    await this.initialize()
    await this.pendingConnections.get(sourceId)
    if (sourceMutations.has(sourceId)) throw new Error('Media source is being changed')
    const provider = this.providers.get(sourceId)
    if (!provider) throw new Error(`Source not found: ${sourceId}`)
    this.activeSourceOperations.set(sourceId, (this.activeSourceOperations.get(sourceId) ?? 0) + 1)
    try {
      return await operation(provider)
    } finally {
      const remaining = this.activeSourceOperations.get(sourceId)! - 1
      if (remaining === 0) this.activeSourceOperations.delete(sourceId)
      else this.activeSourceOperations.set(sourceId, remaining)
    }
  }

  /** A provider has mutable scan/cancellation state; permit only one scan at a time. */
  async withSourceScan<T>(sourceId: string, operation: (provider: MediaProvider) => Promise<T>): Promise<T> {
    return this.withSourceOperation(sourceId, async provider => {
      if (this.scanningSources.has(sourceId)) throw new Error('A scan is already in progress for this source')
      this.scanningSources.add(sourceId)
      try {
        return await operation(provider)
      } finally {
        this.scanningSources.delete(sourceId)
      }
    })
  }

  /** Exclusive provider work (e.g. external metadata writes) shares mutation admission. */
  async withExclusiveSourceOperation<T>(sourceId: string, operation: (provider: MediaProvider) => Promise<T>): Promise<T> {
    return this.withSourceMutation(sourceId, async () => {
      const provider = this.providers.get(sourceId)
      if (!provider) throw new Error(`Source not found: ${sourceId}`)
      return operation(provider)
    })
  }

  private async withSourceMutation<T>(sourceId: string, operation: () => Promise<T>): Promise<T> {
    await this.initialize()
    const pendingConnection = this.pendingConnections.get(sourceId)
    if (sourceMutations.has(sourceId) || this.activeSourceOperations.has(sourceId)) {
      throw new Error('Media source is busy; finish or cancel its active operation before changing it')
    }
    const current = getTaskQueueService().getQueueState().currentTask
    if (current && (!current.sourceId || current.sourceId === sourceId)) {
      throw new Error('Media source is busy with an active background task')
    }
    sourceMutations.add(sourceId)
    try {
      if (pendingConnection) {
        this.pendingConnections.delete(sourceId)
        await pendingConnection
      }
      return await operation()
    } finally {
      sourceMutations.delete(sourceId)
      getTaskQueueService().notifySourceMutationComplete()
    }
  }

  private async retireProvider(provider: MediaProvider): Promise<void> {
    try {
      await provider.disconnect()
    } catch (error) {
      // Persistence is already committed. Surface disposal failure without
      // reinstating stale credentials or a deleted source.
      getLoggingService().warn('[SourceManager]', `Could not dispose retired provider ${provider.sourceId}:`, error)
    }
  }

  private async installProvider(sourceId: string, provider: MediaProvider): Promise<void> {
    const retired = this.providers.get(sourceId)
    this.getLibrariesPromises.delete(sourceId)
    this.pendingConnections.delete(sourceId)
    this.providers.set(sourceId, provider)
    if (retired && retired !== provider) await this.retireProvider(retired)
  }

  /**
   * Reload a provider (e.g., after config change)
   */
  async reloadProvider(sourceId: string): Promise<void> {
    return this.withSourceMutation(sourceId, async () => {
      const db = getDatabase()
      const source = await db.getMediaSourceById(sourceId)

      if (!source) {
        throw new Error(`Source not found: ${sourceId}`)
      }

      const config: SourceConfig = {
        sourceId: source.source_id,
        sourceType: source.source_type,
        displayName: source.display_name,
        connectionConfig: JSON.parse(source.connection_config),
        isEnabled: source.is_enabled,
      }

      const provider = createProvider(source.source_type, config)
      const credentials = JSON.parse(source.connection_config)
      if (provider.providerType === 'plex' && credentials.serverId && credentials.token && !await provider.selectServer?.(credentials.serverId)) {
        throw new Error('Could not restore selected Plex server while reloading source')
      }
      await this.installProvider(sourceId, provider)

      console.log(`[SourceManager] Reloaded provider: ${sourceId}`)
    })
  }
}

// Singleton instance
let sourceManagerInstance: SourceManager | null = null

export function getSourceManager(): SourceManager {
  if (!sourceManagerInstance) {
    sourceManagerInstance = new SourceManager()
  }
  return sourceManagerInstance
}
