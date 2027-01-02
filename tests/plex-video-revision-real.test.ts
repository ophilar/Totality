import { afterEach, expect, test, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import Database from 'better-sqlite3'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BetterSQLiteService, getBetterSQLiteService } from '../src/main/database/BetterSQLiteService'
import { PlexProvider } from '../src/main/providers/plex/PlexProvider'
import { plexVideoRevision } from '../src/main/providers/plex/PlexVideoRevision'
import type { PlexMediaItem } from '../src/main/types/plex'

const host = vi.hoisted(() => ({ directory: '' }))
// Electron-run-as-Node has no application userData API. Isolate only that host path,
// as in the existing native SQLite harness; provider, HTTP client, analyzer and SQLite are real.
vi.mock('electron', () => ({ app: { getPath: () => host.directory || tmpdir() } }))
let directory: string | undefined
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

const item: PlexMediaItem = {
  ratingKey: 'film', key: '/library/metadata/film', guid: 'plex://movie/film', type: 'movie', title: 'Movie',
  updatedAt: 1700000000, addedAt: 1690000000, duration: 1000,
  Media: [1, 2].map(id => ({ id, duration: 1000, bitrate: 10000, width: 1920, height: 1080,
    aspectRatio: 1.78, audioChannels: 2, audioCodec: 'aac', videoCodec: 'h264', videoResolution: '1080',
    container: 'mkv', videoFrameRate: '24p', Part: [{ id, key: `/library/parts/${id}`, duration: 1000,
      file: `/movies/film-${id}.mkv`, size: 1000000, container: 'mkv', Stream: [
        { id: id * 10, streamType: 1, index: 0, codec: 'h264', bitrate: 9500, width: 1920, height: 1080 },
        { id: id * 10 + 1, streamType: 2, index: 1, codec: 'aac', bitrate: 128, channels: 2 },
      ] }] })),
}

test('exact secondary version replacement invalidates revision without timestamp change; unavailable is never reusable', () => {
  const original = plexVideoRevision(item)
  expect(original).toBeDefined()
  expect(plexVideoRevision(structuredClone(item))).toBe(original)
  const changed = structuredClone(item)
  changed.Media![1].Part![0].size += 1
  expect(plexVideoRevision(changed)).not.toBe(original)
  changed.Media![1].Part!.push({ ...changed.Media![1].Part![0], id: 99 })
  expect(plexVideoRevision(changed)).toBeUndefined()
  expect(plexVideoRevision({ ...item, Media: undefined })).toBeUndefined()
  expect(plexVideoRevision({ ...item, Media: [] })).toBeUndefined()
  const duplicate = structuredClone(item)
  duplicate.Media![1].id = duplicate.Media![0].id
  expect(plexVideoRevision(duplicate)).toBeUndefined()
  const missing = structuredClone(item)
  missing.Media![1].Part![0].file = ''
  expect(plexVideoRevision(missing)).toBeUndefined()
})

test('real SQLite revision evidence is exact-scoped, persists separately from processing timestamps, and revokes on file mutation', () => {
  directory = mkdtempSync(join(tmpdir(), 'totality-plex-revision-'))
  const path = join(directory, 'test.db')
  const db = new BetterSQLiteService(path)
  try {
    db.initialize()
    const connection = new Database(path)
    try {
      const insert = connection.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)')
      insert.run('source-a', 'plex', 'Source A')
      insert.run('source-b', 'plex', 'Source B')
    } finally { connection.close() }
    const signature = plexVideoRevision(item)!
    const base = { plex_id: 'film', title: 'Movie', type: 'movie' as const, source_type: 'plex' as const,
      file_path: '/movies/film-1.mkv', file_size_bytes: 1000000, duration_ms: 1000, resolution: '1080p',
      width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 10000, audio_codec: 'aac',
      audio_channels: 2, audio_bitrate_kbps: 128 }
    const id = db.upsertMediaItem({ ...base, source_id: 'source-a', library_id: 'library-a' })
    db.upsertMediaItem({ ...base, source_id: 'source-b', library_id: 'library-a' })
    const versions = item.Media!.map(media => ({ media_item_id: id, version_source: `plex_media_${media.id}`,
      file_path: media.Part![0].file, file_size_bytes: media.Part![0].size, duration_ms: item.duration,
      resolution: '1080p', width: media.width, height: media.height, video_codec: media.videoCodec,
      video_bitrate_kbps: media.bitrate, audio_codec: media.audioCodec, audio_channels: media.audioChannels,
      audio_bitrate_kbps: 128, container: media.container }))
    db.syncMediaItemVersions(id, versions)
    const before = db.getMediaItem(id)?.updated_at
    expect(() => db.recordPlexVideoRevision('source-a', 'library-a', 'film', signature, versions.slice(0, 1))).toThrow('persisted file inventory differs')
    expect(db.getPlexVideoRevisions('source-a', 'library-a').size).toBe(0)
    db.recordPlexVideoRevision('source-a', 'library-a', 'film', signature, versions)
    expect(db.getPlexVideoRevisions('source-a', 'library-a').get('film')).toBe(signature)
    expect(db.getPlexVideoRevisions('source-b', 'library-a').size).toBe(0)
    expect(db.getPlexVideoRevisions('source-a', 'library-b').size).toBe(0)
    expect(db.getMediaItem(id)?.updated_at).toBe(before)
    db.close()
    db.initialize()
    expect(db.getPlexVideoRevisions('source-a', 'library-a').get('film')).toBe(signature)
    db.upsertMediaItemVersion({ ...versions[1], file_size_bytes: 1000001 })
    expect(db.getPlexVideoRevisions('source-a', 'library-a').size).toBe(0)
    expect(() => db.recordPlexVideoRevision('source-a', 'library-a', 'film', signature, versions)).toThrow('persisted file inventory differs')
    db.syncMediaItemVersions(id, versions)
    db.recordPlexVideoRevision('source-a', 'library-a', 'film', signature, versions)
    db.upsertMediaItem({ ...base, source_id: 'source-a', library_id: 'library-a', file_size_bytes: 1000001 })
    expect(db.getPlexVideoRevisions('source-a', 'library-a').size).toBe(0)
  } finally { db.close() }
})


