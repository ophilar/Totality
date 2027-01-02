
/**
 * WebServerService
 *
 * Embeds an HTTP + WebSocket server in the main process to serve the
 * Totality UI to web browsers on the LAN.
 *
 * Security:
 * - PIN required by default (enforced — no access without PIN set)
 * - Session tokens bound to originating IP
 * - Rate-limited auth (5 failures → 60s lockout per IP)
 * - Artwork endpoint restricted to known artwork directories only
 * - Sensitive settings (PIN, API keys) blocked from web modification
 * - WebSocket message size limited to 1MB
 * - Security headers on all HTTP responses
 */

import http from 'http'
import https from 'https'
import fs from 'fs'
import path from 'node:path'
import crypto from 'crypto'
import os from 'os'
import { app } from 'electron'
import type { WebSocketServer as WebSocketServerType, WebSocket as WebSocketType } from 'ws'
import { WEB_DENIED_CHANNELS, WEB_PROTECTED_SETTINGS, WEB_SENSITIVE_SETTINGS } from '../../shared/ipcChannelMap'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { decodeRpcArguments } from '../../shared/ipcArguments'
import { getDatabase } from '../database/getDatabase'
import { getCredentialEncryptionService } from './CredentialEncryptionService'
import { SETTING_KEYS } from '../../shared/settingKeys'
import { getLoggingService } from './LoggingService'
import { createAuthenticatedWebRpcEvent, type AuthenticatedWebRpcEvent, type RegisteredIpcHandler } from '../ipc/utils/createHandler'

// Types
interface RpcMessage {
  type: 'rpc'
  id: number
  channel: string
  args: unknown[]
  omittedArgs?: number[]
  token?: string
}

interface AuthMessage {
  type: 'auth'
  pin: string
}

interface Session {
  expiresAt: number
  ip: string
  pinFingerprint: string
}

interface RateLimitEntry {
  failures: number
  lockedUntil: number
  lockoutCount: number
  lastAttemptAt: number
}

type WebMessage = RpcMessage | AuthMessage

interface AuthenticatedWebSocket extends WebSocketType {
  sessionToken?: string
  operationOwnerId?: number
  clientIp?: string
  isAlive?: boolean
}

// MIME types for static file serving
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
}

// Electron WebContents IDs are positive. Negative IDs identify web connections.
let nextWebOwnerId = -1
const DEFAULT_PORT = 9470
const MAX_AUTH_FAILURES = 5
const AUTH_LOCKOUT_MS = 60_000
const DEFAULT_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000
const MAX_WS_MESSAGE_SIZE = 1024 * 1024 // 1MB
const ARTWORK_RATE_LIMIT = 100 // max requests per window
const ARTWORK_RATE_WINDOW_MS = 10_000 // 10 seconds
const MAX_SESSIONS_PER_IP = 10
const SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes

/** Constant-time string comparison to prevent timing attacks on PIN */
function timingSafeCompare(a: string, b: string): boolean {
  // Hash both to ensure equal length for timingSafeEqual
  const hashA = crypto.createHash('sha256').update(a).digest()
  const hashB = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(hashA, hashB)
}

export class WebServerService {
  private httpServer: http.Server | https.Server | null = null
  private httpRedirectServer: http.Server | null = null
  private wss: WebSocketServerType | null = null
  private handlerMap: ReadonlyMap<string, RegisteredIpcHandler>
  private sessions = new Map<string, Session>()
  private sessionPersistence: Promise<void> = Promise.resolve()
  private rateLimits = new Map<string, RateLimitEntry>()
  private artworkRateLimits = new Map<string, { count: number; windowStart: number }>()
  private sessionCleanupTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private cachePruneTimer: ReturnType<typeof setInterval> | null = null
  private readonly imageCacheDir = path.join(app.getPath('userData'), 'image-cache')
  private readonly imageCacheMaxBytes = 500 * 1024 * 1024
  private readonly imageCacheMaxAgeMs = 7 * 24 * 60 * 60 * 1000
  private readonly maxCachedImageBytes = 2 * 1024 * 1024
  private port = DEFAULT_PORT
  private staticRoot: string
  private devServerUrl: string | null = null
  private artworkBasePath: string
  private tlsDir: string

  constructor(handlerMap: ReadonlyMap<string, RegisteredIpcHandler>, devServerUrl?: string) {
    this.handlerMap = handlerMap
    this.devServerUrl = devServerUrl || null
    this.staticRoot = path.join(__dirname, '../../dist')
    this.artworkBasePath = path.join(app.getPath('userData'), 'artwork')
    this.tlsDir = path.join(app.getPath('userData'), 'tls')
  }

