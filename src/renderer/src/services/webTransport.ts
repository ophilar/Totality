/**
 * WebSocket Transport for Web Mode
 *
 * When running in a browser (not Electron), this module creates a WebSocket
 * connection to the host app and installs a proxy on window.electronAPI that
 * routes all IPC calls over the WebSocket.
 */

import { RPC_CHANNEL_MAP, EVENT_CHANNEL_MAP, WEB_DENIED_CHANNELS } from '../../../shared/ipcChannelMap'
import { IPC_CHANNELS } from '../../../shared/ipcChannels'
import { RPC_ARGUMENTS, encodeRpcArguments } from '../../../shared/ipcArguments'

// Image URL fields that may contain local server URLs needing proxy
const IMAGE_URL_FIELDS = new Set([
  'poster_url', 'thumb_url', 'episode_thumb_url', 'artwork_url',
  'season_poster_url', 'art_url',
])

// Check if a URL needs proxying (anything that isn't a public CDN)
function needsProxy(url: string): boolean {
  try {
    const u = new URL(url)
    const h = u.hostname
    // Don't proxy well-known public CDNs — they work directly from the browser
    if (h === 'image.tmdb.org' || h.endsWith('.tmdb.org')) return false
    // Proxy everything else: Plex (*.plex.direct, local IPs), Jellyfin, Emby, Kodi, etc.
    return true
  } catch {
    return false
  }
}

// Rewrite local artwork URLs to go through the proxy
function rewriteImageUrls(data: unknown): unknown {
  if (data === null || data === undefined || typeof data !== 'object') return data

  if (Array.isArray(data)) {
    return data.map(rewriteImageUrls)
  }

  const obj = data as Record<string, unknown>
  let changed = false
  const result: Record<string, unknown> = {}

  for (const key of Object.keys(obj)) {
    const val = obj[key]
    if (IMAGE_URL_FIELDS.has(key) && typeof val === 'string' && val && needsProxy(val)) {
      result[key] = `/api/proxy-image?url=${encodeURIComponent(val)}`
      changed = true
    } else if (typeof val === 'object' && val !== null) {
      result[key] = rewriteImageUrls(val)
      changed = true
    } else {
      result[key] = val
    }
  }

  return changed ? result : data
}

let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
let activeTransport: symbol | undefined
let requestId = 0
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
type EventListener = (...args: unknown[]) => void
const eventListeners = new Map<string, Set<EventListener>>()
let sessionToken: string | null = null
let authPromise: { resolve: (token: string) => void; reject: (e: Error) => void } | null = null
// Auth callback for future use (e.g., auto-showing login screen)
// let onAuthRequired: ((authenticate: (pin: string) => Promise<string>) => void) | null = null

