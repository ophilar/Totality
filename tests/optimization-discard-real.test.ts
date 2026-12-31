import { afterEach, beforeEach, expect, test } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BetterSQLiteService } from '../src/main/database/BetterSQLiteService'
import { SHOW_PREFLIGHT_SETTING_PREFIX } from '../src/main/services/MeasuredOptimizationPolicy'
import { BACKGROUND_PREFLIGHT_SETTING_PREFIX, PREFLIGHT_CHECKPOINT_SETTING_PREFIX } from '../src/shared/settingKeys'
import { assertOptimizationReviewAvailable, backgroundPreflightIdentity, isOptimizationReviewDiscardPending } from '../src/shared/optimizationReviewEligibility'
import { discardOwnedReviewSamples, transientReviewSampleDirectory } from '../src/main/services/transcoding/MeasuredSampleCacheRetention'

let workspace: string, root: string, databasePath: string, database: BetterSQLiteService

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'totality-review-discard-'))
  root = join(workspace, 'transcoding-samples')
  mkdirSync(root)
  databasePath = join(workspace, 'totality.db')
  database = new BetterSQLiteService(databasePath)
  database.initialize()
})
afterEach(() => {
  database.close()
  rmSync(workspace, { recursive: true, force: true })
})
function reopenDatabase() {
  database.close()
  database = new BetterSQLiteService(databasePath)
  database.initialize()
}
async function saveReview(requestId: string) {
  const { preflightId, batchId } = backgroundPreflightIdentity(requestId)
  const request = { mediaItemId: 17, sourceId: 'registered-source', libraryId: 'registered-library',
    options: { encoderPolicy: 'software', optimizationMode: 'smart' } }
  const result = { preflightId, batchId, episodes: [], userApproved: true, approvalFingerprint: 'retained-review-approval' }
  const key = SHOW_PREFLIGHT_SETTING_PREFIX + preflightId
  const raw = JSON.stringify({ request, result })
  await database.setSetting(key, raw)
  return { requestId, preflightId, batchId, request, result, key, raw, directory: transientReviewSampleDirectory(root, preflightId) }
}

test('an invalid owned deletion path keeps a durable pending review and permits exact retry after relaunch', async () => {
  const review = await saveReview('failed-delete')
  // The named slot must be an ordinary directory. An actual file collision
  // causes a real filesystem admission failure; it must never be removed.
  writeFileSync(review.directory, 'unrelated file collision')
  await expect(discardOwnedReviewSamples(database, root, review.preflightId, review.raw)).rejects.toThrow('ordinary owned directory')
  const pending = database.getRawSetting(review.key)!
  expect(JSON.parse(pending)).toEqual({ request: review.request, result: review.result, discardPending: true })
  expect(() => assertOptimizationReviewAvailable(JSON.parse(pending))).toThrow('discard is pending')
  expect(readFileSync(review.directory, 'utf8')).toBe('unrelated file collision')
  reopenDatabase()
  expect(database.getRawSetting(review.key)).toBe(pending)
  expect(isOptimizationReviewDiscardPending(JSON.parse(database.getRawSetting(review.key)!))).toBe(true)
  // Test operator corrects its own disposable collision; no source data touched.
  rmSync(review.directory)
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'preview.bin'), 'owned preview')
  const neighbour = join(root, 'another-review')
  mkdirSync(neighbour)
  writeFileSync(join(neighbour, 'preview.bin'), 'another owner')
  await discardOwnedReviewSamples(database, root, review.preflightId, pending)
  expect(database.getRawSetting(review.key)).toBeNull()
  expect(() => readFileSync(join(review.directory, 'preview.bin'))).toThrow()
  expect(readFileSync(join(neighbour, 'preview.bin'), 'utf8')).toBe('another owner')
})

test('a restart after mark and physical deletion completes the exact pending owner idempotently', async () => {
  const review = await saveReview('delete-resume')
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'preview.bin'), 'owned preview')
  const pending = database.prepareOptimizationReviewDiscard(review.key, review.raw)
  rmSync(review.directory, { recursive: true })
  reopenDatabase()
  expect(database.getRawSetting(review.key)).toBe(pending)
  await discardOwnedReviewSamples(database, root, review.preflightId, pending)
  expect(database.getRawSetting(review.key)).toBeNull()
  // No durable owner remains; the stale original cannot authorize another
  // removal, even if another physical file appears at the same name.
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'other.bin'), 'new unowned content')
  await expect(discardOwnedReviewSamples(database, root, review.preflightId, pending)).rejects.toThrow('review changed')
  expect(readFileSync(join(review.directory, 'other.bin'), 'utf8')).toBe('new unowned content')
})

test('a durable exact pending queue owner prevents discard without weakening its review approval', async () => {
  const review = await saveReview('queued-owner')
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'preview.bin'), 'queued preview')
  const task = { taskId: 'actual-queued', type: 'transcode', label: 'Queued source', createdAt: new Date().toISOString(),
    payload: { id: 'actual-queued', type: 'transcode', options: { queuePayload: { preflightId: review.preflightId } } } }
  database.savePendingTasks([task], true)
  await expect(discardOwnedReviewSamples(database, root, review.preflightId, review.raw)).rejects.toThrow('queued or running')
  expect(database.getRawSetting(review.key)).toBe(review.raw)
  expect(readFileSync(join(review.directory, 'preview.bin'), 'utf8')).toBe('queued preview')
  expect(database.getPendingTasks().map(row => row.taskId)).toEqual([task.taskId])
})

