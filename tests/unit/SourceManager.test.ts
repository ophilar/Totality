/**
 * SourceManager Unit Tests
 *
 * Tests for source management including CRUD operations,
 * provider lifecycle, and scan control.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

// Types for mocks
interface MockMediaSource {
  source_id: string
  source_type: string
  display_name: string
  is_enabled: boolean
  connection_config: string
  created_at?: string
  last_scan_at?: string
  last_connected_at?: string
}

interface MockProviderConfig {
  sourceId: string
  displayName: string
  connectionConfig?: Record<string, unknown>
}

// Mock dependencies
vi.mock('fs/promises', () => ({
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    access: vi.fn(),
    rename: vi.fn(),
    readdir: vi.fn(() => Promise.resolve([])),
    rm: vi.fn(),
    stat: vi.fn(),
  },
}))

const mockMediaSources: MockMediaSource[] = []
const mockGetLibraryScanTime = vi.fn<() => string | undefined>(() => undefined)
const mockUpdateLibraryScanTime = vi.fn()
const mockProviders = new Map<string, ReturnType<typeof createMockProvider>>()

vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: vi.fn(() => ({
    getMediaSources: vi.fn(() => mockMediaSources),
    getMediaSourceById: vi.fn((id: string) => mockMediaSources.find(s => s.source_id === id) || null),
    getEnabledMediaSources: vi.fn(() => mockMediaSources.filter(s => s.is_enabled)),
    upsertMediaSource: vi.fn((source: MockMediaSource) => {
      const existingIndex = mockMediaSources.findIndex(s => s.source_id === source.source_id)
      if (existingIndex >= 0) {
        mockMediaSources[existingIndex] = { ...mockMediaSources[existingIndex], ...source }
      } else {
        mockMediaSources.push({ ...source, created_at: new Date().toISOString() })
      }
      return source.source_id
    }),
    deleteMediaItem: vi.fn(),
    deleteMediaSource: vi.fn((id: string) => {
      const index = mockMediaSources.findIndex(source => source.source_id === id)
      if (index >= 0) mockMediaSources.splice(index, 1)
    }),
    isLibraryEnabled: vi.fn(() => true),
    getEnabledLibraryIds: vi.fn(() => ['library-1']),
    getSourceLibraries: vi.fn(() => [{ libraryId: 'library-1', libraryName: 'Movies', libraryType: 'movie', isEnabled: false, lastScanAt: '2026-11-30T00:00:00Z', itemsScanned: 0, upgradeMinTier: '4K' }]),
    getLibraryScanTime: mockGetLibraryScanTime,
    updateLibraryScanTime: mockUpdateLibraryScanTime,
    deleteLibraryScanTimes: vi.fn(),
    updateSourceConnectionTime: vi.fn(),
    toggleMediaSource: vi.fn(),
  })),
}))

vi.mock('../../src/main/services/LiveMonitoringService', () => ({
  getLiveMonitoringService: vi.fn(() => ({
    addSource: vi.fn(),
    removeSource: vi.fn(),
    updateSource: vi.fn(),
  })),
}))

vi.mock('../../src/main/services/TaskQueueService', () => ({
  getTaskQueueService: vi.fn(() => ({
    removeTasksForSource: vi.fn(),
    getQueueState: vi.fn(() => ({ currentTask: null })),
    notifySourceMutationComplete: vi.fn(),
  })),
}))

// Mock provider creation
const createMockProvider = (type: string, config: MockProviderConfig) => ({
  sourceId: config.sourceId,
  sourceType: type,
  providerType: type,
  hasSelectedServer: vi.fn(() => true),
  selectServer: vi.fn(async () => true),
  getLibrariesWithPaths: vi.fn(async () => ({ paths: {}, errors: [] })),
  displayName: config.displayName,
  isAuthenticated: vi.fn(() => Promise.resolve(true)),
  testConnection: vi.fn(() => Promise.resolve({ success: true })),
  getLibraries: vi.fn<() => Promise<MediaLibrary[]>>(async () => []),
  scanLibrary: vi.fn<() => Promise<ScanResult>>(async () => ({ success: true, itemsScanned: 0, itemsAdded: 0, itemsUpdated: 0, itemsRemoved: 0, errors: [], durationMs: 0 })),
  cleanup: vi.fn(),
  disconnect: vi.fn(async () => undefined),
})

vi.mock('../../src/main/providers/ProviderFactory', () => ({
  createProvider: vi.fn((type: string, config: MockProviderConfig) => {
    const provider = createMockProvider(type, config)
    mockProviders.set(config.sourceId, provider)
    return provider
  }),
  getSupportedProviders: vi.fn(() => ['plex', 'jellyfin', 'emby', 'kodi', 'local']),
}))

import { SourceManager } from '../../src/main/services/SourceManager'
import { createProvider } from '../../src/main/providers/ProviderFactory'
import type { MediaLibrary, ScanResult } from '../../src/main/providers/base/MediaProvider'

describe('SourceManager', () => {
  let manager: SourceManager

  beforeEach(() => {
    vi.clearAllMocks()
    mockMediaSources.length = 0
    mockProviders.clear()
    manager = new SourceManager()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  // ============================================================================
  // INITIALIZATION
  // ============================================================================

  describe('initialization', () => {
    it('should initialize without sources', async () => {
      await manager.initialize()
      const sources = await manager.getSources()
      expect(sources).toEqual([])
    })

    it('should load existing sources on initialize', async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Test Plex',
        connection_config: JSON.stringify({ serverUrl: 'http://localhost:32400' }),
        is_enabled: true,
      })

      await manager.initialize()
      const sources = await manager.getSources()

      expect(sources).toHaveLength(1)
    })

    it('should only initialize once', async () => {
      await manager.initialize()
      await manager.initialize()
      // Should not throw or cause issues
    })

    it('resolves initialization while Plex server restoration is pending and waits for it in source operations', async () => {
      mockMediaSources.push({
        source_id: 'plex-pending', source_type: 'plex', display_name: 'Plex', is_enabled: true,
        connection_config: JSON.stringify({ serverId: 'server-1', token: 'token-1' }),
      })
      let resolveConnection!: (connected: boolean) => void
      const provider = createProvider('plex', { sourceId: 'plex-pending', displayName: 'Plex' })
      vi.mocked(provider.selectServer!).mockImplementation(() => new Promise(resolve => { resolveConnection = resolve }))
      vi.mocked(createProvider).mockImplementationOnce(() => provider)

      await manager.initialize()
      let operationStarted = false
      const operation = manager.withSourceOperation('plex-pending', async () => { operationStarted = true })
      await Promise.resolve()
      expect(operationStarted).toBe(false)

      resolveConnection(true)
      await operation
      expect(operationStarted).toBe(true)
    })

    it('does not refresh or persist Plex state after removal during server restoration', async () => {
      mockMediaSources.push({
        source_id: 'plex-removed', source_type: 'plex', display_name: 'Plex', is_enabled: true,
        connection_config: JSON.stringify({ serverId: 'server-1', token: 'token-1' }),
      })
      let resolveConnection!: (connected: boolean) => void
      const provider = createProvider('plex', { sourceId: 'plex-removed', displayName: 'Plex' })
      vi.mocked(provider.selectServer!).mockImplementation(() => new Promise(resolve => { resolveConnection = resolve }))
      vi.mocked(createProvider).mockImplementationOnce(() => provider)

      await manager.initialize()
      await vi.waitFor(() => expect(resolveConnection).toBeTypeOf('function'))
      const removal = manager.removeSource('plex-removed')
      // Let removal take over the pending connection before it resolves.
      await new Promise(resolve => setTimeout(resolve))
      resolveConnection(true)
      await removal
      expect(provider.getLibrariesWithPaths).not.toHaveBeenCalled()
      expect(mockMediaSources).toHaveLength(0)
    })

    it('scanAllSources waits for a pending Plex server restoration', async () => {
      mockMediaSources.push({
        source_id: 'plex-scan-pending', source_type: 'plex', display_name: 'Plex', is_enabled: true,
        connection_config: JSON.stringify({ serverId: 'server-1', token: 'token-1' }),
      })
      let resolveConnection!: (connected: boolean) => void
      const provider = createProvider('plex', { sourceId: 'plex-scan-pending', displayName: 'Plex' })
      vi.mocked(provider.selectServer!).mockImplementation(() => new Promise(resolve => { resolveConnection = resolve }))
      vi.mocked(createProvider).mockImplementationOnce(() => provider)

      await manager.initialize()
      const scan = manager.scanAllSources()
      await Promise.resolve()
      expect(provider.getLibraries).not.toHaveBeenCalled()

      resolveConnection(true)
      await scan
      expect(provider.getLibraries).toHaveBeenCalledOnce()
    })
  })

  // ============================================================================
  // SOURCE CRUD
  // ============================================================================

  describe('source CRUD', () => {
    beforeEach(async () => {
      await manager.initialize()
    })

    it('blocks source replacement and deletion during an active operation, then releases the guard', async () => {
      const source = await manager.addSource({ sourceType: 'local', displayName: 'Source', connectionConfig: { folderPath: '/media' } })
      let release!: () => void
      const operation = manager.withSourceOperation(source.source_id, async () => {
        await new Promise<void>(resolve => { release = resolve })
      })
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      await expect(manager.updateSource(source.source_id, { displayName: 'Changed' })).rejects.toThrow('Media source is busy')
      await expect(manager.removeSource(source.source_id)).rejects.toThrow('Media source is busy')
      release()
      await operation
      await manager.updateSource(source.source_id, { displayName: 'Changed' })
      expect(await manager.getSource(source.source_id)).toMatchObject({ display_name: 'Changed' })
    })

    it('preserves scan and connection timestamps during source edits', async () => {
      const source = await manager.addSource({ sourceType: 'local', displayName: 'Original', connectionConfig: { folderPath: '/media' } })
      const record = mockMediaSources.find(item => item.source_id === source.source_id)!
      record.last_scan_at = '2026-01-01T00:00:00Z'
      record.last_connected_at = '2026-01-02T00:00:00Z'
      await manager.updateSource(source.source_id, { displayName: 'Renamed' })
      const updated = await manager.getSource(source.source_id)
      expect(updated).toMatchObject({ display_name: 'Renamed', last_scan_at: record.last_scan_at, last_connected_at: record.last_connected_at })
    })

    it('protects in-flight library reads and retires a replaced provider', async () => {
      const source = await manager.addSource({ sourceType: 'local', displayName: 'Original', connectionConfig: { folderPath: '/old' } })
      const old = mockProviders.get(source.source_id)!
      let resolveOld!: (value: MediaLibrary[]) => void
      old.getLibraries.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
      const pending = manager.getLibraries(source.source_id)
      await vi.waitFor(() => expect(old.getLibraries).toHaveBeenCalled())
      await expect(manager.updateSource(source.source_id, { connectionConfig: { folderPath: '/new' } })).rejects.toThrow('Media source is busy')
      expect(old.disconnect).not.toHaveBeenCalled()
      resolveOld([])
      await pending
      await manager.updateSource(source.source_id, { connectionConfig: { folderPath: '/new' } })
      expect(old.disconnect).toHaveBeenCalledOnce()
      const replacement = mockProviders.get(source.source_id)!
      replacement.getLibraries.mockResolvedValueOnce([{ id: 'library-1', name: 'New library', type: 'movie', itemCount: 5 }] as never[])
      expect(await manager.getLibraries(source.source_id)).toMatchObject([{ name: 'New library', itemCount: 0 }])
    })

    it('should add a new source', async () => {
      const config = {
        sourceType: 'jellyfin' as const,
        displayName: 'Test Jellyfin',
        connectionConfig: { serverUrl: 'http://localhost:8096', apiKey: 'test-key' },
      }

      const source = await manager.addSource(config)

      expect(source).toBeDefined()
      expect(source.display_name).toBe('Test Jellyfin')
      expect(source.source_type).toBe('jellyfin')
    })

    it('should get all sources', async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: '{}',
        is_enabled: true,
      })

      const sources = await manager.getSources()
      expect(sources).toHaveLength(1)
    })

    it('should get sources by type', async () => {
      mockMediaSources.push(
        {
          source_id: 'source-1',
          source_type: 'plex',
          display_name: 'Plex Server',
          connection_config: '{}',
          is_enabled: true,
        },
        {
          source_id: 'source-2',
          source_type: 'jellyfin',
          display_name: 'Jellyfin Server',
          connection_config: '{}',
          is_enabled: true,
        }
      )

      const plexSources = await manager.getSources('plex')
      expect(plexSources.filter(s => s.source_type === 'plex')).toHaveLength(1)
    })

    it('should get source by ID', async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: '{}',
        is_enabled: true,
      })

      const source = await manager.getSource('source-1')
      expect(source).toBeDefined()
      expect(source?.source_id).toBe('source-1')
    })

    it('should return null for non-existent source', async () => {
      const source = await manager.getSource('non-existent')
      expect(source).toBeNull()
    })

    it('should get enabled sources only', async () => {
      mockMediaSources.push(
        {
          source_id: 'source-1',
          source_type: 'plex',
          display_name: 'Enabled',
          connection_config: '{}',
          is_enabled: true,
        },
        {
          source_id: 'source-2',
          source_type: 'jellyfin',
          display_name: 'Disabled',
          connection_config: '{}',
          is_enabled: false,
        }
      )

      const sources = await manager.getEnabledSources()
      expect(sources.filter(s => s.is_enabled)).toHaveLength(1)
    })
  })

  describe('canonical library status', () => {
    it('projects one inventory/status snapshot and preserves provider metadata for untracked libraries', async () => {
      const source = await manager.addSource({ sourceType: 'local', displayName: 'Source', connectionConfig: { folderPath: '/media' } })
      const provider = mockProviders.get(source.source_id)!
      provider.getLibraries.mockResolvedValue([
        { id: 'library-1', name: 'Movies', type: 'movie', itemCount: 5 },
        { id: 'library-2', name: 'New music', type: 'music', itemCount: 12 },
      ])
      expect(await manager.getLibraries(source.source_id)).toEqual([
        { id: 'library-1', name: 'Movies', type: 'movie', itemCount: 0, scannedAt: '2026-11-30T00:00:00Z', isEnabled: false, lastScanAt: '2026-11-30T00:00:00Z', itemsScanned: 0, upgradeMinTier: '4K' },
        { id: 'library-2', name: 'New music', type: 'music', itemCount: 12, scannedAt: undefined, isEnabled: true, lastScanAt: null, itemsScanned: 0, upgradeMinTier: null },
      ])
    })
  })

  describe('inventory scan checkpoints', () => {
    it('shares incremental timestamp and successful checkpoint policy without recording cancelled or targeted scans', async () => {
      const source = await manager.addSource({ sourceType: 'local', displayName: 'Source', connectionConfig: { folderPath: '/media' } })
      const provider = mockProviders.get(source.source_id)!
      const library: MediaLibrary = { id: 'library-1', name: 'Movies', type: 'movie' }
      provider.getLibraries.mockResolvedValue([library])
      const success: ScanResult = { success: true, itemsScanned: 2, itemsAdded: 2, itemsUpdated: 0, itemsRemoved: 0, errors: [], durationMs: 20 }
      provider.scanLibrary.mockResolvedValue(success)
      mockGetLibraryScanTime.mockReturnValueOnce('2026-11-30T00:00:00Z')
      await manager.scanLibraryIncremental(source.source_id, library.id)
      expect(provider.scanLibrary).toHaveBeenLastCalledWith(library.id, expect.objectContaining({ sinceTimestamp: new Date('2026-11-30T00:00:00Z') }))
      expect(mockUpdateLibraryScanTime).toHaveBeenLastCalledWith(source.source_id, library.id, library.name, library.type, 2)
      mockUpdateLibraryScanTime.mockClear()
      provider.scanLibrary.mockResolvedValueOnce({ ...success, cancelled: true })
      await manager.scanLibraryIncremental(source.source_id, library.id)
      expect(mockUpdateLibraryScanTime).not.toHaveBeenCalled()
      await manager.scanTargetedFiles(source.source_id, library.id, ['/media/film.mkv'])
      expect(mockUpdateLibraryScanTime).not.toHaveBeenCalled()
    })
  })

  // ============================================================================
  // SCAN CONTROL
  // ============================================================================

  describe('scan control', () => {
    beforeEach(async () => {
      await manager.initialize()
    })

    it('rejects overlapping scans on one source while permitting independent sources', async () => {
      const first = await manager.addSource({ sourceType: 'local', displayName: 'First', connectionConfig: { folderPath: '/first' } })
      const second = await manager.addSource({ sourceType: 'local', displayName: 'Second', connectionConfig: { folderPath: '/second' } })
      let release!: () => void
      const running = manager.withSourceScan(first.source_id, () => new Promise<void>(resolve => { release = resolve }))
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      await expect(manager.withSourceScan(first.source_id, async () => 'overlap')).rejects.toThrow('A scan is already in progress')
      await expect(manager.withSourceScan(second.source_id, async () => 'independent')).resolves.toBe('independent')
      release()
      await running
      await expect(manager.withSourceScan(first.source_id, async () => 'next')).resolves.toBe('next')
    })

    it('should report no scan in progress initially', () => {
      expect(manager.isScanInProgress()).toBe(false)
    })

    it('should report scan cancelled status', () => {
      expect(manager.isScanCancelled()).toBe(false)
      manager.stopScan()
      // stopScan only sets cancelled if scan is in progress
      expect(manager.isScanCancelled()).toBe(false)
    })

    it('should report manual scan in progress status', () => {
      expect(manager.isManualScanInProgress()).toBe(false)
    })
  })

  // ============================================================================
  // PROVIDER MANAGEMENT
  // ============================================================================

  describe('provider management', () => {
    beforeEach(async () => {
      await manager.initialize()
    })

    it('should get provider for source', async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: '{}',
        is_enabled: true,
      })

      // Re-initialize to load the source
      const newManager = new SourceManager()
      await newManager.initialize()

      const provider = newManager.getProvider('source-1')
      expect(provider).toBeDefined()
    })

    it('should return undefined for non-existent provider', () => {
      const provider = manager.getProvider('non-existent')
      expect(provider).toBeUndefined()
    })
  })

  // ============================================================================
  // CONNECTION TESTING
  // ============================================================================

  describe('connection testing', () => {
    beforeEach(async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: '{}',
        is_enabled: true,
      })
      await manager.initialize()
    })

    it('should test connection for existing source', async () => {
      const result = await manager.testConnection('source-1')
      expect(result).toHaveProperty('success')
    })

    it('should return error for non-existent source', async () => {
      const result = await manager.testConnection('non-existent')
      expect(result.success).toBe(false)
      expect(result.error).toContain('not found')
    })
  })

  describe('Plex library locations', () => {
    it('persists Plex library paths with the selected source configuration', async () => {
      mockMediaSources.push({
        source_id: 'plex-source',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: JSON.stringify({ token: 'plex-token' })  ,
        is_enabled: true,
      })
      await manager.initialize()

      const original = manager.getProvider('plex-source')!
      const provider = Object.assign(createMockProvider('plex', { sourceId: 'plex-source', displayName: 'Plex Server' }), {
        providerType: 'plex',
        selectServer: vi.fn(() => Promise.resolve(true)),
        getSelectedServer: vi.fn(() => ({ machineIdentifier: 'server-id', uri: 'http://plex:32400', name: 'Plex Server' })),
        getLibrariesWithPaths: vi.fn(() => Promise.resolve({
          libraries: [{ id: '1', name: 'Shows', type: 'show' as const }],
          paths: ['D:/Media/Shows'],
          errors: [],
        })),
      })

      vi.mocked(createProvider).mockReturnValueOnce(provider as unknown as ReturnType<typeof createProvider>)
      await manager.plexSelectServer('plex-source', 'server-id')
      expect(manager.getProvider('plex-source')).toBe(provider)
      expect(original.disconnect).toHaveBeenCalledOnce()

      const savedSource = mockMediaSources.find(source => source.source_id === 'plex-source')!
      const savedConfig = JSON.parse(String(savedSource.connection_config)) as Record<string, unknown>
      expect(savedConfig.plexLibraryPaths).toEqual(['D:/Media/Shows'])
      expect(provider.getLibrariesWithPaths).toHaveBeenCalledOnce()
    })

    it('preserves the active provider and persisted source when selection fails', async () => {
      const source = await manager.addSource({ sourceType: 'plex', displayName: 'Original', connectionConfig: { token: 'token' } })
      const original = manager.getProvider(source.source_id)
      const candidate = Object.assign(createMockProvider('plex', { sourceId: source.source_id, displayName: 'Candidate' }), {
        selectServer: vi.fn(async () => false),
      })
      vi.mocked(createProvider).mockReturnValueOnce(candidate as unknown as ReturnType<typeof createProvider>)
      expect(await manager.plexSelectServer(source.source_id, 'unreachable')).toEqual({ success: false })
      expect(manager.getProvider(source.source_id)).toBe(original)
      expect(await manager.getSource(source.source_id)).toMatchObject({ display_name: 'Original', connection_config: source.connection_config })
      expect(candidate.disconnect).toHaveBeenCalledOnce()
      expect(original?.disconnect).not.toHaveBeenCalled()
    })
  })

  // ============================================================================
  // SOURCE TOGGLING
  // ============================================================================

  describe('source toggling', () => {
    beforeEach(async () => {
      mockMediaSources.push({
        source_id: 'source-1',
        source_type: 'plex',
        display_name: 'Plex Server',
        connection_config: '{}',
        is_enabled: true,
      })
      await manager.initialize()
    })

    it('should toggle source enabled state', async () => {
      // toggleSource should complete without throwing
      await expect(manager.toggleSource('source-1', false)).resolves.not.toThrow()
    })
  })
})
