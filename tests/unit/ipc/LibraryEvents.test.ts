import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../../src/shared/ipcChannels'
import { emitLibraryUpdated } from '../../../src/main/ipc/utils/libraryEvents'
import { safeSend } from '../../../src/main/ipc/utils/safeSend'

vi.mock('../../../src/main/ipc/utils/safeSend', () => ({ safeSend: vi.fn() }))

describe('library change publication', () => {
  beforeEach(() => vi.clearAllMocks())

  it('publishes the original scoped event to all desktop targets', () => {
    const windows = [{ webContents: { send: vi.fn() } }, { webContents: { send: vi.fn() } }] as unknown as BrowserWindow[]
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce(windows)
    const event = { type: 'libraryToggle', sourceId: 'source', libraryId: 'library', enabled: false } as const
    emitLibraryUpdated(event)
    expect(safeSend).toHaveBeenCalledExactlyOnceWith(windows, IPC_CHANNELS.libraryUpdated, event)
  })

  it('publishes to the shared transport even without desktop windows', () => {
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([])
    emitLibraryUpdated({ type: 'music' })
    expect(safeSend).toHaveBeenCalledExactlyOnceWith([], IPC_CHANNELS.libraryUpdated, { type: 'music' })
  })
})