test('marking retires only an exactly matching stale background request and checkpoints atomically', async () => {
  const review = await saveReview('stale-background')
  const other = await saveReview('different-background')
  for (const owner of [review, other]) {
    await database.setSetting(BACKGROUND_PREFLIGHT_SETTING_PREFIX + owner.requestId,
      JSON.stringify({ request: owner.request, preflightId: owner.preflightId, batchId: owner.batchId }))
    await database.setSetting(PREFLIGHT_CHECKPOINT_SETTING_PREFIX + owner.requestId + '.17', 'checkpoint')
  }
  const pending = database.prepareOptimizationReviewDiscard(review.key, review.raw)
  expect(isOptimizationReviewDiscardPending(JSON.parse(database.getRawSetting(review.key)!))).toBe(true)
  expect(database.getRawSetting(BACKGROUND_PREFLIGHT_SETTING_PREFIX + review.requestId)).toBeNull()
  expect(database.getRawSetting(PREFLIGHT_CHECKPOINT_SETTING_PREFIX + review.requestId + '.17')).toBeNull()
  expect(database.getRawSetting(BACKGROUND_PREFLIGHT_SETTING_PREFIX + other.requestId)).not.toBeNull()
  expect(database.getRawSetting(PREFLIGHT_CHECKPOINT_SETTING_PREFIX + other.requestId + '.17')).toBe('checkpoint')
  await discardOwnedReviewSamples(database, root, review.preflightId, pending)
  expect(database.getRawSetting(review.key)).toBeNull()
  expect(database.getRawSetting(other.key)).toBe(other.raw)
})

test('conflicting stale background ownership aborts the transaction and preserves all artifacts', async () => {
  const review = await saveReview('conflict')
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'preview.bin'), 'still owned')
  const key = BACKGROUND_PREFLIGHT_SETTING_PREFIX + review.requestId
  const conflicting = JSON.stringify({ request: { ...review.request, sourceId: 'different-source' },
    preflightId: review.preflightId, batchId: review.batchId })
  await database.setSetting(key, conflicting)
  await expect(discardOwnedReviewSamples(database, root, review.preflightId, review.raw)).rejects.toThrow('Conflicting background')
  expect(database.getRawSetting(key)).toBe(conflicting)
  expect(database.getRawSetting(review.key)).toBe(review.raw)
  expect(readFileSync(join(review.directory, 'preview.bin'), 'utf8')).toBe('still owned')
})

test('a malformed persisted background request key cannot authorize checkpoint-prefix deletion', async () => {
  const review = await saveReview('malformed-key')
  mkdirSync(review.directory)
  writeFileSync(join(review.directory, 'preview.bin'), 'owned')
  const malformed = 'foreign.checkpoint'
  const key = BACKGROUND_PREFLIGHT_SETTING_PREFIX + malformed
  const checkpointKey = PREFLIGHT_CHECKPOINT_SETTING_PREFIX + malformed + '.17'
  await database.setSetting(key, JSON.stringify({ request: review.request, preflightId: review.preflightId, batchId: review.batchId }))
  await database.setSetting(checkpointKey, 'unrelated ambiguous prefix')
  await expect(discardOwnedReviewSamples(database, root, review.preflightId, review.raw)).rejects.toThrow('Conflicting background')
  expect(database.getRawSetting(checkpointKey)).toBe('unrelated ambiguous prefix')
  expect(database.getRawSetting(review.key)).toBe(review.raw)
  expect(readFileSync(join(review.directory, 'preview.bin'), 'utf8')).toBe('owned')
})

test('pending review availability guards are shared by actual readers and recovery precedes background resume', () => {
  expect(() => assertOptimizationReviewAvailable({ discardPending: true })).toThrow('discard is pending')
  expect(() => assertOptimizationReviewAvailable({ discardPending: false })).toThrow('Invalid')
  expect(() => assertOptimizationReviewAvailable({})).not.toThrow()
  // Source wiring assertions supplement, not substitute for, the real SQLite
  // lifecycle and actual filesystem tests above.
  const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  const service = read('src/main/services/TranscodingService.ts')
  expect(service).toMatch(/requireSavedReview[\s\S]*?assertOptimizationReviewAvailable\(saved\)/)
  expect(service).toMatch(/async getShowPreflight[\s\S]*?assertOptimizationReviewAvailable\(preflight\)/)
  expect(service).toContain('if (isOptimizationReviewDiscardPending(preflight)) return []')
  expect(read('src/main/services/QualityAnalyzer.ts')).toContain('if (isOptimizationReviewDiscardPending(review)) return undefined')
  expect(read('src/main/ipc/transcoding.ts')).toContain('assertOptimizationReviewAvailable(JSON.parse(stored))')
  expect(read('src/main/index.ts')).toMatch(/await getTranscodingService\(\).recoverDiscardedPreflights\(\)\s*await resumeBackgroundPreflights\(\)/)
})
