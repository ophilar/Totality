import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { safeSend } from '../../../src/main/ipc/utils/safeSend'
import { emitLibraryUpdated } from '../../../src/main/ipc/utils/libraryEvents'
import { createProgressUpdater, createThrottledUpdater } from '../../../src/main/ipc/utils/progressUpdater'

vi.mock('../../../src/main/ipc/utils/safeSend', () => ({ safeSend: vi.fn() }))
vi.mock('../../../src/main/ipc/utils/libraryEvents', () => ({ emitLibraryUpdated: vi.fn() }))

describe('progress updater library publication', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('keeps progress request-local while throttling shared library updates', () => {
    const win = {} as BrowserWindow
    const { onProgress, flush } = createProgressUpdater(win, 'sources:scanProgress', 'media')
    onProgress({ current: 1 })
    vi.advanceTimersByTime(100)
    onProgress({ current: 2 })
    expect(safeSend).toHaveBeenCalledExactlyOnceWith(win, 'sources:scanProgress', { current: 1 })
    expect(emitLibraryUpdated).toHaveBeenCalledExactlyOnceWith({ type: 'media' })
    vi.advanceTimersByTime(1900)
    onProgress({ current: 3 })
    expect(emitLibraryUpdated).toHaveBeenCalledTimes(2)
    flush()
    expect(safeSend).toHaveBeenLastCalledWith(win, 'sources:scanProgress', { current: 3 })
    expect(emitLibraryUpdated).toHaveBeenCalledTimes(3)
  })

  it('publishes final updates for web-only operations with no progress callback', () => {
    const { flush } = createProgressUpdater(null, 'music:analysisProgress', 'music')
    flush()
    expect(safeSend).not.toHaveBeenCalled()
    expect(emitLibraryUpdated).toHaveBeenCalledExactlyOnceWith({ type: 'music' })
  })

  it('shares the throttle and final publication for library-only updates', () => {
    const { update, flush } = createThrottledUpdater(null, 'music', 1000)
    update()
    update()
    expect(emitLibraryUpdated).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    update()
    flush()
    expect(emitLibraryUpdated).toHaveBeenCalledTimes(3)
    expect(safeSend).not.toHaveBeenCalled()
  })
})
