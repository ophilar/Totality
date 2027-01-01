import { afterEach, expect, test, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QualityScore } from '../src/main/types/database'
import { BetterSQLiteService } from '../src/main/database/BetterSQLiteService'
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