// Synthetic protocol fixture based on the existing Plex type/JSON contract; no
// recorded live Plex body is present in this repository. This is real loopback
// HTTP parsing, provider execution, scoring and database persistence, not a live Plex claim.
test('Plex scan uses complete paginated inventories, reuses only exact revisions and rejects failed/partial inventory', async () => {
  host.directory = mkdtempSync(join(tmpdir(), 'totality-plex-provider-'))
  const database = getBetterSQLiteService()
  database.initialize()
  const sourceId = 'provider-plex-real-test'
  const libraryId = 'movies'
  const connection = new Database(database.getDbPath())
  try {
    connection.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)')
      .run(sourceId, 'plex', 'Loopback protocol fixture')
  } finally { connection.close() }
  const provider = new PlexProvider({ sourceId, connectionConfig: { token: 'loopback-protocol-token' } })
  const second = structuredClone(item)
  second.ratingKey = 'film-2'; second.key = '/library/metadata/film-2'; second.title = 'Movie Two'
  second.Media!.forEach(media => { media.id += 10; media.Part![0].id += 10; media.Part![0].file += '.second' })
  let listing = [structuredClone(item), second]
  let mode = 'normal'
  const requests: Array<{ path: string; offset: number; query: string }> = []
  const respond = (response: import('node:http').ServerResponse, value: unknown, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(value))
  }
  const page = (metadata: PlexMediaItem[], totalSize: number) => ({ MediaContainer: { Metadata: metadata, size: metadata.length, totalSize } })
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const offset = Number(request.headers['x-plex-container-start'] ?? 0)
    requests.push({ path: url.pathname, offset, query: url.search })
    if (url.pathname === `/library/sections/${libraryId}/all`) {
      if (mode === 'cancel') provider.cancelScan()
      if (mode === 'empty') return respond(response, page([], 0))
      if (mode === 'malformed') return respond(response, {})
      if (mode === 'partial-page') return respond(response, page(offset === 0 ? [listing[0]] : [], listing.length))
      if (mode === 'duplicate') return respond(response, page([listing[0]], listing.length))
      if (mode === 'empty-show') return respond(response, page([{ ...listing[0], ratingKey: 'show', type: 'show' }], 1))
      return respond(response, page(listing.slice(offset, offset + 1), listing.length))
    }
    if (url.pathname === '/library/metadata/show/allLeaves') return respond(response, page([], 0))
    if (url.pathname === '/library/metadata/show') return respond(response, page([{ ...listing[0], ratingKey: 'show', type: 'show' }], 1))
    const entry = listing.find(value => url.pathname === `/library/metadata/${value.ratingKey}`)
    if (entry) {
      if (mode === 'detail-http-error') return respond(response, {}, 503)
      if (mode === 'missing-detail') return respond(response, page([], 0))
      if (mode === 'missing-media') return respond(response, page([{ ...entry, Media: undefined }], 1))
      if (mode === 'partial-detail') return respond(response, page([{ ...entry, Media: entry.Media!.slice(0, 1) }], 1))
      return respond(response, page([entry], 1))
    }
    return respond(response, {}, 404)
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  provider.setSelectedServer({ name: 'Plex protocol fixture', host: '127.0.0.1', port, machineIdentifier: 'fixture', version: 'fixture',
    scheme: 'http', address: '127.0.0.1', uri: `http://127.0.0.1:${port}`, connectionType: 'local', owned: true, accessToken: 'loopback-protocol-token' })
  const scan = async (forceFullScan = false) => {
    requests.length = 0
    return provider.scanLibrary(libraryId, { sinceTimestamp: new Date('2026-01-01'), forceFullScan })
  }
  const details = () => requests.filter(request => request.path.startsWith('/library/metadata/'))
  const assertCompletePages = () => {
    const pages = requests.filter(request => request.path === `/library/sections/${libraryId}/all`)
    expect(pages.map(request => request.offset)).toEqual([0, 1])
    expect(pages.every(request => !request.query)).toBe(true)
  }
  const stored = () => database.getMediaItemByProviderId(item.ratingKey, sourceId)!
  const versions = () => database.getMediaItemVersions(stored().id!)
  const saveCheckpointSentinel = () => {
    const raw = new Database(database.getDbPath())
    try { raw.prepare('UPDATE media_sources SET last_scan_at = ? WHERE source_id = ?').run('2000-01-01 00:00:00', sourceId) }
    finally { raw.close() }
  }
  // Check the nonsecret checkpoint directly. Loading a source connection would
  // ask OS credential storage for data this assertion neither needs nor owns.
  const readSourceCheckpoint = () => {
    const raw = new Database(database.getDbPath(), { readonly: true })
    try { return raw.prepare('SELECT last_scan_at FROM media_sources WHERE source_id = ?').pluck().get(sourceId) }
    finally { raw.close() }
  }
  try {
    await database.setSetting('quality_video_weight', '65')
    expect(await database.getSettingsByPrefix('quality_')).toMatchObject({ quality_video_weight: '65' })
    let result = await scan(true)
    expect(result.errors).toEqual([])
    expect(result.success).toBe(true)
    expect(result.itemsAdded).toBe(2)
    assertCompletePages(); expect(details()).toHaveLength(2)
    expect(database.getQualityScoreByMediaId(stored().id!)).not.toBeNull()
    expect(versions()).toHaveLength(2)
    const priorSignature = database.getPlexVideoRevisions(sourceId, libraryId).get(item.ratingKey)
    expect(priorSignature).toBeDefined()
    result = await scan()
    expect(result.errors).toEqual([]); expect(result.itemsScanned).toBe(0)
    assertCompletePages(); expect(details()).toHaveLength(0)
    const changed = structuredClone(listing[0])
    changed.Media![1].Part![0].size += 1
    listing[0] = changed
    result = await scan()
    expect(result.errors).toEqual([]); expect(result.itemsUpdated).toBe(1)
    assertCompletePages(); expect(details().map(request => request.path)).toEqual(['/library/metadata/film'])
    expect(database.getPlexVideoRevisions(sourceId, libraryId).get(item.ratingKey)).not.toBe(priorSignature)
    expect(versions().find(version => version.version_source === 'plex_media_2')?.file_size_bytes).toBe(1000001)
    result = await scan(true)
    expect(result.errors).toEqual([]); expect(details()).toHaveLength(2); assertCompletePages()

    for (const failure of ['empty', 'malformed', 'partial-page', 'duplicate', 'detail-http-error', 'missing-detail', 'missing-media', 'partial-detail', 'empty-show', 'cancel']) {
      mode = failure
      saveCheckpointSentinel()
      const before = versions().map(version => [version.version_source, version.file_size_bytes])
      result = await scan(true)
      expect(result.success, failure).toBe(false)
      if (failure === 'cancel') expect(result.cancelled).toBe(true)
      else expect(result.errors.length, failure).toBeGreaterThan(0)
      expect(database.getMediaItemByProviderId(second.ratingKey, sourceId), failure).not.toBeNull()
      expect(versions().map(version => [version.version_source, version.file_size_bytes]), failure).toEqual(before)
      expect(readSourceCheckpoint(), failure).toBe('2000-01-01 00:00:00')
      if (['detail-http-error', 'missing-detail', 'missing-media', 'partial-detail'].includes(failure))
        expect(database.getPlexVideoRevisions(sourceId, libraryId).has(item.ratingKey), failure).toBe(false)
    }
    mode = 'normal'
    result = await scan()
    expect(result.errors).toEqual([]); expect(result.success).toBe(true)
    expect(database.getPlexVideoRevisions(sourceId, libraryId).has(item.ratingKey)).toBe(true)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    database.close()
    rmSync(host.directory, { recursive: true, force: true })
  }
})
