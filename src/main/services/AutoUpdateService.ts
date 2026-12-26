import { SETTING_KEYS } from '@shared/settingKeys'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
/**
 * AutoUpdateService - Handles automatic application updates via electron-updater
 *
 * Uses GitHub Releases as the update source. Checks for updates on a schedule
 * and emits state changes to the renderer process.
 */

import { app, BrowserWindow } from 'electron'
import { lstatSync } from 'node:fs'
import path from 'node:path'
import type { UpdateState } from '../../shared/autoUpdateState'
import { autoUpdater, type UpdateInfo, type ProgressInfo } from 'electron-updater'
import { safeSend } from '../ipc/utils/safeSend'
import { emitNotificationCreated } from '../ipc/utils/notificationEmitter'
import { getDatabaseServiceSync } from '../database/DatabaseFactory'

const CHECK_DELAY_MS = 30_000       // 30 seconds after startup
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000 // 4 hours

export class AutoUpdateService {
  private mainWindow: BrowserWindow | null = null
  private state: UpdateState = { status: 'idle' }
  private checkTimer: NodeJS.Timeout | null = null
  private initialCheckTimer: NodeJS.Timeout | null = null
  private initialized = false

  initialize(): void {
    if (this.initialized) return

    this.initialized = true

    // Configure autoUpdater
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.allowDowngrade = false
    autoUpdater.logger = null // We handle logging ourselves

    if (!this.requireManagedUpdates()) return

    // Wire up events
    autoUpdater.on('checking-for-update', () => {
      this.setState({ status: 'checking' })
    })

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      this.setState({
        status: 'available',
        version: info.version,
        releaseNotes: this.extractReleaseNotes(info.releaseNotes),
      })
      try {
        getDatabaseServiceSync().createNotification({ type: 'info', title: 'Update available', message: `Version ${info.version} is ready to download` })
        emitNotificationCreated()
      } catch (error) {
        console.warn('[AutoUpdate] Update notification could not be created:', error)
      }
    })

    autoUpdater.on('update-not-available', (_info: UpdateInfo) => {
      this.setState({
        status: 'not-available',
        lastChecked: new Date().toISOString(),
      })
    })

    autoUpdater.on('download-progress', (progress: ProgressInfo) => {
      this.setState({
        status: 'downloading',
        downloadProgress: {
          percent: progress.percent,
          bytesPerSecond: progress.bytesPerSecond,
          transferred: progress.transferred,
          total: progress.total,
        },
      })
    })

    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      this.setState({
        status: 'downloaded',
        version: info.version,
        lastChecked: new Date().toISOString(),
      })
      try {
        getDatabaseServiceSync().createNotification({ type: 'info', title: 'Update ready', message: `Version ${info.version} will install on restart` })
        emitNotificationCreated()
      } catch (error) {
        console.warn('[AutoUpdate] Update-ready notification could not be created:', error)
      }
    })

    autoUpdater.on('error', (err: Error) => {
      console.error('[AutoUpdate] Error:', err.message)
      this.setState({
        status: 'error',
        error: err.message,
      })
    })

    // Schedule first check
    this.initialCheckTimer = setTimeout(() => {
      this.initialCheckTimer = null
      this.autoCheckIfEnabled()
    }, CHECK_DELAY_MS)

    // Schedule recurring checks
    this.checkTimer = setInterval(() => {
      this.autoCheckIfEnabled()
    }, CHECK_INTERVAL_MS)

    console.log('[AutoUpdate] Initialized')
  }

  setMainWindow(win: BrowserWindow | null): void {
    this.mainWindow = win
  }

  getState(): UpdateState {
    if (!this.hasManagedUpdateConfiguration()) return { status: 'manual' }
    return { ...this.state }
  }

  /** Managed updates use only the packaged updater config, not runtime flags
   * or a development feed. The updater itself still verifies signed updates. */
  private hasManagedUpdateConfiguration(): boolean {
    if (!app.isPackaged) return false
    try {
      const config = lstatSync(path.join(process.resourcesPath, 'app-update.yml'))
      return config.isFile() && config.size > 0
    } catch {
      return false
    }
  }

  private requireManagedUpdates(): boolean {
    if (this.state.status !== 'manual' && this.hasManagedUpdateConfiguration()) return true
    this.cleanup()
    if (this.state.status !== 'manual') {
      this.state = { status: 'manual' }
      this.emitState()
    }
    return false
  }

  /**
   * Check for updates (manual trigger from UI)
   */
  async checkForUpdates(): Promise<boolean> {
    if (!this.requireManagedUpdates()) return false
    try {
      await autoUpdater.checkForUpdates()
      return true
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error'
      console.error('[AutoUpdate] Check failed:', msg)
      this.setState({ status: 'error', error: msg })
      return false
    }
  }

  /**
   * Download the available update
   */
  async downloadUpdate(): Promise<boolean> {
    if (!this.requireManagedUpdates()) return false

    try {
      await autoUpdater.downloadUpdate()
      return true
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error'
      console.error('[AutoUpdate] Download failed:', msg)
      this.setState({ status: 'error', error: msg })
      return false
    }
  }

  /**
   * Quit and install the downloaded update
   */
  async installUpdate(): Promise<boolean> {
    if (!this.requireManagedUpdates()) return false

    // Flush and close database before quitting
    try {
      const db = getDatabaseServiceSync()
      if (db.forceSave) {
        await db.forceSave()
      }
      await db.close()
    } catch (err) {
      console.error('[AutoUpdate] Failed to close database before update:', err)
    }

    // isSilent=false shows install progress, isForceRunAfter=true relaunches app
    autoUpdater.quitAndInstall(false, true)
    return true
  }

  cleanup(): void {
    if (this.initialCheckTimer) {
      clearTimeout(this.initialCheckTimer)
      this.initialCheckTimer = null
    }
    if (this.checkTimer) {
      clearInterval(this.checkTimer)
      this.checkTimer = null
    }
  }

  private async autoCheckIfEnabled(): Promise<void> {
    if (!this.requireManagedUpdates()) return
    // Read setting from database
    try {
      const db = getDatabaseServiceSync()
      const setting = await db.getSetting(SETTING_KEYS.auto_update_enabled)
      // Default to enabled if setting not present
      if (setting === 'false') {
        return
      }
    } catch {
      // If DB read fails, still check for updates
    }

    await this.checkForUpdates()
  }

  /**
   * Extract plain-text release notes from electron-updater's UpdateInfo.
   * GitHub returns HTML; electron-updater may also return an array of ReleaseNoteInfo.
   */
  private extractReleaseNotes(notes: UpdateInfo['releaseNotes']): string | undefined {
    if (!notes) return undefined

    let html: string
    if (typeof notes === 'string') {
      html = notes
    } else if (Array.isArray(notes)) {
      html = notes.map(n => typeof n === 'string' ? n : n.note || '').join('\n')
    } else {
      return undefined
    }

    // Strip HTML tags to plain text, decode common entities
    return html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(p|div|li|h[1-6])[^>]*>/gi, '\n')
      .replace(/<ul[^>]*>/gi, '').replace(/<\/ul>/gi, '\n')
      .replace(/<ol[^>]*>/gi, '').replace(/<\/ol>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim() || undefined
  }

  private setState(partial: Partial<UpdateState>): void {
    this.state = { ...this.state, ...partial }
    this.emitState()
  }

  private emitState(): void {
    safeSend(this.mainWindow, IPC_CHANNELS.autoUpdateStateChanged, this.state)
  }
}

// Singleton
let instance: AutoUpdateService | null = null

export function getAutoUpdateService(): AutoUpdateService {
  if (!instance) {
    instance = new AutoUpdateService()
  }
  return instance
}
