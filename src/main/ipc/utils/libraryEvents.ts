import { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../../shared/ipcChannels'
import type { LibraryUpdateEvent } from '../../types/ipc'
import { safeSend } from './safeSend'

/** Publish a committed library change to every desktop and web client. */
export function emitLibraryUpdated(event: LibraryUpdateEvent): void {
  safeSend(BrowserWindow.getAllWindows(), IPC_CHANNELS.libraryUpdated, event)
}
