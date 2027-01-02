import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import type { ElectronAPI } from '../../src/preload/index'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'
import { openWebTransport } from '../../src/renderer/src/services/webTransport'

describe('web transport over real loopback WebSocket', () => {
  let server: WebSocketServer | undefined
  let transport: Awaited<ReturnType<typeof openWebTransport>> | undefined

  afterEach(async () => {
    transport?.close()
    transport = undefined
    if (server) {
      const closing = new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()))
      for (const socket of server.clients) socket.terminate()
      await closing
      server = undefined
    }
  })

  async function openLoopback() {
    // Actual Node WebSocket, actual Node sessionStorage and existing ws server.
    // No browser state or socket behavior is substituted.
    sessionStorage.removeItem('web_session_token')
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback server address unavailable')
    const connection = once(server, 'connection')
    transport = await openWebTransport(`ws://127.0.0.1:${address.port}`)
    const [socket] = await connection as [ServerSocket]
    return { api: transport.api as ElectronAPI, socket, server, transport }
  }

  async function request(socket: ServerSocket) {
    const [message] = await once(socket, 'message')
    return JSON.parse(String(message)) as { id: number; channel: string }
  }

  function emit(socket: ServerSocket, message: unknown) {
    socket.send(JSON.stringify(message))
  }

  it('rejects malformed incoming messages without consuming an outstanding RPC or dispatching invalid events', async () => {
    const { api, socket } = await openLoopback()
    const calls: unknown[] = []
    const unsubscribe = api.onTranscodingProgress(event => calls.push(event))
    const received = request(socket)
    const response = api.getAppVersion()
    const { id, channel } = await received
    expect(channel).toBe(IPC_CHANNELS.appGetVersion)
    emit(socket, null)
    emit(socket, { type: 'event', channel: IPC_CHANNELS.transcodingProgress, args: 'invalid' })
    emit(socket, { type: 'response', id, error: {} })
    emit(socket, { type: 'response', id: String(id), result: 'wrong id' })
    const event = { requestId: 'request', mediaItemId: 1, progress: 50 }
    emit(socket, { type: 'event', channel: IPC_CHANNELS.transcodingProgress, args: [event] })
    emit(socket, { type: 'response', id, result: '1.0.0' })
    await expect(response).resolves.toBe('1.0.0')
    expect(calls).toEqual([event])
    unsubscribe()
  })

  it('reconnects with monotonic request IDs and ignores stale responses', async () => {
    const { api, socket, server: host, transport: connection } = await openLoopback()
    const receiving = request(socket)
    const oldRequest = api.getAppVersion()
    const rejected = expect(oldRequest).rejects.toThrow('WebSocket connection closed')
    const { id: firstId } = await receiving
    const reconnecting = once(host, 'connection')
    socket.close(1012, 'Service restart')
    await rejected
    const [next] = await reconnecting as [ServerSocket]
    const deadline = Date.now() + 1000
    while (!connection.isConnected() && Date.now() < deadline) await delay(10)
    expect(connection.isConnected()).toBe(true)
    const receivingNext = request(next)
    const currentRequest = api.getAppVersion()
    const { id: nextId } = await receivingNext
    expect(nextId).toBeGreaterThan(firstId)
    emit(next, { type: 'response', id: firstId, result: 'stale' })
    emit(next, { type: 'response', id: nextId, result: 'current' })
    await expect(currentRequest).resolves.toBe('current')
    connection.close()
    await expect(api.getAppVersion()).rejects.toThrow('WebSocket transport closed')
  })
})
