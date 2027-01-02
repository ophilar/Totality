import { afterEach, expect, test, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QualityScore } from '../src/main/types/database'
import { matchesActiveWishlistItem } from '../src/shared/wishlistIdentity'
import { BetterSQLiteService } from '../src/main/database/BetterSQLiteService'
import { beginCollectionAnalysisScope, finishCollectionAnalysisScope, qualifyCollectionInventory } from '../src/main/services/MovieCollectionCompleteness'
import { createOptimStreamObservationStore } from '../src/main/services/transcoding/OptimStreamObservationStore'
import { LEGACY_VMAF_AUDIT } from '../src/main/services/OptimizationMetricBasis'

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))

let temporaryDirectory: string | undefined

afterEach(() => {
  if (temporaryDirectory) {
    rmSync(temporaryDirectory, { recursive: true, force: true })
    temporaryDirectory = undefined
  }
})

test('upgrades a real upstream 0.4.2 database and preserves user data', () => {
  const schema = readFileSync(new URL('./fixtures/database/upstream-0.4.2.sql', import.meta.url), 'utf8')

  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-upgrade-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')

  const original = new Database(databasePath)
  try {
    original.exec(schema)
    original.prepare(
      'INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)',
    ).run('upgrade-source', 'plex', 'Legacy Source')
    original.prepare(`INSERT INTO media_items (
      source_id, source_type, library_id, plex_id, title, type,
      file_path, file_size, duration, resolution, width, height,
      video_codec, video_bitrate, audio_codec, audio_channels, audio_bitrate
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'upgrade-source', 'plex', 'films', 'legacy-film',
      'Persisted Movie', 'movie', '/legacy/movie.mkv', 12345,
      7200, '1080p', 1920, 1080, 'H264', 6000, 'AAC', 2, 192,
    )
    original.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'upgrade_integrity_sentinel', 'retained',
    )
  } finally {
    original.close()
  }

  const service = new BetterSQLiteService(databasePath)
  try {
    service.initialize()
  } finally {
    service.close()
  }

  const upgraded = new Database(databasePath, { readonly: true, fileMustExist: true })
  try {
    expect(upgraded.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(upgraded.pragma('foreign_key_check')).toEqual([])
    expect(upgraded.prepare(
      "SELECT value FROM settings WHERE key = 'upgrade_integrity_sentinel'",
    ).get()).toEqual({ value: 'retained' })
    expect(upgraded.prepare(
      'SELECT source_id, display_name FROM media_sources WHERE source_id = ?',
    ).get('upgrade-source')).toEqual({
      source_id: 'upgrade-source', display_name: 'Legacy Source',
    })
    expect(upgraded.prepare(
      'SELECT plex_id, title, file_path FROM media_items WHERE source_id = ?',
    ).get('upgrade-source')).toEqual({
      plex_id: 'legacy-film', title: 'Persisted Movie', file_path: '/legacy/movie.mkv',
    })
    expect(upgraded.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
    ).get('idx_wishlist_items_status')).toEqual({ name: 'idx_wishlist_items_status' })
  } finally {
    upgraded.close()
  }
})

test('global TV search returns the series TMDB identity using production SQLite and FTS5', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-global-search-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')
  const service = new BetterSQLiteService(databasePath)

  try {
    service.initialize()
    const database = new Database(databasePath)
    try {
      database.prepare(`INSERT INTO media_sources (source_id, source_type, display_name)
        VALUES (?, ?, ?)`).run('search-source', 'plex', 'Search Source')
      database.prepare(`INSERT INTO media_items (
        source_id, source_type, plex_id, title, type, file_path, series_title,
        file_size_bytes, duration_ms, resolution, width, height, video_codec, video_bitrate_kbps,
        audio_codec, audio_channels, audio_bitrate_kbps, season_number, episode_number,
        tmdb_id, series_tmdb_id, series_identity_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('search-source', 'plex', 'episode-1', 'Pilot', 'episode', '/shows/example-s01e01.mkv', 'Example Series',
          1, 3_600_000, '1080p', 1920, 1080, 'H264', 5000, 'AAC', 2, 192, 1, 1, '111', '999', 'tmdb:999')
    } finally {
      database.close()
    }

    const results = service.globalSearch('Example Series')
    expect(results.tvShows).toHaveLength(1)
    expect(results.tvShows[0].tmdb_id).toBe('999')
  } finally {
    service.close()
  }
})


test('dashboard lifecycle uses exact registered source links and includes old recorded completion', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-lifecycle-'))
  const databasePath = join(temporaryDirectory, 'lifecycle.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  try {
    for (const source of ['source-a', 'source-b']) {
      inspect.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)').run(source, 'plex', source)
    }
    const media = (source_id: string) => service.upsertMediaItem({
      source_id, source_type: 'plex', library_id: 'films', plex_id: 'same-provider-item', title: 'Same title',
      type: 'movie', file_path: '/' + source_id + '/movie.mkv', file_size_bytes: 10000, duration_ms: 1000,
      resolution: '1080p', width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 6000,
      audio_codec: 'aac', audio_channels: 2, audio_bitrate_kbps: 192, tmdb_id: '42',
    })
    const a = media('source-a'), b = media('source-b')
    const add = inspect.prepare(`INSERT INTO wishlist_items
      (media_type,title,reason,tmdb_id,media_item_id,status,added_at,completed_at)
      VALUES ('movie','Same title','upgrade','42',?,?, '2000-01-01',?)`)
    add.run(a, 'active', null)
    add.run(b, 'completed', '2000-01-02')
    add.run(null, 'active', null)
    add.run(999999, 'completed', '2000-01-02')
    const selected = service.getDashboardLifecycle('source-a')
    expect(selected.sourceId).toBe('source-a')
    expect(selected.libraryStats.totalMovies).toBe(1)
    expect(selected.wishlist.totals).toEqual({ missing: 0, upgrade: 4, active: 2, completed: 2, total: 4 })
    expect(selected.wishlist.linked).toEqual([{ media_type: 'movie', reason: 'upgrade', status: 'active', count: 1 }])
    expect(selected.wishlist.unassigned.reduce((n, row) => n + row.count, 0)).toBe(2)
    expect(selected.wishlist.otherLinkedCount).toBe(1)
    const other = service.getDashboardLifecycle('source-b')
    expect(other.wishlist.linked).toEqual([{ media_type: 'movie', reason: 'upgrade', status: 'completed', count: 1 }])
    expect(other.wishlist.otherLinkedCount).toBe(1)
    const all = service.getDashboardLifecycle()
    expect(all.sourceId).toBeNull()
    expect(all.libraryStats.totalMovies).toBe(2)
    expect(all.wishlist.linked.reduce((n, row) => n + row.count, 0)).toBe(2)
    expect(all.wishlist.otherLinkedCount).toBe(0)
  } finally {
    inspect.close()
    service.close()
  }
})

