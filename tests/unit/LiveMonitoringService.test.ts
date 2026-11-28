import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
}))
vi.mock('chokidar', () => ({
  default: { watch: vi.fn() },
  watch: vi.fn(),
}))
vi.mock('child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
}))
vi.mock('util', () => ({
  promisify: vi.fn(() => vi.fn()),
}))
vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: vi.fn(() => ({
    getSetting: vi.fn(() => null),
    setSetting: vi.fn(),
    getMediaSources: vi.fn(() => []),
    getMediaSourceById: vi.fn(() => ({ display_name: 'Test source' })),
  })),
}))
vi.mock('../../src/main/services/SourceManager', () => ({
  getSourceManager: vi.fn(() => ({
    getProviders: vi.fn(() => []),
    isManualScanInProgress: vi.fn(() => false),
  })),
}))
vi.mock('../../src/main/services/LoggingService', () => ({
  getLoggingService: vi.fn(() => ({
    verbose: vi.fn(),
  })),
}))
vi.mock('../../src/main/services/SeriesCompletenessService', () => ({
  getSeriesCompletenessService: vi.fn(() => ({})),
}))
vi.mock('../../src/main/services/TMDBService', () => ({
  getTMDBService: vi.fn(() => ({})),
}))
vi.mock('../../src/main/services/TaskQueueService', () => ({
  getTaskQueueService: vi.fn(() => ({
    hasActiveTask: vi.fn(() => false),
  })),
}))
vi.mock('../../src/main/ipc/utils/safeSend', () => ({
  safeSend: vi.fn(),
}))
vi.mock('../../src/main/ipc/utils/notificationEmitter', () => ({
  emitNotificationCreated: vi.fn(),
}))

import { isNetworkPath, LiveMonitoringService } from '@main/services/LiveMonitoringService'
import type { ProviderType } from '@main/providers/base/MediaProvider'

describe('LiveMonitoringService', () => {
  // ==========================================================================
  // isNetworkPath
  // ==========================================================================
  describe('isNetworkPath', () => {
    it('detects Windows UNC paths', () => {
      expect(isNetworkPath('\\\\server\\share\\file.mkv')).toBe(true)
    })

    it('detects /mnt/ paths', () => {
      expect(isNetworkPath('/mnt/nas/movies/file.mkv')).toBe(true)
    })

    it('detects /Volumes/ paths', () => {
      expect(isNetworkPath('/Volumes/NAS/movies/file.mkv')).toBe(true)
    })

    it('detects paths with /smb/', () => {
      expect(isNetworkPath('/run/user/1000/gvfs/smb/share/file.mkv')).toBe(true)
    })

    it('detects paths with /nfs/', () => {
      expect(isNetworkPath('/run/user/nfs/export/file.mkv')).toBe(true)
    })

    it('returns false for local Windows path', () => {
      expect(isNetworkPath('C:\\Movies\\file.mkv')).toBe(false)
    })

    it('returns false for local Linux path', () => {
      expect(isNetworkPath('/home/user/movies/file.mkv')).toBe(false)
    })

    it('returns false for relative path', () => {
      expect(isNetworkPath('./movies/file.mkv')).toBe(false)
    })
  })
})


describe('monitoring subscription lifetime', () => {
  function setup() {
    const service = new LiveMonitoringService()
    const internals = service as unknown as {
      isActive: boolean
      monitoringGenerations: Map<string, symbol>
      pollingTimers: Map<string, ReturnType<typeof setTimeout>>
      pollSource(sourceId: string, type: ProviderType, generation: symbol): Promise<void>
      checkSource(sourceId: string): Promise<unknown[]>
      emitDebugEvent(type: string, message: string): void
    }
    internals.isActive = true
    const generation = Symbol('source')
    internals.monitoringGenerations.set('source', generation)
    vi.spyOn(internals, 'emitDebugEvent').mockImplementation(() => {})
    return { service, internals, generation }
  }

  it('does not reschedule an in-flight poll after source removal', async () => {
    vi.useFakeTimers()
    const { service, internals, generation } = setup()
    let finish!: (value: unknown[]) => void
    const check = vi.spyOn(internals, 'checkSource').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    try {
      const pending = internals.pollSource('source', 'plex', generation)
      await vi.advanceTimersByTimeAsync(0)
      expect(check).toHaveBeenCalledOnce()
      service.removeSource('source')
      finish([])
      await pending
      expect(internals.pollingTimers.size).toBe(0)
      await internals.pollSource('source', 'plex', generation)
      expect(check).toHaveBeenCalledOnce()
    } finally {
      service.removeSource('source')
      vi.useRealTimers()
    }
  })

  it('keeps an overdue poll active until the underlying operation finishes', async () => {
    vi.useFakeTimers()
    const { service, internals, generation } = setup()
    let finish!: (value: unknown[]) => void
    const check = vi.spyOn(internals, 'checkSource').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    try {
      const pending = internals.pollSource('source', 'plex', generation)
      await vi.advanceTimersByTimeAsync(120_001)
      expect(check).toHaveBeenCalledOnce()
      expect(internals.pollingTimers.size).toBe(0)
      finish([])
      await pending
      expect(internals.pollingTimers.has('source')).toBe(true)
    } finally {
      service.removeSource('source')
      vi.useRealTimers()
    }
  })
})
