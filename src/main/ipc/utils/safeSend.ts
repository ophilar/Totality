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
 * Deliver one event independently to the desktop window and authenticated web clients.
 * The return value reports desktop delivery, as before.
 *
 * @param win The target BrowserWindow (may be null)
 * @param channel The IPC channel name
 * @param args Arguments to send
 * @returns true if message was sent, false if window was invalid
 *
 * @example
 * const win = BrowserWindow.fromWebContents(event.sender)
 * safeSend(win, 'sources:scanProgress', { current: 5, total: 100 })
 */
export function safeSend(win: BrowserWindow | null, channel: string, ...args: unknown[]): boolean {
  let desktopDelivered = false
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args)
      desktopDelivered = true
    }
  } catch (error) {
    console.debug(`[IPC] Failed to send ${channel} to the Electron window`, error)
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
