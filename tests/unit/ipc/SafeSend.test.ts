import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { BrowserWindow } from 'electron'

const { broadcastEvent, isRunning } = vi.hoisted(() => ({ broadcastEvent: vi.fn(), isRunning: vi.fn() }))
vi.mock('../../../src/main/services/WebServerService', () => ({
  getWebServerService: () => ({ broadcastEvent, isRunning }),
}))
import { safeSend } from '../../../src/main/ipc/utils/safeSend'

describe('shared desktop and web event delivery', () => {
  beforeEach(() => { vi.clearAllMocks(); isRunning.mockReturnValue(true) })

  function windowWith(send: ReturnType<typeof vi.fn>): BrowserWindow {
    return { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as BrowserWindow
  }

  it('delivers the same event once to both transports', () => {
    const send = vi.fn()
    const payload = { value: 1 }
    expect(safeSend(windowWith(send), 'event', payload)).toBe(true)
    expect(send).toHaveBeenCalledExactlyOnceWith('event', payload)
    expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith('event', payload)
  })

  it('delivers to web clients when no desktop window exists', () => {
    expect(safeSend(null, 'event', 2)).toBe(false)
    expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith('event', 2)
  })

  it('still delivers to web clients when desktop delivery fails', () => {
    const send = vi.fn(() => { throw new Error('window closed') })
    expect(safeSend(windowWith(send), 'event', 3)).toBe(false)
    expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith('event', 3)
  })

  it('delivers a multi-window event once per desktop and once to web clients', () => {
    const first = vi.fn()
    const second = vi.fn()
    const closed = vi.fn(() => { throw new Error('window closed') })
    expect(safeSend([windowWith(first), windowWith(closed), windowWith(second)], 'event', 5)).toBe(true)
    expect(first).toHaveBeenCalledExactlyOnceWith('event', 5)
    expect(second).toHaveBeenCalledExactlyOnceWith('event', 5)
    expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith('event', 5)
  })

  it('delivers a multi-window event to web clients even with zero desktop windows', () => {
    expect(safeSend([], 'event', 6)).toBe(false)
    expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith('event', 6)
  })

  it('does not broadcast when web access is stopped', () => {
    isRunning.mockReturnValue(false)
    const send = vi.fn()
    expect(safeSend(windowWith(send), 'event', 4)).toBe(true)
    expect(broadcastEvent).not.toHaveBeenCalled()
  })
})
