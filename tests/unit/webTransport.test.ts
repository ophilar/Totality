import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'
import { decodeRpcArguments } from '../../src/shared/ipcArguments'
import type { ElectronAPI } from '../../src/preload/index'

class TestSocket {
  static current: TestSocket
  static OPEN = 1
  readyState = TestSocket.OPEN
  sent: Array<{ id: number; channel: string; args: unknown[]; omittedArgs?: number[] }> = []
  send(data: string) {
    const request = JSON.parse(data)
    this.sent.push(request)
    this.onmessage?.({ data: JSON.stringify({ type: 'response', id: request.id, result: null }) })
  }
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

  it('snapshots subscriptions when callbacks subscribe or unsubscribe during dispatch', async () => {
    const browser = {} as { electronAPI: ElectronAPI }
    vi.stubGlobal('window', browser)
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' })
    vi.stubGlobal('sessionStorage', { getItem: () => null })
    vi.stubGlobal('WebSocket', TestSocket)
    const { initWebTransport } = await import('../../src/renderer/src/services/webTransport')
    const initialization = initWebTransport()
    TestSocket.current.onopen?.()
    await initialization

    const calls: string[] = []
    const added = () => calls.push('added')
    let unsubscribeSecond: () => void
    const unsubscribeFirst = browser.electronAPI.onTranscodingProgress(() => {
      calls.push('first')
      unsubscribeFirst()
      unsubscribeSecond()
      browser.electronAPI.onTranscodingProgress(added)
    })
    unsubscribeSecond = browser.electronAPI.onTranscodingProgress(() => calls.push('second'))

    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, {})
    expect(calls).toEqual(['first', 'second'])
    TestSocket.current.emit(IPC_CHANNELS.transcodingProgress, {})
    expect(calls).toEqual(['first', 'second', 'added'])
  })

  it('retains independent subscriptions and makes cleanup idempotent, including aliases', async () => {
    const browser = {} as { electronAPI: ElectronAPI }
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


describe('web RPC argument parity', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('sends the same positional and object arguments as desktop', async () => {
    const browser = {} as { electronAPI: ElectronAPI }
    vi.stubGlobal('window', browser)
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' })
    vi.stubGlobal('sessionStorage', { getItem: () => null })
    vi.stubGlobal('WebSocket', TestSocket)
    const { initWebTransport } = await import('../../src/renderer/src/services/webTransport')
    const initialization = initWebTransport()
    TestSocket.current.onopen?.()
    await initialization

    await browser.electronAPI.seriesGetEpisodes('tmdb:42', undefined, 'library')
    await browser.electronAPI.duplicatePlaybackTargetProfile('profile', 'Copy')
    await browser.electronAPI.startOptimizationCalibration('request', true)
    await browser.electronAPI.clientLog('info', 'Test', 'Message')
    await browser.electronAPI.setSelectedGpu(null)
    await browser.electronAPI.musicGetAlbumsByArtist(42)
    await browser.electronAPI.musicGetTracksByAlbum(17)
    await browser.electronAPI.refreshCapabilities()
    await browser.electronAPI.getMediaItemsSlim(undefined)
    await browser.electronAPI.seriesAnalyzeByIdentity('tmdb:42', 'source', 'library')
    await browser.electronAPI.taskQueueGetTaskHistory()
    await browser.electronAPI.taskQueueGetMonitoringHistory()
    await browser.electronAPI.taskQueueClearTaskHistory()
    await browser.electronAPI.taskQueueClearMonitoringHistory()
    await browser.electronAPI.seriesGetEpisodesByIdentity('Show', 'source', 'tmdb:42', 'library')
    await browser.electronAPI.sourcesGetEnabled()

    expect(TestSocket.current.sent.map(request => [request.channel, decodeRpcArguments(request.args, request.omittedArgs)])).toEqual([
      [IPC_CHANNELS.seriesGetEpisodes, ['tmdb:42', undefined, undefined, 'library']],
      [IPC_CHANNELS.dbPlaybackTargetProfilesDuplicate, [{ sourceId: 'profile', name: 'Copy' }]],
      [IPC_CHANNELS.transcodingStartCalibration, [{ requestId: 'request', includeAv1: true }]],
      [IPC_CHANNELS.logsClientLog, [{ level: 'info', source: 'Test', message: 'Message' }]],
      [IPC_CHANNELS.transcodingSetSelectedGpu, [null]],
      [IPC_CHANNELS.musicGetAlbums, [{ artistId: 42 }]],
      [IPC_CHANNELS.musicGetTracks, [{ albumId: 17 }]],
      [IPC_CHANNELS.transcodingGetCapabilities, [true]],
      [IPC_CHANNELS.dbGetMediaItems, [undefined, 'card']],
      [IPC_CHANNELS.seriesAnalyze, ['tmdb:42', 'source', 'library']],
      [IPC_CHANNELS.taskQueueGetHistory, ['task']],
      [IPC_CHANNELS.taskQueueGetHistory, ['monitoring']],
      [IPC_CHANNELS.taskQueueClearHistory, ['task']],
      [IPC_CHANNELS.taskQueueClearHistory, ['monitoring']],
      [IPC_CHANNELS.seriesGetEpisodes, ['Show', 'source', 'tmdb:42', 'library']],
      [IPC_CHANNELS.sourcesList, [undefined, true]],
    ])
  })

  it('rejects malformed omitted argument positions and preserves explicit nulls', () => {
    expect(decodeRpcArguments([null, null], [1])).toEqual([null, undefined])
    expect(() => decodeRpcArguments(['value'], [0])).toThrow()
    expect(() => decodeRpcArguments([null], [1])).toThrow()
    expect(() => decodeRpcArguments([null], [0, 0])).toThrow()
  })
})
