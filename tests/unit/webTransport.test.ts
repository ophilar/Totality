import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'

class TestSocket {
  static current: TestSocket
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  constructor() { TestSocket.current = this }
  emit(channel: string, ...args: unknown[]) {
    this.onmessage?.({ data: JSON.stringify({ type: 'event', channel, args }) })
  }
}

describe('web transport event subscription parity', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('retains independent subscriptions and makes cleanup idempotent, including aliases', async () => {
    const browser = {} as Window
    vi.stubGlobal('window', browser)
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' })
    vi.stubGlobal('sessionStorage', { getItem: () => null })
    vi.stubGlobal('WebSocket', TestSocket)
    const { initWebTransport } = await import('../../src/renderer/src/services/webTransport')
    const initialization = initWebTransport()
    TestSocket.current.onopen?.()
    await initialization

    const callback = vi.fn()
    const first = browser.electronAPI.onTranscodingProgress(callback)
    const second = browser.electronAPI.onProgress(callback)
    const event = { requestId: 'request', mediaItemId: 1, progress: 50 }
    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, event)
    expect(callback).toHaveBeenCalledTimes(2)
    first()
    first()
    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, event)
    expect(callback).toHaveBeenCalledTimes(3)
    second()
    const third = browser.electronAPI.onTranscodingProgress(callback)
    second()
    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, event)
    expect(callback).toHaveBeenCalledTimes(4)
    third()
    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, event)
    expect(callback).toHaveBeenCalledTimes(4)
  })
})
