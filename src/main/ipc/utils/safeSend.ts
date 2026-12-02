/**
 * Safe IPC Send Utilities
 *
 * Provides a safe way to send messages to BrowserWindow webContents,
 * handling cases where the window may have been closed during an operation.
 */

import { BrowserWindow } from 'electron'
import { getWebServerService } from '../../services/WebServerService'
import { isAuthenticatedWebRpcEvent } from './createHandler'

/**
 * Deliver one event independently to the target desktop windows and authenticated web clients.
 * The return value reports desktop delivery, as before.
 *
 * @param win The target BrowserWindow, list of windows, or null
 * @param channel The IPC channel name
 * @param args Arguments to send
 * @returns true if at least one desktop window received the message
 *
 * @example
 * const win = BrowserWindow.fromWebContents(event.sender)
 * safeSend(win, 'sources:scanProgress', { current: 5, total: 100 })
 */
export function safeSend(win: BrowserWindow | BrowserWindow[] | null, channel: string, ...args: unknown[]): boolean {
  let desktopDelivered = false
  const windows = Array.isArray(win) ? win : win ? [win] : []
  for (const target of windows) {
    try {
      if (!target.isDestroyed() && target.webContents && !target.webContents.isDestroyed()) {
        target.webContents.send(channel, ...args)
        desktopDelivered = true
      }
    } catch (error) {
      console.debug(`[IPC] Failed to send ${channel} to the Electron window`, error)
    }
  }
  // Also broadcast to web clients
  try {
    const webServer = getWebServerService()
    if (webServer?.isRunning()) {
      webServer.broadcastEvent(channel, ...args)
    }
  } catch (error) {
    process.stderr.write(`[IPC] Failed to broadcast ${channel} to web clients: ${error instanceof Error ? error.message : String(error)}\n`)
  }

  return desktopDelivered
}

/**
 * Get the BrowserWindow from an IPC event sender.
 * Convenience wrapper around BrowserWindow.fromWebContents.
 *
 * @param event The IPC event with a sender property
 * @returns The BrowserWindow or null if not found
 */
export function getWindowFromEvent(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return isAuthenticatedWebRpcEvent(event) ? null : BrowserWindow.fromWebContents(event.sender)
}