test('commits reviewed queue admission and terminal outcomes on the production SQLite driver', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-native-queue-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  const key = 'transcoding.preflight.native'
  const initial = JSON.stringify({ result: { preflightId: 'native', batchId: 'batch-native', queuedTaskIds: [] } })
  const admitted = JSON.stringify({ result: { preflightId: 'native', batchId: 'batch-native', queuedTaskIds: ['task-native'], queuedAttempts: { 7: { taskId: 'task-native', status: 'queued' } } } })
  const pending = { taskId: 'task-native', type: 'transcode', label: 'Film', createdAt: '2026-01-01T00:00:00Z' }
  const terminal = { ...pending, mediaItemId: 7, batchId: 'batch-native', preflightId: 'native', status: 'cancelled', completedAt: '2026-01-01T00:01:00Z' }
  try {
    inspect.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, initial)
    inspect.exec("CREATE TRIGGER reject_pending BEFORE INSERT ON pending_tasks BEGIN SELECT RAISE(ABORT, 'pending rejected'); END")
    expect(() => service.savePendingTasks([pending], true, [], { key, expected: initial, value: admitted })).toThrow('pending rejected')
    expect(service.getRawSetting(key)).toBe(initial)
    expect(service.getPendingTasks()).toEqual([])
    inspect.exec('DROP TRIGGER reject_pending')
    service.savePendingTasks([pending], true, [], { key, expected: initial, value: admitted })
    expect(service.getRawSetting(key)).toBe(admitted)
    expect(service.getPendingTasks().map(task => task.taskId)).toEqual(['task-native'])
    inspect.exec("CREATE TRIGGER reject_terminal BEFORE INSERT ON task_history BEGIN SELECT RAISE(ABORT, 'terminal rejected'); END")
    expect(() => service.savePendingTasks([], true, [terminal])).toThrow('terminal rejected')
    expect(service.getRawSetting(key)).toBe(admitted)
    expect(service.getPendingTasks()).toHaveLength(1)
    inspect.exec('DROP TRIGGER reject_terminal')
    service.savePendingTasks([], true, [terminal])
    expect(service.getPendingTasks()).toEqual([])
    expect(JSON.parse(service.getRawSetting(key)!).result.queuedAttempts[7]).toEqual({ taskId: 'task-native', status: 'cancelled' })
    expect(service.getTaskHistory()[0]).toMatchObject({ taskId: 'task-native', status: 'cancelled' })
    expect(inspect.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(inspect.pragma('foreign_key_check')).toEqual([])
  } finally {
    inspect.close()
    service.close()
  }
})

