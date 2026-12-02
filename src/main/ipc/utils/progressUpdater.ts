/**
 * Progress Update Utilities
 *
 * Provides throttled progress update functionality for IPC handlers.
 * Ensures library:updated events are sent at a consistent rate to avoid
 * overwhelming the renderer with updates.
 */

import { BrowserWindow } from 'electron'
import { safeSend } from './safeSend'
import { emitLibraryUpdated } from './libraryEvents'
import type { LibraryUpdateEvent } from '../../types/ipc'

/** Default interval between library:updated events (milliseconds) */
export const DEFAULT_UPDATE_INTERVAL = 2000

/** Interval between progress events to avoid flooding renderer (milliseconds) */
const PROGRESS_THROTTLE_MS = 250

/**
 * Creates a throttled progress callback that:
 * 1. Forwards progress events at most 4x per second (250ms throttle)
 * 2. Sends library:updated events at most once per UPDATE_INTERVAL
 *
 * @param win The target BrowserWindow
 * @param progressChannel Channel for progress events (e.g., 'sources:scanProgress')
 * @param updateType Type to include in library:updated event (e.g., 'media', 'music')
 * @param interval Throttle interval in ms (default: 2000)
 * @returns A progress callback function and a flush function for final update
 *
 * @example
 * const { onProgress, flush } = createProgressUpdater(win, 'sources:scanProgress', 'media')
 * await manager.scanLibrary(sourceId, libraryId, onProgress)
 * flush() // Send final library:updated
 */
export function createProgressUpdater(
  win: BrowserWindow | null,
  progressChannel: string,
  updateType: LibraryUpdateEvent['type'],
  interval: number = DEFAULT_UPDATE_INTERVAL
): {
  onProgress: (progress: unknown, extraData?: Record<string, unknown>) => void
  flush: () => void
} {
  const library = createThrottledUpdater(win, updateType, interval)
  let lastProgressTime = 0
  let lastProgress: unknown = null

  const onProgress = (progress: unknown, extraData?: Record<string, unknown>) => {
    const now = Date.now()

    // Store latest progress for flush
    lastProgress = extraData ? { ...extraData, ...(progress as Record<string, unknown>) } : progress

    // Throttle progress events to avoid flooding renderer (4 updates/sec max)
    if (now - lastProgressTime >= PROGRESS_THROTTLE_MS) {
      lastProgressTime = now
      safeSend(win, progressChannel, lastProgress)
    }

    // Throttle library:updated events
    library.update()
  }

  const flush = () => {
    // Send final progress and update when operation completes
    if (lastProgress) {
      safeSend(win, progressChannel, lastProgress)
    }
    library.flush()
  }

  return { onProgress, flush }
}

/**
 * Creates a simple throttled updater that only sends library:updated events.
 * Use this when you don't need to forward progress events to a specific channel.
 *
 * @param _win Retained caller argument; library changes reach all clients
 * @param updateType Type to include in library:updated event
 * @param interval Throttle interval in ms (default: 2000)
 * @returns A throttled update function and a flush function
 */
export function createThrottledUpdater(
  _win: BrowserWindow | null,
  updateType: LibraryUpdateEvent['type'],
  interval: number = DEFAULT_UPDATE_INTERVAL
): {
  update: () => void
  flush: () => void
} {
  let lastUpdateTime = 0

  const update = () => {
    const now = Date.now()
    if (now - lastUpdateTime >= interval) {
      emitLibraryUpdated({ type: updateType })
      lastUpdateTime = now
    }
  }

  const flush = () => {
    emitLibraryUpdated({ type: updateType })
  }

  return { update, flush }
}
