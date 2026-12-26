/**
 * Notification push event emitter
 *
 * After a notification is created in the database, this emits
 * 'notifications:new' to the renderer so the ActivityPanel can
 * reload immediately instead of waiting for the 10s poll.
 */

import { BrowserWindow } from 'electron'
import { safeSend } from './safeSend'
import { IPC_CHANNELS } from '../../../shared/ipcChannels'

let trayUpdateCallback: (() => void) | null = null

export function setTrayUpdateCallback(cb: () => void): void {
  trayUpdateCallback = cb
}

/**
 * Emit 'notifications:new' to the first available BrowserWindow.
 * Call this after every db.createNotification() to push updates to the UI.
 */
export function emitNotificationCreated(): void {
  safeSend(BrowserWindow.getAllWindows()[0] ?? null, IPC_CHANNELS.notificationsNew, {})
  trayUpdateCallback?.()
}