test('clears only the exact preflight request artifacts through the shared production database operation', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-preflight-cleanup-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  try {
    const keys = [
      'transcoding.backgroundPreflight.request',
      'transcoding.preflightCheckpoint.request.7',
      'transcoding.preflightCheckpoint.request.8',
      'transcoding.backgroundPreflight.request-other',
      'transcoding.preflightCheckpoint.request-other.7',
      'transcoding.preflight.request',
    ]
    const insert = inspect.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    for (const key of keys) insert.run(key, 'evidence')

    service.clearPreflightRequestArtifacts('request')
    for (const key of keys.slice(0, 3)) expect(service.getRawSetting(key)).toBeNull()
    for (const key of keys.slice(3)) expect(service.getRawSetting(key)).toBe('evidence')

    service.savePendingTasks([], false, [{
      taskId: 'terminal-request', type: 'optimization-preflight', label: 'Review',
      createdAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z',
      status: 'completed', preflightRequestId: 'request-other',
    }])
    expect(service.getRawSetting(keys[3])).toBeNull()
    expect(service.getRawSetting(keys[4])).toBeNull()
    expect(service.getRawSetting(keys[5])).toBe('evidence')
  } finally {
    inspect.close()
    service.close()
  }
})

test('publication persists verified output size and current stream metadata through the typed database accessor', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-publication-metadata-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  try {
    inspect.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)').run('publication-source', 'plex', 'Test Source')
    const row = inspect.prepare(`INSERT INTO media_items (
      source_id, source_type, plex_id, title, type, file_path, file_size_bytes, duration_ms,
      resolution, width, height, video_codec, video_bitrate_kbps, audio_codec, audio_channels,
      audio_bitrate_kbps, subtitle_tracks
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'publication-source', 'plex', 'film-1', 'Film', 'movie', '/old.mkv', 10000, 1000,
      '1080p', 1920, 1080, 'h264', 6000, 'aac', 2, 192, '[{"index":5,"codec":"subrip"}]',
    )
    const id = Number(row.lastInsertRowid)
    const analysis = {
      success: true, filePath: '/temporary.mkv', fileSizeBytes: 7000, durationMs: 1000,
      sourceFingerprint: { size: 7000, mtimeMs: 1, sha256: 'a'.repeat(64) },
      video: { index: 0, codec: 'hevc', width: 1920, height: 1080, bitrateKbps: 4000 },
      audioTracks: [{ index: 1, codec: 'aac', channels: 2, bitrateKbps: 128, isDefault: true, hasObjectAudio: false }],
      subtitleTracks: [],
    }
    const score: QualityScore = {
      media_item_id: id, quality_tier: '1080p', tier_quality: 'HIGH', tier_score: 85, bitrate_tier_score: 86, audio_tier_score: 82,
      overall_score: 85, resolution_score: null, bitrate_score: null, audio_score: null, savings_coverage: 'insufficient',
      video_savings_bytes: 0, estimated_savings_bytes: null, is_low_quality: false, needs_upgrade: false,
      issues: '[]', created_at: '', updated_at: '',
    }
    service.upsertQualityScore({ ...score, tier_score: 55, estimated_savings_bytes: 3000 })
    const edition = (file_path: string, is_best: boolean) => ({
      media_item_id: id, version_source: 'test', file_path, file_size_bytes: 10000, duration_ms: 1000,
      resolution: '1080p', width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 6000,
      audio_codec: 'aac', audio_channels: 2, audio_bitrate_kbps: 192, is_best,
    })
    const oldVersionId = service.upsertMediaItemVersion(edition('/old.mkv', true))
    service.upsertMediaItemVersion(edition('/sibling.mkv', false))
    const sibling = service.getMediaItemVersions(id).find(v => v.file_path === '/sibling.mkv')
    inspect.exec("CREATE TRIGGER reject_publication BEFORE UPDATE ON media_items WHEN NEW.file_path = '/new.mkv' BEGIN SELECT RAISE(ABORT, 'publication rejected'); END")
    expect(() => service.media.updatePathAndStats(id, '/old.mkv', '/new.mkv', analysis, score)).toThrow('publication rejected')
    expect(service.getMediaItemVersions(id).find(v => v.id === oldVersionId)?.file_path).toBe('/old.mkv')
    expect(service.getMediaItem(id)?.file_path).toBe('/old.mkv')
    expect(service.getQualityScore(id)?.tier_score).toBe(55)
    inspect.exec("DROP TRIGGER reject_publication")
    inspect.exec("CREATE TRIGGER reject_publication_score BEFORE UPDATE ON quality_scores BEGIN SELECT RAISE(ABORT, 'score rejected'); END")
    expect(() => service.media.updatePathAndStats(id, '/old.mkv', '/new.mkv', analysis, score)).toThrow('score rejected')
    expect(service.getMediaItem(id)?.file_path).toBe('/old.mkv')
    expect(service.getMediaItemVersions(id).find(v => v.id === oldVersionId)?.file_path).toBe('/old.mkv')
    expect(service.getQualityScore(id)?.tier_score).toBe(55)
    inspect.exec("DROP TRIGGER reject_publication_score")
    service.media.updatePathAndStats(id, '/old.mkv', '/new.mkv', analysis, score)
    expect(service.getMediaItemVersions(id).find(v => v.id === oldVersionId)).toMatchObject({ file_path: '/new.mkv', file_size_bytes: 7000, video_codec: 'hevc', is_best: true, tier_score: 85, bitrate_tier_score: 86, audio_tier_score: 82 })
    expect(service.getQualityScore(id)).toMatchObject({ tier_score: 85, estimated_savings_bytes: null })
    expect(service.getMediaItemVersions(id).find(v => v.file_path === '/sibling.mkv')).toEqual(sibling)
    // Recovery repeats the exact source/target transition without creating another edition.
    service.media.updatePathAndStats(id, '/old.mkv', '/new.mkv', analysis, score)
    expect(service.getMediaItemVersions(id)).toHaveLength(2)
    expect(() => service.media.updatePathAndStats(id, '/new.mkv', '/sibling.mkv', analysis, score)).toThrow('conflicting or missing edition ownership')
    expect(() => service.media.updatePathAndStats(id, '/unrelated.mkv', '/another.mkv', analysis, score)).toThrow('no longer owns')
    const updated = service.getMediaItem(id)!
    expect(updated).toMatchObject({ file_path: '/new.mkv', file_size_bytes: 7000, video_codec: 'hevc', audio_bitrate_kbps: 128 })
    expect(JSON.parse(updated.audio_tracks!)[0]).toMatchObject({ index: 1, streamIndex: 1, bitrate: 128 })
    expect(JSON.parse(updated.subtitle_tracks!)).toEqual([])
    expect(JSON.parse(updated.deep_analysis!)).toMatchObject({ filePath: '/new.mkv', fileSizeBytes: 7000 })
    expect(() => service.media.updatePathAndStats(id, '/new.mkv', '/invalid.mkv', { ...analysis, sourceFingerprint: undefined, fileSizeBytes: undefined }, score)).toThrow('valid file size')
    expect(service.getMediaItem(id)?.file_path).toBe('/new.mkv')
  } finally {
    inspect.close()
    service.close()
  }
})

test('version synchronization rolls back the entire replacement on a failed write', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-version-transaction-'))
  const databasePath = join(temporaryDirectory, 'totality-v2.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  try {
    inspect.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)').run('version-source', 'plex', 'Test Source')
    const id = service.upsertMediaItem({
      source_id: 'version-source', source_type: 'plex', plex_id: 'film', title: 'Film', type: 'movie',
      file_path: '/original.mkv', file_size_bytes: 10000, duration_ms: 1000, resolution: '1080p',
      width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 6000,
      audio_codec: 'aac', audio_channels: 2, audio_bitrate_kbps: 192,
    })
    const version = (file_path: string, height: number) => ({
      media_item_id: id, version_source: 'test', file_path, file_size_bytes: 10000, duration_ms: 1000,
      resolution: height === 2160 ? '4K' : '1080p', width: height === 2160 ? 3840 : 1920, height,
      video_codec: 'h264', video_bitrate_kbps: 6000, audio_codec: 'aac', audio_channels: 2,
      audio_bitrate_kbps: 192, is_best: false,
    })
    service.syncMediaItemVersions(id, [version('/original.mkv', 1080), version('/best.mkv', 2160)])
    const prior = service.getMediaItemVersions(id)
    const priorParent = service.getMediaItem(id)
    inspect.exec("CREATE TRIGGER reject_version BEFORE INSERT ON media_item_versions WHEN NEW.file_path = '/reject.mkv' BEGIN SELECT RAISE(ABORT, 'version rejected'); END")
    expect(() => service.syncMediaItemVersions(id, [version('/replacement.mkv', 1080), version('/reject.mkv', 2160)])).toThrow('version rejected')
    expect(service.getMediaItemVersions(id)).toEqual(prior)
    expect(service.getMediaItem(id)).toEqual(priorParent)
    expect(() => service.syncMediaItemVersions(id, [{ ...version('/other.mkv', 1080), media_item_id: id + 1 }])).toThrow('owned by the target media item')
    expect(service.getMediaItemVersions(id)).toEqual(prior)
    inspect.exec("DROP TRIGGER reject_version")
    service.syncMediaItemVersions(id, [version('/replacement.mkv', 1080)])
    expect(service.getMediaItemVersions(id).map(v => v.file_path)).toEqual(['/replacement.mkv'])
    expect(service.getMediaItem(id)).toMatchObject({ file_path: '/replacement.mkv', version_count: 1 })
    service.syncMediaItemVersions(id, [])
    expect(service.getMediaItemVersions(id)).toEqual([])
    expect(service.getMediaItem(id)?.version_count).toBe(0)
  } finally {
    inspect.close()
    service.close()
  }
})


test('OptimStream retains dispatch costs and normalizes transfer rates to the current job cap', async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'optimstream-observations-'))
  const store = createOptimStreamObservationStore(temporaryDirectory)
  const identity = 'a'.repeat(64), compatibility = 'b'.repeat(64)
  const source = { sourceSha256: 'c'.repeat(64), compatibility, maximumVideoRate: 1000 }
  const current = { sourceSha256: 'd'.repeat(64), compatibility, maximumVideoRate: 800 }
  const candidate = { encoder: 'hevc_nvenc', gpuId: 'gpu', preset: 'p4', quality: 28, outputBytes: 100,
    sampledDurationSeconds: 1, vmafMean: 97, vmafP5: 95, cambiMean: 1,
    metricBasis: LEGACY_VMAF_AUDIT, incompleteMeasurement: false }
  expect(await store.upsertMeasured(identity, candidate, { warmSource: source, probeWallMs: 20,
    dispatchWallMs: 50, timingMode: 'isolated' }, () => ['-c:v', 'hevc_nvenc'])).toBe(true)
  expect(await store.upsertMeasured(identity, { ...candidate, quality: 29 }, { warmSource: source,
    probeWallMs: 30, timingMode: 'isolated' }, () => ['-c:v', 'hevc_nvenc', '-cq', '29'])).toBe(true)
  const reopened = createOptimStreamObservationStore(temporaryDirectory)
  const exact = await reopened.read(identity)
  expect(exact.find(row => row.candidate.quality === 28)?.dispatchWallMs).toBe(50)
  expect(exact.find(row => row.candidate.quality === 29)?.dispatchWallMs).toBeUndefined()
  const history = await reopened.readTransferObservations(current, 'isolated', 500)
  expect(history.find(row => row.point.quality === 28)).toMatchObject({ rateRatio: 0.1,
    sourceRateRatio: 2, probeSecondsPerSampleSecond: 0.05 })
  expect(history.find(row => row.point.quality === 29)).toMatchObject({ rateRatio: 0.1, sourceRateRatio: 2 })
  expect(history.find(row => row.point.quality === 29)?.probeSecondsPerSampleSecond).toBeUndefined()
  expect(await reopened.readTransferObservations(current, 'desktop-review', 500)).toEqual([])
})


test('importing a database cannot replace the locally authorized OptimStream runtime binding', async () => {
  const schema = readFileSync(new URL('./fixtures/database/upstream-0.4.2.sql', import.meta.url), 'utf8')
  temporaryDirectory=mkdtempSync(join(tmpdir(),'totality-runtime-binding-'))
  const dbPath=join(temporaryDirectory,'totality-v2.db')
  const original=new Database(dbPath)
  try{original.exec(schema);original.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('optimstream_runtime_binding','ENC:existing-local-authority')}finally{original.close()}
  const service=new BetterSQLiteService(dbPath)
  try {
    await service.initialize()
    const result=service.importData({settings:[{key:'optimstream_runtime_binding',value:'untrusted-import'},{key:'ordinary_import_sentinel',value:'imported'}]})
    expect(result.errors).toEqual([])
    expect(result.imported).toBe(1)
    expect(service.getRawSetting('optimstream_runtime_binding')).toBe('ENC:existing-local-authority')
    expect(service.getRawSetting('ordinary_import_sentinel')).toBe('imported')
  } finally{service.close()}
})

test('retains authoritative collection rows after incomplete analysis and retires only exact completed scope', async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-collection-scope-'))
  const service = new BetterSQLiteService(join(temporaryDirectory, 'totality.db'))
  try {
    service.initialize()
    const save = (id: string, source_id: string, library_id: string) => service.upsertMovieCollection({
      tmdb_collection_id: id, collection_name: id, source_id, library_id,
      total_movies: 2, owned_movies: 1, owned_movie_ids: ['42'],
      missing_movies: [{ tmdb_id: '43', title: 'Other movie' }], completeness_percentage: 50,
    })
    save('101', 'source', 'library')
    save('102', 'source', 'library')
    save('103', 'source', 'other-library')
    save('104', 'other-source', 'library')
    save('jellyfin-boxset-real-id', 'source', 'library')
    save('105', '', '')

    // Actual native SQLite setting round trip and analysis scope ownership.
    const scope = await beginCollectionAnalysisScope(service, 'source', 'library', true)
    const other = await beginCollectionAnalysisScope(service, 'source', 'other-library', true)
    const aggregate = await beginCollectionAnalysisScope(service, undefined, undefined, true)
    expect(scope.skipRecentlyAnalyzed).toBe(true)
    expect(scope.incompleteKey).toBe('collection_analysis_incomplete:["source","library"]')
    expect(await service.getSetting(scope.incompleteKey)).toBe('true')
    expect(await service.getSetting(other.incompleteKey)).toBe('true')
    expect(await service.getSetting(aggregate.incompleteKey)).toBe('true')

    const before = service.getMovieCollections()
    // An incomplete/cancelled attempt leaves both persisted rows and its marker intact.
    expect(await finishCollectionAnalysisScope(service, scope, new Set(['101']), false)).toBe(0)
    expect(service.getMovieCollections()).toEqual(before)
    expect(await service.getSetting(scope.incompleteKey)).toBe('true')
    const retry = await beginCollectionAnalysisScope(service, 'source', 'library', true)
    expect(retry.skipRecentlyAnalyzed).toBe(false)
    expect(await finishCollectionAnalysisScope(service, retry, new Set(['101']), true)).toBe(1)
    expect(await service.getSetting(scope.incompleteKey)).toBeNull()
    expect(await service.getSetting(other.incompleteKey)).toBe('true')
    expect(await service.getSetting(aggregate.incompleteKey)).toBe('true')
    expect(service.getMovieCollections().map(row => row.tmdb_collection_id).sort())
      .toEqual(['101', '103', '104', '105', 'jellyfin-boxset-real-id'])
    expect(await finishCollectionAnalysisScope(service, aggregate, new Set(), true)).toBe(1)
    expect(await service.getSetting(aggregate.incompleteKey)).toBeNull()
    expect(await service.getSetting(other.incompleteKey)).toBe('true')
    expect(service.getMovieCollections().map(row => row.tmdb_collection_id).sort())
      .toEqual(['101', '103', '104', 'jellyfin-boxset-real-id'])

    // Exercise the real source-scoped inventory used by analysis, without contacting TMDB.
    const base = {
      source_id: 'source', source_type: 'plex' as const, library_id: 'library',
      title: 'Unknown identity', type: 'movie' as const, plex_id: 'unknown',
      file_path: '/unknown.mkv', file_size_bytes: 1000, duration_ms: 1000,
      resolution: '1080p', width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 1000,
      audio_codec: 'aac', audio_channels: 2, audio_bitrate_kbps: 128,
    }
    const unknown = service.upsertMediaItem(base)
    const inventory = () => service.getMediaItems({ type: 'movie', sourceId: 'source', libraryId: 'library' })
    expect(qualifyCollectionInventory(inventory()).incomplete).toEqual({
      completed: false, analyzed: 0, skipped: 0, failures: 1,
    })
    service.updateMovieWithTMDBId(unknown, '42')
    const qualified = qualifyCollectionInventory(inventory())
    expect(qualified.incomplete).toBeNull()
    expect(qualified.moviesWithTmdb.map(movie => movie.id)).toEqual([unknown])
  } finally {
    service.close()
  }
})


test('exact wishlist identity preserves separate active and completed wishes in production SQLite', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-wishlist-'))
  const service = new BetterSQLiteService(join(temporaryDirectory, 'wishlist.db'))
  try {
    service.initialize()
    const movie = { media_type: 'movie' as const, reason: 'missing' as const, title: 'Movie', tmdb_id: '42' }
    const season = { media_type: 'season' as const, reason: 'missing' as const, title: 'Show', tmdb_id: '42', season_number: 0 }
    const episode = { ...season, media_type: 'episode' as const, episode_number: 1 }
    const album = { media_type: 'album' as const, reason: 'missing' as const, title: 'Album', musicbrainz_id: 'music-42' }
    const ids = [
      service.addWishlistItem(movie), service.addWishlistItem(season),
      service.addWishlistItem({ ...season, season_number: 1 }),
      service.addWishlistItem({ ...season, season_number: undefined }),
      service.addWishlistItem(episode), service.addWishlistItem({ ...episode, episode_number: 2 }),
      service.addWishlistItem(album), service.addWishlistItem({ ...album, media_type: 'track' }),
    ]
    expect(new Set(ids).size).toBe(8)
    expect(ids.every(id => id > 0)).toBe(true)
    expect(service.getWishlistItemById(ids[1])?.season_number).toBe(0)
    expect(service.addWishlistItem(episode)).toBe(-1)
    expect(service.addWishlistItemsBulk([{ ...season, poster_url: 'poster.jpg' }])).toBe(0)
    expect(service.getWishlistItemById(ids[1])?.poster_url).toBe('poster.jpg')
    expect(service.getWishlistItemById(ids[2])?.poster_url).toBeNull()
    expect(service.getWishlistItemById(ids[0])?.poster_url).toBeNull()

    service.updateWishlistItem(ids[4], { status: 'completed' })
    const history = service.getWishlistItemById(ids[4])
    expect(history?.completed_at).toBeTruthy()
    expect(service.wishlistItemExists(episode)).toBe(false)
    expect(service.getWishlistItems({}).some(wish => matchesActiveWishlistItem(wish, episode))).toBe(false)
    const replacement = service.addWishlistItem(episode)
    expect(replacement).toBeGreaterThan(0)
    expect(service.wishlistItemExists(episode)).toBe(true)
    expect(service.getWishlistItems({}).filter(wish => matchesActiveWishlistItem(wish, episode)).map(wish => wish.id)).toEqual([replacement])
    expect(service.getWishlistItemById(ids[4])).toEqual(history)
  } finally {
    service.close()
  }
})

test('media deletion unlinks wishes without losing completed history or touching another source', () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'totality-wishlist-delete-'))
  const databasePath = join(temporaryDirectory, 'wishlist.db')
  const service = new BetterSQLiteService(databasePath)
  service.initialize()
  const inspect = new Database(databasePath)
  try {
    for (const source of ['source-a', 'source-b']) {
      inspect.prepare('INSERT INTO media_sources (source_id, source_type, display_name) VALUES (?, ?, ?)').run(source, 'plex', source)
    }
    const media = (source_id: string, plex_id: string, type: 'movie' | 'episode' = 'movie') =>
      service.upsertMediaItem({
        source_id, source_type: 'plex', library_id: 'films', plex_id, title: plex_id, type,
        file_path: '/' + source_id + '/' + plex_id + '.mkv', file_size_bytes: 10000, duration_ms: 1000,
        resolution: '1080p', width: 1920, height: 1080, video_codec: 'h264', video_bitrate_kbps: 6000,
        audio_codec: 'aac', audio_channels: 2, audio_bitrate_kbps: 192, tmdb_id: '42',
        ...(type === 'episode' ? { series_title: 'Show', season_number: 1, episode_number: 1 } : {}),
      })
    const movieA = media('source-a', 'movie')
    const movieB = media('source-b', 'movie')
    const episodeA = media('source-a', 'episode', 'episode')
    const movieOther = media('source-a', 'remaining')
    const identity = (media_item_id: number, media_type: 'movie' | 'episode' = 'movie') =>
      ({ media_type, reason: 'upgrade' as const, title: 'Wishlist', tmdb_id: '42', media_item_id })
    const wishA = service.addWishlistItem(identity(movieA))
    const wishB = service.addWishlistItem(identity(movieB))
    const wishEpisode = service.addWishlistItem(identity(episodeA, 'episode'))
    const wishOther = service.addWishlistItem(identity(movieOther))
    expect([wishA, wishB, wishEpisode, wishOther].every(id => id > 0)).toBe(true)
    expect(service.addWishlistItem(identity(movieB))).toBe(-1)
    service.updateWishlistItem(wishA, { status: 'completed' })
    const completedAt = service.getWishlistItemById(wishA)?.completed_at
    service.deleteMediaItem(movieA)
    service.deleteMediaItem(episodeA)
    expect(service.getWishlistItemById(wishA)).toMatchObject({ status: 'completed', completed_at: completedAt, media_item_id: null })
    expect(service.getWishlistItemById(wishEpisode)).toMatchObject({ status: 'active', media_item_id: null })
    expect(service.getWishlistItemById(wishB)?.media_item_id).toBe(movieB)

    service.deleteMediaSource('source-a')
    expect(service.getWishlistItemById(wishOther)).toMatchObject({ status: 'active', media_item_id: null })
    expect(service.getWishlistItemById(wishB)?.media_item_id).toBe(movieB)
    expect(service.wishlistItemExists(identity(movieB))).toBe(true)
    expect(inspect.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
  } finally {
    inspect.close()
    service.close()
  }
})
