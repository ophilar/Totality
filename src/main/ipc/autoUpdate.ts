import { IPC_CHANNELS } from '../../shared/ipcChannels'
/**
 * IPC Handlers for Auto Update System
 */

import { getAutoUpdateService } from '../services/AutoUpdateService'
import { createIpcHandler, createSyncHandler } from './utils/createHandler'

export function registerAutoUpdateHandlers(): void {
  const service = getAutoUpdateService()

  /**
   * Get current update state
   */
  createSyncHandler(IPC_CHANNELS.autoUpdateGetState, () => service.getState())

  /**
   * Manually check for updates
   */
  createIpcHandler(IPC_CHANNELS.autoUpdateCheckForUpdates, async () => {
    return { success: await service.checkForUpdates() }
  })

  /**
   * Download the available update
   */
  createIpcHandler(IPC_CHANNELS.autoUpdateDownloadUpdate, async () => {
    return { success: await service.downloadUpdate() }
  })

  /**
   * Quit and install the downloaded update
   */
  createIpcHandler(IPC_CHANNELS.autoUpdateInstallUpdate, async () => {
    return { success: await service.installUpdate() }
  })

  console.log('[IPC] Auto-update handlers registered')
}