function getWsUrl(): string {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${location.host}`
}

function connect(endpoint: string, transport: symbol): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint)
    ws = socket

    socket.onopen = () => {
      if (ws !== socket) {
        reject(new Error('WebSocket connection superseded'))
        return
      }
      // Try to restore session
      const stored = sessionStorage.getItem('web_session_token')
      if (stored) {
        sessionToken = stored
      }
      resolve()
      if (sessionToken) {
        void sendRpc(IPC_CHANNELS.taskQueueGetState, []).then(state => {
          dispatchEvent(IPC_CHANNELS.taskQueueUpdated, [state])
        }).catch(error => {
          console.error('[WebTransport] Failed to refresh task queue after reconnect:', error)
        })
      }
    }

    socket.onmessage = (event) => {
      if (ws !== socket) return
      try {
        const data = JSON.parse(event.data)
        handleMessage(data)
      } catch (error) {
        console.error('[WebTransport] Invalid incoming message:', error)
      }
    }

    socket.onclose = (event) => {
      if (ws !== socket) return
      ws = null
      const error = new Error(`WebSocket connection closed (${event.code})`)
      reject(error)
      rejectPending(error)
      // Reconnect after delay
      if (activeTransport !== transport) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        if (!ws && activeTransport === transport) {
          connect(endpoint, transport).catch(error => console.error('[WebTransport] Reconnection failed:', error))
        }
      }, 3000)
    }

    socket.onerror = () => {
      if (ws !== socket) return
      reject(new Error('WebSocket connection failed'))
    }
  })
}

function rejectPending(error: Error): void {
  for (const request of pending.values()) request.reject(error)
  pending.clear()
  authPromise?.reject(error)
  authPromise = null
}

function handleMessage(message: unknown): void {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error('Invalid WebSocket message')
  }
  const data = message as Record<string, unknown>
  switch (data.type) {
    case 'response': {
      if (typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id <= 0 ||
          (data.error !== undefined && typeof data.error !== 'string')) {
        throw new Error('Invalid WebSocket response')
      }
      const p = pending.get(data.id)
      if (p) {
        pending.delete(data.id)
        if (typeof data.error === 'string') {
          p.reject(new Error(data.error))
        } else {
          p.resolve(rewriteImageUrls(data.result))
        }
      }
      break
    }

    case 'event': {
      if (typeof data.channel !== 'string' || !Array.isArray(data.args)) {
        throw new Error('Invalid WebSocket event')
      }
      dispatchEvent(data.channel, data.args)
      break
    }

    case 'auth': {
      if (typeof data.success !== 'boolean' ||
          (data.success && (typeof data.token !== 'string' || !data.token)) ||
          (!data.success && typeof data.error !== 'string')) {
        throw new Error('Invalid WebSocket authentication response')
      }
      if (!authPromise) return
      if (data.success && typeof data.token === 'string') {
        sessionToken = data.token
        sessionStorage.setItem('web_session_token', sessionToken)
        authPromise?.resolve(sessionToken)
        authPromise = null
      } else {
        authPromise.reject(new Error(String(data.error)))
        authPromise = null
      }
      break
    }
    case 'error': {
      if (typeof data.error !== 'string') throw new Error('Invalid WebSocket error')
      console.error('[WebTransport] Server error:', data.error)
      break
    }
    default:
      throw new Error('Unknown WebSocket message type')
  }
}

function dispatchEvent(channel: string, args: unknown[]): void {
  const listeners = eventListeners.get(channel)
  if (!listeners) return
  // Snapshot registrations: subscription changes during dispatch affect the next event.
  for (const callback of Array.from(listeners)) {
    try {
      callback(...args)
    } catch (error) {
      console.error('[WebTransport] Event listener error:', error)
    }
  }
}

function sendRpc(channel: string, args: readonly unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected'))
      return
    }
    const id = ++requestId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({
      type: 'rpc',
      id,
      channel,
      ...encodeRpcArguments(args),
      token: sessionToken,
    }))
  })
}

export function authenticate(pin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected'))
      return
    }
    authPromise = { resolve, reject }
    ws.send(JSON.stringify({ type: 'auth', pin }))
  })
}

// export function setAuthRequiredCallback(cb: (authenticate: (pin: string) => Promise<string>) => void): void {
//   onAuthRequired = cb
// }

export function isAuthenticated(): boolean {
  return sessionToken !== null
}

export function isWebMode(): boolean {
  return typeof (window as { electronAPI?: unknown }).electronAPI === 'undefined'
    || (window as { __webMode?: boolean }).__webMode === true
}

/**
 * Initialize web transport: connect WebSocket, install proxy on window.electronAPI
 */
export async function openWebTransport(endpoint: string): Promise<{
  api: unknown
  isConnected: () => boolean
  close: () => void
}> {
  if (activeTransport !== undefined) throw new Error('WebSocket transport is already active')
  const transport = Symbol('web-transport')
  activeTransport = transport
  const close = () => {
    if (activeTransport !== transport) return
    activeTransport = undefined
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
    const socket = ws
    ws = null
    rejectPending(new Error('WebSocket transport closed'))
    eventListeners.clear()
    socket?.close()
    sessionToken = null
  }
  try {
    await connect(endpoint, transport)
  } catch (error) {
    close()
    throw error
  }

  // Try authenticating with stored token by making a test RPC
  if (sessionToken) {
    try {
      await sendRpc(IPC_CHANNELS.appGetVersion, [])
      // Token is valid
    } catch (error) {
      if (error instanceof Error && error.message === 'Unauthorized') {
        sessionToken = null
        sessionStorage.removeItem('web_session_token')
        console.info('[WebTransport] Stored web session expired; authentication is required')
      } else {
        console.error('[WebTransport] Failed to validate stored web session:', error)
      }
    }
  }

  return {
    api: createApiProxy(transport),
    isConnected: () => activeTransport === transport && ws?.readyState === WebSocket.OPEN,
    close,
  }
}

export async function initWebTransport(): Promise<void> {
  const transport = await openWebTransport(getWsUrl())
  // The browser owns the lifetime of this connection.
  ;(window as { electronAPI?: unknown }).electronAPI = transport.api
  ;(window as { __webMode?: boolean }).__webMode = true
}

function createApiProxy(transport: symbol): unknown {
  return new Proxy({}, {
    get(_target, prop: string) {
      // appReady is a no-op in web mode
      if (prop === 'appReady') {
        return () => {}
      }

      // Event listener methods (on*)
      if (prop in EVENT_CHANNEL_MAP) {
        const channel = EVENT_CHANNEL_MAP[prop]
        return (callback: EventListener) => {
          if (activeTransport !== transport) throw new Error('WebSocket transport closed')
          let listeners = eventListeners.get(channel)
          if (!listeners) {
            listeners = new Set<EventListener>()
            eventListeners.set(channel, listeners)
          }
          // Each subscription owns a separate registration, as in Electron.
          const listener: EventListener = (...args) => callback(...args)
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0 && eventListeners.get(channel) === listeners) {
              eventListeners.delete(channel)
            }
          }
        }
      }

      // RPC methods
      if (prop in RPC_CHANNEL_MAP) {
        const channel = RPC_CHANNEL_MAP[prop]
        if (WEB_DENIED_CHANNELS.has(channel)) return () => Promise.reject(new Error('Not available in web mode'))
        const encode = Object.hasOwn(RPC_ARGUMENTS, prop)
          ? RPC_ARGUMENTS[prop as keyof typeof RPC_ARGUMENTS] as (...args: never[]) => readonly unknown[]
          : undefined
        return (...args: unknown[]) => activeTransport === transport
          ? sendRpc(channel, encode ? encode(...args as never[]) : args)
          : Promise.reject(new Error('WebSocket transport closed'))
      }

      // Unknown method — return a function that rejects
      return (..._args: unknown[]) => {
        console.warn(`[WebTransport] Unknown API method: ${prop}`)
        return Promise.reject(new Error(`${prop} is not available in web mode`))
      }
    },
  })
}
