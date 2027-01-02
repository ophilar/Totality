/**
 * AutoUpdateService Unit Tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { EventEmitter } from 'events'
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getDatabaseServiceSync } from '../../src/main/database/DatabaseFactory'

const mockApp = vi.hoisted(() => ({ isPackaged: true }))
vi.mock('electron', () => ({ app: mockApp }))

// Mock electron-updater
const mockAutoUpdater = {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  allowDowngrade: true,
  logger: null,
  on: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
} as unknown as typeof import('electron-updater').autoUpdater & EventEmitter

vi.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater,
}))

// Mock database
vi.mock('../../src/main/database/DatabaseFactory', () => ({
  getDatabaseServiceSync: vi.fn(() => ({
    createNotification: vi.fn(),
    close: vi.fn(),
  })),
}))

vi.mock('../../src/main/ipc/utils/notificationEmitter', () => ({
  emitNotificationCreated: vi.fn(),
}))

describe('AutoUpdateService', () => {
  let resources: string
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  let service: import('../../src/main/services/AutoUpdateService').AutoUpdateService

  beforeEach(async () => {
    vi.clearAllMocks()
    mockApp.isPackaged = true
    resources = mkdtempSync(path.join(tmpdir(), 'totality-update-test-'))
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
    writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\npublisherName: [CN=Test fixture]\n')
    // Reset mock properties
    mockAutoUpdater.autoDownload = true
    mockAutoUpdater.autoInstallOnAppQuit = true
    mockAutoUpdater.allowDowngrade = true

    vi.resetModules()
    vi.useFakeTimers()
    const { AutoUpdateService } = await import('../../src/main/services/AutoUpdateService')
    service = new AutoUpdateService()
  })

  afterEach(() => {
    service.cleanup()
    vi.useRealTimers()
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
    else Reflect.deleteProperty(process, 'resourcesPath')
    rmSync(path.join(resources, 'app-update.yml'), { force: true })
    // The fixture owns this unique temp directory, which is empty after its single file is removed.
    rmdirSync(resources)
  })

  describe('initialize()', () => {
    it('sets autoDownload to false', () => {
      service.initialize()
      expect(mockAutoUpdater.autoDownload).toBe(false)
    })

    it('sets autoInstallOnAppQuit to false', () => {
      service.initialize()
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false)
    })

    it('sets allowDowngrade to false', () => {
      service.initialize()
      expect(mockAutoUpdater.allowDowngrade).toBe(false)
    })

    it('is idempotent — second call is a no-op', () => {
      service.initialize()
      service.initialize()
      // on() should only have been called once per event type
      const calls = vi.mocked(mockAutoUpdater.on).mock.calls
      const uniqueEvents = new Set(calls.map(([event]) => event))
      // Verify each event registered exactly once
      for (const event of ['checking-for-update', 'update-available', 'update-not-available',
        'download-progress', 'update-downloaded', 'error']) {
        const count = calls.filter(([e]) => e === event).length
        expect(count).toBe(1)
      }
      expect(uniqueEvents.size).toBe(6)
    })
  })

  describe('getState()', () => {
    it('starts in idle state', () => {
      const state = service.getState()
      expect(state.status).toBe('idle')
    })

    it('returns a copy, not the internal state object', () => {
      const state1 = service.getState()
      const state2 = service.getState()
      expect(state1).not.toBe(state2)
    })
  })

  it('extracts release notes with complete HTML entity decoding while preserving escaped markup as text', () => {
    const extract = (service as unknown as { extractReleaseNotes(notes: unknown): string | undefined }).extractReleaseNotes
    expect(extract.call(service, '<p>It&apos;s &copy; &amp; &amp;lt;img src=x onerror=run()&amp;gt;</p><li>Next</li>'))
      .toBe("It's © & &lt;img src=x onerror=run()&gt;\n\nNext")
  })

  it('manual package has no updater schedules or externally callable update operations', async () => {
    rmSync(path.join(resources, 'app-update.yml'))
    service.initialize()
    expect(service.getState()).toEqual({ status: 'manual' })
    expect(vi.getTimerCount()).toBe(0)
    expect(mockAutoUpdater.on).not.toHaveBeenCalled()
    expect(await service.checkForUpdates()).toBe(false)
    expect(await service.downloadUpdate()).toBe(false)
    expect(await service.installUpdate()).toBe(false)
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(getDatabaseServiceSync).not.toHaveBeenCalled()
  })

  it('packaged updater config retains managed operations but development and removed config fail closed', async () => {
    service.initialize()
    expect(vi.getTimerCount()).toBe(2)
    expect(await service.checkForUpdates()).toBe(true)
    expect(await service.downloadUpdate()).toBe(true)
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledOnce()
    rmSync(path.join(resources, 'app-update.yml'))
    expect(await service.installUpdate()).toBe(false)
    expect(service.getState()).toEqual({ status: 'manual' })
    expect(vi.getTimerCount()).toBe(0)
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled()
    writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\n')
    expect(await service.checkForUpdates()).toBe(false)
    mockApp.isPackaged = false
    expect(service.getState()).toEqual({ status: 'manual' })
  })

})