  /** Restore only encrypted sessions issued for the currently configured PIN. */
  private async loadPersistedSessions(): Promise<void> {
    const db = getDatabase()
    const stored = await db.getSetting(SETTING_KEYS.web_sessions)
    if (!stored) return

    const encryption = getCredentialEncryptionService()
    if (!encryption.isEncrypted(stored)) {
      await db.deleteSetting(SETTING_KEYS.web_sessions)
      console.warn('[WebServer] Revoked legacy plaintext web sessions')
      return
    }

    let entries: Array<[string, Session]>
    try {
      const plain = await encryption.decrypt(stored)
      if (!plain) throw new Error('decryption returned no data')
      entries = JSON.parse(plain) as Array<[string, Session]>
      if (!Array.isArray(entries) || entries.some((entry) =>
        !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
        !entry[1] || typeof entry[1] !== 'object' ||
        typeof entry[1].expiresAt !== 'number' || typeof entry[1].ip !== 'string' ||
        typeof entry[1].pinFingerprint !== 'string')) {
        throw new Error('session data has an invalid structure')
      }
    } catch (error) {
      this.sessions.clear()
      console.error('[WebServer] Persisted sessions are unreadable; fresh PIN login is required:', error)
      try {
        await db.deleteSetting(SETTING_KEYS.web_sessions)
      } catch (revokeError) {
        console.error('[WebServer] Could not remove unreadable persisted sessions:', revokeError)
      }
      return
    }
    const now = Date.now()
    const pinFingerprint = await this.getPinFingerprint()
    for (const [token, session] of entries) {
      if (session.expiresAt > now && session.pinFingerprint === pinFingerprint) {
        this.sessions.set(token, session)
      }
    }
  }

  private persistSessions(): Promise<void> {
    const persist = async () => {
      if (this.sessions.size === 0) {
        await getDatabase().deleteSetting(SETTING_KEYS.web_sessions)
        return
      }
      const serialized = JSON.stringify(Array.from(this.sessions.entries()))
      const encrypted = await getCredentialEncryptionService().encrypt(serialized)
      await getDatabase().setSetting(SETTING_KEYS.web_sessions, encrypted)
    }
    // Serialize writes so a slow earlier encryption cannot overwrite newer sessions.
    this.sessionPersistence = this.sessionPersistence.then(persist, persist)
    return this.sessionPersistence
  }

  async revokeSessions(): Promise<void> {
    this.sessions.clear()
    for (const client of this.wss?.clients ?? []) client.close(4001, 'Web access credentials or policy changed')
    await this.persistSessions()
  }

  private async getPinFingerprint(): Promise<string> {
    const storedPin = await getDatabase().getSetting(SETTING_KEYS.web_access_pin)
    return crypto.createHash('sha256').update(storedPin || '').digest('hex')
  }

  async start(port?: number): Promise<void> {
    if (this.httpServer) return
    const { WebSocketServer } = await import('ws')

    // Security: require PIN to be set before allowing web access
    if (!await this.isPinRequired()) {
      console.warn('[WebServer] Cannot start: no PIN configured. Set a PIN in Settings → General → Web Access.')
      throw new Error('Web access requires a PIN. Set one in Settings → General → Web Access.')
    }

    this.port = port || await this.getConfiguredPort()
    await this.loadPersistedSessions()

    // Create HTTP or HTTPS server
    const useHttps = await this.isHttpsEnabled()
    if (useHttps) {
      const tlsCert = await this.ensureTlsCertificate()
      this.httpServer = https.createServer(tlsCert, (req, res) => this.handleHttp(req, res))
      console.log('[WebServer] HTTPS enabled')
    } else {
      this.httpServer = http.createServer((req, res) => this.handleHttp(req, res))
    }
    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_WS_MESSAGE_SIZE,
      perMessageDeflate: { threshold: 1024 },
    })

    this.wss.on('connection', async (ws: AuthenticatedWebSocket, req) => {
      // Origin validation — reject connections from unexpected origins (CSRF protection)
      const origin = req.headers.origin
      if (origin) {
        try {
          const originUrl = new URL(origin)
          const requestHost = new URL(`http://${req.headers.host}`).host
          if ((originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
              originUrl.host !== requestHost) {
            console.warn(`[WebServer] Rejected WebSocket from unexpected origin: ${origin}`)
            ws.close(4003, 'Origin not allowed')
            return
          }
        } catch {
          ws.close(4003, 'Invalid origin')
          return
        }
      }

      ws.clientIp = req.socket.remoteAddress || 'unknown'
      if (!await this.isIpAllowed(ws.clientIp)) {
        ws.close(4003, 'IP not allowed')
        return
      }
      ws.isAlive = true
      ws.on('pong', () => { ws.isAlive = true })
      ws.on('message', (data) => {
        void this.handleWebSocket(ws, data).catch(error => {
          console.error('[WebServer] WebSocket request failed:', error)
          ws.send(JSON.stringify({ type: 'error', error: 'Internal server error' }))
        })
      })
      ws.on('close', (code, reason) => {
        getLoggingService().verbose('WebServer', `WebSocket disconnected from ${ws.clientIp} (code: ${code}, reason: ${reason || 'none'}, clients: ${this.wss?.clients.size ?? 0})`)
      })
      ws.on('error', (err) => {
        console.error('[WebServer] WebSocket error:', err.message)
      })
    })

    return new Promise((resolve, reject) => {
      let settled = false
      this.httpServer!.on('error', (err: NodeJS.ErrnoException) => {
        if (!settled) {
          settled = true
          this.httpServer = null
          this.wss = null
          if (err.code === 'EADDRINUSE') {
            console.error(`[WebServer] Port ${this.port} is already in use`)
            reject(new Error(`Port ${this.port} is already in use`))
          } else {
            reject(err)
          }
        } else {
          console.error('[WebServer] Server error:', err.message)
        }
      })

      this.httpServer!.listen(this.port, '0.0.0.0', () => {
        settled = true
      this.heartbeatTimer = setInterval(() => {
        for (const client of this.wss?.clients ?? []) {
          const ws = client as AuthenticatedWebSocket
          if (ws.isAlive === false) {
            ws.terminate()
            continue
          }
          ws.isAlive = false
          ws.ping()
        }
      }, 30_000)

        const proto = useHttps ? 'https' : 'http'
        console.log(`[WebServer] Listening on ${proto}://0.0.0.0:${this.port}`)

        // When HTTPS is enabled, start an HTTP companion on port+1 for cert download + redirect
        if (useHttps) {
          const httpPort = this.port + 1
          this.httpRedirectServer = http.createServer((req, res) => {
            const url = new URL(req.url || '/', `http://${req.headers.host}`)
            // Serve cert download over plain HTTP
            if (url.pathname === '/api/cert') {
              this.handleHttp(req, res)
              return
            }
            // Redirect everything else to HTTPS
            const host = (req.headers.host || '').replace(`:${httpPort}`, `:${this.port}`)
            res.writeHead(302, { Location: `https://${host}${req.url}` })
            res.end()
          })
          this.httpRedirectServer.listen(httpPort, '0.0.0.0', () => {
            console.log(`[WebServer] HTTP cert server on http://0.0.0.0:${httpPort}`)
          })
          this.httpRedirectServer.on('error', () => {
            // Non-critical — HTTPS still works without the HTTP companion
            console.warn(`[WebServer] Could not start HTTP companion on port ${httpPort}`)
          })
        }

        void this.pruneImageCache().catch(error => getLoggingService().warn('WebServer', 'Image cache pruning failed', error))
        this.cachePruneTimer = setInterval(() => {
          void this.pruneImageCache().catch(error => getLoggingService().warn('WebServer', 'Image cache pruning failed', error))
        }, 60 * 60 * 1000)

        // Periodic cleanup of expired sessions
        this.sessionCleanupTimer = setInterval(() => {
          const now = Date.now()
          let expired = false
          for (const [token, session] of this.sessions.entries()) {
            if (session.expiresAt < now) {
              this.sessions.delete(token)
              expired = true
            }
          }
          if (expired) {
            void this.persistSessions().catch(error => {
              console.error('[WebServer] Failed to persist expired-session cleanup:', error)
            })
          }
          // Evict expired rate limit entries
          for (const [ip, entry] of this.rateLimits.entries()) {
            if (now - entry.lastAttemptAt > 24 * 60 * 60 * 1000) this.rateLimits.delete(ip)
          }
          for (const [ip, entry] of this.artworkRateLimits.entries()) {
            if (now - entry.windowStart > ARTWORK_RATE_WINDOW_MS * 2) this.artworkRateLimits.delete(ip)
          }
        }, SESSION_CLEANUP_INTERVAL_MS)

        resolve()
      })
    })
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.cachePruneTimer) {
      clearInterval(this.cachePruneTimer)
      this.cachePruneTimer = null
    }
    if (this.sessionCleanupTimer) {
      clearInterval(this.sessionCleanupTimer)
      this.sessionCleanupTimer = null
    }
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close(1001, 'Server shutting down')
      }
      this.wss.close()
      this.wss = null
    }
    if (this.httpRedirectServer) {
      this.httpRedirectServer.close()
      this.httpRedirectServer = null
    }
    if (this.httpServer) {
      this.httpServer.close()
      this.httpServer = null
    }
    this.sessions.clear()
    console.log('[WebServer] Stopped')
  }

  isRunning(): boolean {
    return this.httpServer !== null && this.httpServer.listening
  }

  getPort(): number {
    return this.port
  }

  getConnectedClients(): number {
    return this.wss ? this.wss.clients.size : 0
  }

  /** Broadcast an event to all authenticated WebSocket clients */
  broadcastEvent(channel: string, ...args: unknown[]): void {
    this.broadcastOwnerEvent(channel, () => args)
  }

  /** Deliver owner-specific snapshots without exposing another client's operations. */
  broadcastOwnerEvent(channel: string, argsForOwner: (id: number) => unknown[]): void {
    if (!this.wss) return
    for (const client of this.wss.clients) {
      const ws = client as AuthenticatedWebSocket
      const session = ws.sessionToken ? this.sessions.get(ws.sessionToken) : undefined
      if (ws.readyState !== ws.OPEN || !session || session.expiresAt <= Date.now() || session.ip !== ws.clientIp) continue
      try {
        ws.operationOwnerId ??= nextWebOwnerId--
        ws.send(JSON.stringify({ type: 'event', channel, args: argsForOwner(ws.operationOwnerId) }))
      } catch (error) {
        // A failed socket must not interrupt delivery to the other clients.
        process.stderr.write(`[WebServer] Event delivery failed: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Security Headers
  // ---------------------------------------------------------------------------

  private setSecurityHeaders(res: http.ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-XSS-Protection', '1; mode=block')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data:; connect-src 'self' ws: wss:; font-src 'self' data:")
  }

  // ---------------------------------------------------------------------------
  // HTTP Handler
  // ---------------------------------------------------------------------------

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
    this.setSecurityHeaders(res)

    const url = new URL(req.url || '/', `http://${req.headers.host}`)

    const clientIp = req.socket.remoteAddress || 'unknown'
    if (!await this.isIpAllowed(clientIp)) {
      res.writeHead(403)
      res.end('IP not allowed')
      return
    }

    // Image proxy — serves Plex/Jellyfin artwork through Totality to avoid mixed content
    if (url.pathname === '/api/proxy-image') {
      await this.handleProxyImage(url, res)
      return
    }

    // Certificate download endpoint — allows users to trust the self-signed cert
    if (url.pathname === '/api/cert') {
      const certPath = path.join(this.tlsDir, 'cert.pem')
      if (fs.existsSync(certPath)) {
        const cert = fs.readFileSync(certPath)
        res.writeHead(200, {
          'Content-Type': 'application/x-pem-file',
          'Content-Disposition': 'attachment; filename="totality-cert.pem"',
        })
        res.end(cert)
      } else {
        res.writeHead(404)
        res.end('No certificate')
      }
      return
    }

    // Artwork endpoint — restricted to app's artwork directory, rate-limited
    if (url.pathname === '/api/artwork') {
      this.handleArtwork(url, res, req.socket.remoteAddress)
      return
    }

    // In dev mode, proxy to Vite dev server for hot-reloading
    if (this.devServerUrl) {
      this.proxyToDevServer(req, res)
      return
    }

    // Serve static files from dist/
    this.serveStatic(url.pathname, res)
    } catch (err) {
      console.error('[WebServer] HTTP handler error:', err)
      if (!res.headersSent) {
        res.writeHead(500)
        res.end('Internal Server Error')
      }
    }
  }

  private handleArtwork(url: URL, res: http.ServerResponse, clientIp?: string): void {
    // Rate limit artwork requests per IP
    const ip = clientIp || 'unknown'
    const now = Date.now()
    const rateEntry = this.artworkRateLimits.get(ip) || { count: 0, windowStart: now }
    if (now - rateEntry.windowStart > ARTWORK_RATE_WINDOW_MS) {
      rateEntry.count = 0
      rateEntry.windowStart = now
    }
    rateEntry.count++
    this.artworkRateLimits.set(ip, rateEntry)
    if (rateEntry.count > ARTWORK_RATE_LIMIT) {
      res.writeHead(429)
      res.end('Too many requests')
      return
    }

    const filePath = url.searchParams.get('path')
    if (!filePath) {
      res.writeHead(400)
      res.end('Missing path parameter')
      return
    }

    // Validate file extension
    const ext = path.extname(filePath).toLowerCase()
    const allowedExts = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tiff']
    if (!allowedExts.includes(ext)) {
      res.writeHead(403)
      res.end('Forbidden file type')
      return
    }

    // Security: only serve files from the app's artwork directory
    const resolved = path.resolve(filePath)
    const normalizedArtwork = path.resolve(this.artworkBasePath)
    if (!resolved.startsWith(normalizedArtwork + path.sep) && resolved !== normalizedArtwork) {
      console.warn(`[WebServer] Blocked artwork request outside allowed directory: ${filePath}`)
      res.writeHead(403)
      res.end('Forbidden')
      return
    }

    fs.readFile(resolved, (err, data) => {
      if (err) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=86400',
      })
      res.end(data)
    })
  }

  private async handleProxyImage(url: URL, res: http.ServerResponse): Promise<void> {
    const imageUrl = url.searchParams.get('url')
    if (!imageUrl) {
      res.writeHead(400)
      res.end('Missing url parameter')
      return
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(imageUrl)
    } catch {
      res.writeHead(400)
      res.end('Invalid URL')
      return
    }

    const trustedOrigin = await this.getTrustedProxyImageOrigin(parsedUrl)
    if (!trustedOrigin) {
      res.writeHead(403)
      res.end('URL not allowed')
      return
    }

    const requestUrlObject = new URL(trustedOrigin)
    requestUrlObject.pathname = parsedUrl.pathname
    requestUrlObject.search = parsedUrl.search
    const isPlex = requestUrlObject.hostname.endsWith('.plex.direct') || requestUrlObject.searchParams.has('X-Plex-Token')
    if (isPlex && !parsedUrl.searchParams.has('width')) {
      requestUrlObject.searchParams.set('width', '300')
      requestUrlObject.searchParams.set('height', '450')
    }
    if (requestUrlObject.pathname.includes('/Items/') && requestUrlObject.pathname.includes('/Images/') && !requestUrlObject.searchParams.has('maxWidth')) {
      requestUrlObject.searchParams.set('maxWidth', '600')
    }

    const requestUrl = requestUrlObject.toString()
    const cacheKey = crypto.createHash('sha256').update(requestUrl).digest('hex')
    const cachePath = path.join(this.imageCacheDir, `${cacheKey}.jpg`)
    try {
      const stat = fs.statSync(cachePath)
      if (stat.isFile() && Date.now() - stat.mtimeMs < this.imageCacheMaxAgeMs) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(stat.size), 'Cache-Control': 'private, max-age=86400' })
        const stream = fs.createReadStream(cachePath)
        stream.on('error', error => {
          getLoggingService().warn('WebServer', 'Image cache read failed', error)
          res.destroy(error)
        })
        stream.pipe(res)
        return
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const fetcher = requestUrlObject.protocol === 'https:' ? https : http
    const proxyReq = fetcher.get(requestUrl, proxyRes => {
      const contentType = proxyRes.headers['content-type'] || 'application/octet-stream'
      res.writeHead(proxyRes.statusCode || 502, {
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=86400',
      })
      const chunks: Buffer[] = []
      let bytes = 0
      const cacheable = proxyRes.statusCode === 200 && contentType.toLowerCase().startsWith('image/jpeg')
      proxyRes.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (cacheable && bytes <= this.maxCachedImageBytes) chunks.push(chunk)
      })
      proxyRes.on('end', () => {
        if (!cacheable || bytes > this.maxCachedImageBytes) return
        const tempPath = `${cachePath}.${crypto.randomUUID()}.tmp`
        void fs.promises.mkdir(this.imageCacheDir, { recursive: true })
          .then(() => fs.promises.writeFile(tempPath, Buffer.concat(chunks)))
          .then(() => fs.promises.rename(tempPath, cachePath))
          .catch(error => {
            getLoggingService().warn('WebServer', 'Image cache write failed', error)
            void fs.promises.rm(tempPath, { force: true }).catch(cleanupError =>
              getLoggingService().warn('WebServer', 'Image cache cleanup failed', cleanupError))
          })
      })
      proxyRes.on('error', error => {
        getLoggingService().warn('WebServer', 'Upstream image stream failed', error)
        res.destroy(error)
      })
      proxyRes.pipe(res)
    })
    proxyReq.on('error', error => {
      getLoggingService().warn('WebServer', 'Image proxy request failed', error)
      if (!res.headersSent) {
        res.writeHead(502)
        res.end('Failed to fetch image')
      } else res.destroy(error)
    })
    proxyReq.setTimeout(30000, () => proxyReq.destroy(new Error('Image request timed out')))
  }

  private async getTrustedProxyImageOrigin(requestUrl: URL): Promise<string | null> {
    if (!['http:', 'https:'].includes(requestUrl.protocol)) return null
    const trustedOrigins = new Set(['https://image.tmdb.org', 'https://coverartarchive.org'])
    const sources = await getDatabase().getEnabledMediaSources()
    for (const source of sources) {
      const config = JSON.parse(source.connection_config) as Record<string, unknown>
      const configuredUrls = [config.serverUrl, config.host].flatMap((value, index) => {
        if (typeof value !== 'string' || !value) return []
        const url = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`
        if (!URL.canParse(url)) return []
        const configuredUrl = new URL(url)
        if (index === 1 && typeof config.port === 'number' && !configuredUrl.port) configuredUrl.port = String(config.port)
        return [configuredUrl]
      })
      for (const configuredUrl of configuredUrls) trustedOrigins.add(configuredUrl.origin)
    }
    return [...trustedOrigins].find(origin => origin === requestUrl.origin) ?? null
  }

  private async pruneImageCache(): Promise<void> {
    let names: string[]
    try {
      names = await fs.promises.readdir(this.imageCacheDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const files = await Promise.all(names.map(async name => {
      const filePath = path.join(this.imageCacheDir, name)
      const stat = await fs.promises.stat(filePath)
      return { filePath, size: stat.size, age: stat.mtimeMs }
    }))
    let total = files.reduce((sum, file) => sum + file.size, 0)
    for (const file of files.sort((a, b) => a.age - b.age)) {
      if (Date.now() - file.age <= this.imageCacheMaxAgeMs && total <= this.imageCacheMaxBytes) break
      await fs.promises.rm(file.filePath)
      total -= file.size
    }
  }

  private proxyToDevServer(req: http.IncomingMessage, res: http.ServerResponse): void {
    const target = new URL(this.devServerUrl!)
    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )
    proxyReq.on('error', () => {
      res.writeHead(502)
      res.end('Dev server unavailable')
    })
    req.pipe(proxyReq)
  }

  private serveStatic(pathname: string, res: http.ServerResponse): void {
    let filePath = path.join(this.staticRoot, pathname === '/' ? 'index.html' : pathname)

    // Security: prevent path traversal
    if (!filePath.startsWith(this.staticRoot)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        filePath = path.join(this.staticRoot, 'index.html')
        fs.readFile(filePath, (err2, data) => {
          if (err2) {
            res.writeHead(404)
            res.end('Not found')
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(data)
        })
        return
      }

      const ext = path.extname(filePath).toLowerCase()
      const contentType = MIME_TYPES[ext] || 'application/octet-stream'
      const isHashed = /\.[a-f0-9]{8,}\./i.test(path.basename(filePath))
      const cacheControl = isHashed
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=0, must-revalidate'

      fs.readFile(filePath, (err2, data) => {
        if (err2) {
          res.writeHead(500)
          res.end('Internal Server Error')
          return
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
        })
        res.end(data)
      })
    })
  }

  // ---------------------------------------------------------------------------
  // WebSocket Handler
  // ---------------------------------------------------------------------------

  private async handleWebSocket(ws: AuthenticatedWebSocket, rawData: unknown): Promise<void> {
    let msg: WebMessage
    try {
      msg = JSON.parse(String(rawData))
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }))
      return
    }

    if (msg.type === 'auth') {
      try {
        await this.handleAuth(ws, msg as AuthMessage)
      } catch (error) {
        console.error('[WebServer] Failed to process authentication:', error)
        ws.send(JSON.stringify({ type: 'auth', success: false, error: 'Web access authentication is unavailable' }))
      }
      return
    }

    if (msg.type === 'rpc') {
      const rpc = msg as RpcMessage

      // Always require authentication
      if (ws.sessionToken && ws.sessionToken !== rpc.token) {
        ws.close(4001, 'Session changed; reconnect')
        return
      }
      if (!rpc.token || !await this.isValidSession(rpc.token, ws.clientIp)) {
        if (ws.sessionToken) ws.close(4001, 'Session revoked')
        ws.sessionToken = undefined
        ws.send(JSON.stringify({ type: 'response', id: rpc.id, error: 'Unauthorized' }))
        return
      }

      ws.sessionToken = rpc.token
      await this.handleRpc(ws, rpc)
      return
    }

    ws.send(JSON.stringify({ type: 'error', error: 'Unknown message type' }))
  }

  private async isIpAllowed(ip: string): Promise<boolean> {
    const setting = await getDatabase().getSetting(SETTING_KEYS.web_access_ip_allowlist)
    if (!setting?.trim()) return true
    const normalized = ip.replace(/^::ffff:/, '')
    return setting.split(',').map(value => value.trim()).filter(Boolean).includes(normalized)
  }

  private async handleAuth(ws: AuthenticatedWebSocket, msg: AuthMessage): Promise<void> {
    const ip = ws.clientIp || 'unknown'
    if (ws.sessionToken) {
      ws.close(4001, 'Reconnect before authenticating again')
      return
    }

    // Check rate limit
    const limit = this.rateLimits.get(ip)
    if (limit && limit.lockedUntil > Date.now()) {
      const remaining = Math.ceil((limit.lockedUntil - Date.now()) / 1000)
      ws.send(JSON.stringify({ type: 'auth', success: false, error: `Too many attempts. Try again in ${remaining}s` }))
      return
    }

    // Validate PIN (always required) — uses constant-time comparison
    // getSetting already decrypts sensitive settings.
    const storedPin = await getDatabase().getSetting(SETTING_KEYS.web_access_pin)
    if (!storedPin || !timingSafeCompare(msg.pin, storedPin)) {
      const entry = this.rateLimits.get(ip) || { failures: 0, lockedUntil: 0, lockoutCount: 0, lastAttemptAt: Date.now() }
      entry.lastAttemptAt = Date.now()
      entry.failures++
      if (entry.failures >= MAX_AUTH_FAILURES) {
        entry.lockoutCount++
        const lockoutDuration = entry.lockoutCount >= 3 ? 24 * 60 * 60 * 1000
          : entry.lockoutCount === 2 ? 15 * 60 * 1000 : AUTH_LOCKOUT_MS
        entry.lockedUntil = Date.now() + lockoutDuration
        entry.failures = 0
        console.warn(`[WebServer] Auth lockout for IP ${ip} — ${MAX_AUTH_FAILURES} failed attempts`)
      }
      this.rateLimits.set(ip, entry)
      ws.send(JSON.stringify({ type: 'auth', success: false, error: 'Invalid PIN' }))
      return
    }

    // Success — clear rate limit
    this.rateLimits.delete(ip)

    // Purge expired sessions for this IP before checking limit
    const now = Date.now()
    for (const [token, session] of this.sessions.entries()) {
      if (session.ip === ip && session.expiresAt < now) {
        this.sessions.delete(token)
      }
    }

    // If still over limit, revoke the oldest session instead of blocking
    const ipSessions: Array<[string, Session]> = []
    for (const [token, session] of this.sessions.entries()) {
      if (session.ip === ip) ipSessions.push([token, session])
    }
    if (ipSessions.length >= MAX_SESSIONS_PER_IP) {
      // Remove the oldest session to make room
      ipSessions.sort((a, b) => a[1].expiresAt - b[1].expiresAt)
      this.sessions.delete(ipSessions[0][0])
    }

    // Bind the token to the PIN actually validated, not a later settings value.
    const pinFingerprint = crypto.createHash('sha256').update(storedPin).digest('hex')
    const timeout = await this.getSessionTimeout()
    if (pinFingerprint !== await this.getPinFingerprint() || !await this.isIpAllowed(ip) || ws.readyState !== ws.OPEN) throw new Error('Web access policy changed during authentication')
    const token = crypto.randomUUID()
    this.sessions.set(token, { expiresAt: Date.now() + timeout, ip, pinFingerprint })
    try {
      await this.persistSessions()
    } catch (error) {
      this.sessions.delete(token)
      throw error
    }
    if (!await this.isValidSession(token, ip) || ws.readyState !== ws.OPEN) throw new Error('Web session was revoked during authentication')
    ws.sessionToken = token
    ws.send(JSON.stringify({ type: 'auth', success: true, token }))
    getLoggingService().verbose('WebServer', `Authenticated client from ${ip}`)
  }

  private async handleRpc(ws: AuthenticatedWebSocket, msg: RpcMessage): Promise<void> {
    const { id, channel } = msg
    let args: unknown[]
    try {
      args = decodeRpcArguments(msg.args, msg.omittedArgs)
    } catch (error) {
      ws.send(JSON.stringify({ type: 'response', id, error: error instanceof Error ? error.message : String(error) }))
      return
    }

    // Check denylist
    if (WEB_DENIED_CHANNELS.has(channel)) {
      ws.send(JSON.stringify({ type: 'response', id, error: 'Not available in web mode' }))
      return
    }

    // Block modification of protected settings
    if (channel === IPC_CHANNELS.dbSetSetting && args.length >= 1) {
      const settingKey = args[0] as string
      if (WEB_PROTECTED_SETTINGS.has(settingKey)) {
        ws.send(JSON.stringify({ type: 'response', id, error: 'Cannot modify this setting from web' }))
        return
      }
    }

    // Look up handler
    const handler = this.handlerMap.get(channel)
    if (!handler) {
      ws.send(JSON.stringify({ type: 'response', id, error: `Unknown channel: ${channel}` }))
      return
    }

    try {
      const token = ws.sessionToken
      const result = await handler(this.createRpcEvent(ws), ...args)
      if (!token || ws.sessionToken !== token || !await this.isValidSession(token, ws.clientIp) || ws.readyState !== ws.OPEN) return

      // Strip connection_config from source responses (contains passwords/tokens)
      let sanitizedResult = result
      if (channel === IPC_CHANNELS.dbGetSetting && WEB_SENSITIVE_SETTINGS.has(args[0] as string)) {
        sanitizedResult = result ? '__set__' : null
      }
      if (channel === IPC_CHANNELS.sourcesList) {
        if (Array.isArray(sanitizedResult)) {
          sanitizedResult = sanitizedResult.map((source: Record<string, unknown>) => ({ ...source, connection_config: '{}' }))
        }
      }

      // Strip sensitive settings from getAllSettings response
      if (channel === IPC_CHANNELS.dbGetAllSettings && sanitizedResult && typeof sanitizedResult === 'object') {
        const filtered = { ...(sanitizedResult as Record<string, string>) }
        for (const key of WEB_SENSITIVE_SETTINGS) {
          if (key in filtered) filtered[key] = ''
        }
        sanitizedResult = filtered
      }

      ws.send(JSON.stringify({ type: 'response', id, result: sanitizedResult }))
    } catch (err) {
      // Sanitize error — never expose stack traces or internal details to web clients
      console.error(`[WebServer] RPC error on ${channel}:`, err)
      ws.send(JSON.stringify({ type: 'response', id, error: 'Internal error' }))
    }
  }

  private createRpcEvent(ws: AuthenticatedWebSocket): AuthenticatedWebRpcEvent {
    ws.operationOwnerId ??= nextWebOwnerId--
    const token = ws.sessionToken
    const canSend = () => {
      const session = token ? this.sessions.get(token) : undefined
      return ws.readyState === ws.OPEN && ws.sessionToken === token &&
        !!session && session.expiresAt > Date.now() && session.ip === ws.clientIp
    }
    return createAuthenticatedWebRpcEvent({
      id: ws.operationOwnerId,
      once: (_event, listener) => { ws.once('close', listener) },
      removeListener: (_event, listener) => { ws.removeListener('close', listener) },
      send: (eventChannel: string, ...eventArgs: unknown[]) => {
        if (canSend()) {
          ws.send(JSON.stringify({ type: 'event', channel: eventChannel, args: eventArgs }))
        }
      },
      isDestroyed: () => !canSend(),
    })
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async isPinRequired(): Promise<boolean> {
    const pin = await getDatabase().getSetting(SETTING_KEYS.web_access_pin)
    return !!pin && pin.trim().length > 0
  }

  private async getConfiguredPort(): Promise<number> {
    const port = await getDatabase().getSetting(SETTING_KEYS.web_access_port)
    const parsed = port ? parseInt(port, 10) : NaN
    return parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT
  }

  private async getSessionTimeout(): Promise<number> {
    const timeout = await getDatabase().getSetting(SETTING_KEYS.web_access_session_timeout)
    const parsed = timeout ? parseInt(timeout, 10) : NaN
    return parsed > 0 ? parsed : DEFAULT_SESSION_TIMEOUT_MS
  }

  private async isValidSession(token: string, clientIp?: string): Promise<boolean> {
    const session = this.sessions.get(token)
    if (!session) return false
    const pinFingerprint = await this.getPinFingerprint()
    const allowed = await this.isIpAllowed(session.ip)
    if (this.sessions.get(token) !== session) return false
    if (!allowed || session.pinFingerprint !== pinFingerprint || session.expiresAt <= Date.now()) {
      this.sessions.delete(token)
      void this.persistSessions().catch(error => console.error('[WebServer] Failed to persist expired session:', error))
      return false
    }
    // Verify token is being used from the same IP it was issued to
    if (clientIp && session.ip !== clientIp) {
      console.warn(`[WebServer] Session token used from different IP: issued to ${session.ip}, used from ${clientIp}`)
      this.sessions.delete(token)
      void this.persistSessions().catch(error => console.error('[WebServer] Failed to persist revoked session:', error))
      return false
    }
    return true
  }

  private async isHttpsEnabled(): Promise<boolean> {
    const setting = await getDatabase().getSetting(SETTING_KEYS.web_access_https)
    return setting !== 'false' // Default to true
  }

  private async ensureTlsCertificate(): Promise<{ key: string; cert: string }> {
    const keyPath = path.join(this.tlsDir, 'key.pem')
    const certPath = path.join(this.tlsDir, 'cert.pem')

    // Reuse existing certificate if it exists
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      return {
        key: fs.readFileSync(keyPath, 'utf-8'),
        cert: fs.readFileSync(certPath, 'utf-8'),
      }
    }

    console.log('[WebServer] Generating self-signed TLS certificate...')
    fs.mkdirSync(this.tlsDir, { recursive: true })

    const notAfter = new Date()
    notAfter.setFullYear(notAfter.getFullYear() + 10)

    // Collect all local IPv4 addresses for SANs
    const altNames: Array<{ type: 2; value: string } | { type: 7; ip: string }> = [
      { type: 2, value: 'localhost' },
      { type: 7, ip: '127.0.0.1' },
      { type: 7, ip: '0.0.0.0' },
    ]
    const interfaces = os.networkInterfaces()
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          altNames.push({ type: 7, ip: iface.address })
        }
      }
    }
    console.log(`[WebServer] Certificate SANs: ${altNames.map(a => 'ip' in a ? a.ip : a.value).join(', ')}`)

    const attrs = [{ name: 'commonName', value: 'Muximality' }]
    const selfsigned = (await import('selfsigned')).default
    const pems = await selfsigned.generate(attrs, {
      algorithm: 'sha256',
      keySize: 2048,
      notAfterDate: notAfter,
      extensions: [
        { name: 'basicConstraints', cA: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    })

    fs.writeFileSync(keyPath, pems.private, { mode: 0o600 })
    fs.writeFileSync(certPath, pems.cert, { mode: 0o644 })
    console.log('[WebServer] Self-signed TLS certificate generated')

    return { key: pems.private, cert: pems.cert }
  }
}

// Singleton
let instance: WebServerService | null = null

export function initWebServerService(handlerMap: ReadonlyMap<string, RegisteredIpcHandler>, devServerUrl?: string): WebServerService {
  instance = new WebServerService(handlerMap, devServerUrl)
  return instance
}

export function getWebServerService(): WebServerService | null {
  return instance
}
