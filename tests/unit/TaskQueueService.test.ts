import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createEmptyTestDatabase, type TestDatabase } from '../helpers/testDatabase'
import { getDatabase } from '../../src/main/database/getDatabase'
import { getSourceManager } from '../../src/main/services/SourceManager'
import { getTranscodingService } from '../../src/main/services/TranscodingService'

// Mock dependencies
vi.mock('../../src/main/ipc/utils/safeSend', () => ({
  safeSend: vi.fn(),
}))

vi.mock('../../src/main/services/SourceManager', () => ({
  getSourceManager: vi.fn().mockReturnValue({
    getProvider: vi.fn(),
    getSources: vi.fn().mockReturnValue([]),
  }),
}))

vi.mock('../../src/main/services/SeriesCompletenessService', () => ({
  getSeriesCompletenessService: vi.fn().mockReturnValue({
    analyzeLibraryCompleteness: vi.fn(),
    cancel: vi.fn(),
  }),
}))

vi.mock('../../src/main/services/MovieCollectionService', () => ({
  getMovieCollectionService: vi.fn().mockReturnValue({
    analyzeCollections: vi.fn(),
    cancel: vi.fn(),
  }),
}))

vi.mock('../../src/main/services/MusicBrainzService', () => ({
  getMusicBrainzService: vi.fn().mockReturnValue({
    analyzeArtistCompleteness: vi.fn(),
    cancel: vi.fn(),
  }),
}))


vi.mock('../../src/main/services/LiveMonitoringService', () => ({
  getLiveMonitoringService: vi.fn().mockReturnValue({
    pauseMonitoring: vi.fn(),
    resumeMonitoring: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    isActiveAndEnabled: vi.fn().mockReturnValue(false),
  }),
}))

// Import after mocks
import { TaskQueueService, TaskDefinition } from '../../src/main/services/TaskQueueService'
import { sourceMutations } from '../../src/main/services/utils/sourceMutationGate'
import { beginOptimizationArtifactCleanup } from '../../src/main/services/transcoding/OptimizationArtifactGate'

describe('TaskQueueService', () => {
  let service: TaskQueueService
  let database: TestDatabase

  beforeEach(async () => {
    database = await createEmptyTestDatabase()
    ;(getDatabase() as unknown as { db: TestDatabase }).db = database
    ;(getDatabase() as unknown as { runMigrations(): void }).runMigrations()
    service = new TaskQueueService()
    service.pauseQueue()
  })

  afterEach(async () => {
    // A terminal task resolves its waiter before scheduling the next queue turn.
    // Drain that real continuation and any already-owned maintenance before
    // disposing this test's database or clearing spies.
    await new Promise<void>(resolve => setImmediate(resolve))
    const prune = (getTranscodingService() as unknown as { sampleCachePrunePromise: Promise<void> | null }).sampleCachePrunePromise
    if (prune) await prune
    await service.persistInterruptedTasks()
    database.close()
    vi.clearAllMocks()
  })

  describe('history persistence', () => {
    it('preserves history on failed clears and clears only the requested scope', () => {
      const db = getDatabase()
      const id = service.addTask({ type: 'source-scan', sourceId: 'source', label: 'Scan' })
      expect(service.removeTask(id)).toBe(true)
      service.addMonitoringEvent('Checked source')
      expect(service.getTaskHistory()).toHaveLength(1)
      expect(service.getMonitoringHistory()).toHaveLength(1)

      database.exec("CREATE TRIGGER reject_history_clear BEFORE DELETE ON activity_log WHEN OLD.entry_type LIKE 'task-%' BEGIN SELECT RAISE(ABORT, 'history clear rejected'); END")
      expect(() => service.clearTaskHistory()).toThrow('history clear rejected')
      expect(service.getTaskHistory()).toHaveLength(1)
      expect(db.getTaskHistory().map(task => task.taskId)).toContain(id)
      database.exec('DROP TRIGGER reject_history_clear')

      database.exec("CREATE TRIGGER reject_monitoring_clear BEFORE DELETE ON activity_log WHEN OLD.entry_type = 'monitoring' BEGIN SELECT RAISE(ABORT, 'monitoring clear rejected'); END")
      expect(() => service.clearMonitoringHistory()).toThrow('monitoring clear rejected')
      expect(service.getMonitoringHistory()).toHaveLength(1)
      expect(db.getActivityLog('monitoring')).toHaveLength(1)
      database.exec('DROP TRIGGER reject_monitoring_clear')

      service.clearTaskHistory()
      expect(service.getTaskHistory()).toEqual([])
      expect(db.getTaskHistory()).toEqual([])
      expect(db.getActivityLog('task-')).toEqual([])
      expect(service.getMonitoringHistory()).toHaveLength(1)
      service.clearMonitoringHistory()
      expect(service.getMonitoringHistory()).toEqual([])
      expect(db.getActivityLog('monitoring')).toEqual([])
    })
  })

  describe('queue management', () => {
    it('should add a task to the queue', () => {
      const definition: TaskDefinition = {
        type: 'library-scan',
        label: 'Scan All Libraries',
      }

      const taskId = service.addTask(definition)

      expect(taskId).toBeDefined()
      expect(taskId).toMatch(/^task_\d+_[a-z0-9]+$/)

      const state = service.getQueueState()
      expect(state.queue.length + (state.currentTask ? 1 : 0)).toBe(1)
    })

    it('should add multiple tasks to the queue', () => {
      service.addTask({ type: 'library-scan', label: 'Task 1' })
      service.addTask({ type: 'source-scan', label: 'Task 2', sourceId: 'src1' })
      service.addTask({ type: 'series-completeness', label: 'Task 3' })

      const state = service.getQueueState()
      // First task might be running, rest in queue
      const totalTasks = state.queue.length + (state.currentTask ? 1 : 0)
      expect(totalTasks).toBe(3)
    })

    it('rejects an optimization batch in full if any media item already has a queued job', () => {
      service.addTask({ type: 'transcode', mediaItemId: 2, label: 'Existing' })
      expect(() => service.addTasks([{ type: 'transcode', mediaItemId: 1, label: 'New' }, { type: 'transcode', mediaItemId: 2, label: 'Conflict' }])).toThrow('already queued')
      expect(service.getQueueState().queue.map(task => task.mediaItemId)).toEqual([2])
      expect(() => service.addTasks([{ type: 'transcode', mediaItemId: 3, label: 'A' }, { type: 'transcode', mediaItemId: 3, label: 'B' }])).toThrow('already queued')
      expect(service.getQueueState().queue.map(task => task.mediaItemId)).toEqual([2])
    })

    it('rejects an optimization batch in full when it exceeds queue capacity', () => {
      const definitions: TaskDefinition[] = Array.from({ length: 51 }, (_, index) => ({ type: 'transcode', mediaItemId: index + 1, label: 'Film' }))
      expect(() => service.addTasks(definitions)).toThrow('Insufficient queue capacity')
      expect(service.getQueueState().queue).toEqual([])
    })

    it('commits an optimization batch and its reviewed metadata before publishing the queue', async () => {
      const key = 'transcoding.preflight.atomic'
      await getDatabase().setSetting(key, 'reviewed')
      const definitions: TaskDefinition[] = [{ type: 'transcode', mediaItemId: 11, label: 'A' }, { type: 'transcode', mediaItemId: 12, label: 'B' }]
      const observed: string[][] = []
      service.onStateChange(() => observed.push(getDatabase().getPendingTasks().map(task => task.taskId)))
      const ids = service.addTasks(definitions, { key, expected: 'reviewed', buildValue: taskIds => JSON.stringify(taskIds) })
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual(ids)
      expect(await getDatabase().getSetting(key)).toBe(JSON.stringify(ids))
      expect(observed).toEqual([ids])
    })

    it('rolls back a reviewed batch on stale review or pending-task insertion failure', async () => {
      const key = 'transcoding.preflight.atomic'
      await getDatabase().setSetting(key, 'reviewed')
      const existing = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'Existing' })
      const definitions: TaskDefinition[] = [{ type: 'transcode', mediaItemId: 11, label: 'A' }, { type: 'transcode', mediaItemId: 12, label: 'B' }]
      const listener = vi.fn()
      service.onStateChange(listener)
      expect(() => service.addTasks(definitions, { key, expected: 'stale', buildValue: () => 'queued' })).toThrow('review changed')
      database.exec("CREATE TRIGGER reject_second BEFORE INSERT ON pending_tasks WHEN NEW.position = 2 BEGIN SELECT RAISE(ABORT, 'second task rejected'); END")
      expect(() => service.addTasks(definitions, { key, expected: 'reviewed', buildValue: () => 'queued' })).toThrow('second task rejected')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([existing])
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([existing])
      expect(await getDatabase().getSetting(key)).toBe('reviewed')
      expect(listener).not.toHaveBeenCalled()
      database.exec('DROP TRIGGER reject_second')
    })

    it('keeps the previous ordering when persistence rejects a reorder', () => {
      const first = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      const second = service.addTask({ type: 'source-scan', sourceId: 'b', label: 'B' })
      database.exec("CREATE TRIGGER reject_reorder BEFORE INSERT ON pending_tasks BEGIN SELECT RAISE(ABORT, 'snapshot rejected'); END")
      expect(() => service.reorderQueue([second, first])).toThrow('snapshot rejected')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([first, second])
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([first, second])
      database.exec('DROP TRIGGER reject_reorder')
    })

    it('does not execute a task whose running snapshot cannot be persisted', () => {
      const id = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      database.exec("CREATE TRIGGER reject_start BEFORE INSERT ON pending_tasks WHEN json_extract(NEW.payload_json, '$.status') = 'running' BEGIN SELECT RAISE(ABORT, 'start rejected'); END")
      service.resumeQueue()
      expect(service.getQueueState()).toMatchObject({ currentTask: null, isPaused: true, queue: [{ id, status: 'queued' }] })
      expect(JSON.parse(getDatabase().getPendingTasks()[0].payloadJson!).status).toBe('queued')
      database.exec('DROP TRIGGER reject_start')
    })

    it('commits preflight checkpoint cleanup with cancellation and preserves it on rollback', async () => {
      const db = getDatabase()
      const requestId = 'request_%'
      const background = `transcoding.backgroundPreflight.${requestId}`
      const checkpoint = `transcoding.preflightCheckpoint.${requestId}.7`
      const unrelated = 'transcoding.preflightCheckpoint.request_AB.7'
      for (const key of [background, checkpoint, unrelated]) await db.setSetting(key, 'saved')
      const id = service.addTask({ type: 'optimization-preflight', label: 'Review', options: { requestId } })
      database.exec("CREATE TRIGGER reject_history BEFORE INSERT ON task_history BEGIN SELECT RAISE(ABORT, 'history rejected'); END")
      expect(() => service.removeTask(id)).toThrow('history rejected')
      expect(await db.getSetting(background)).toBe('saved')
      expect(await db.getSetting(checkpoint)).toBe('saved')
      database.exec('DROP TRIGGER reject_history')
      expect(service.removeTask(id)).toBe(true)
      expect(await db.getSetting(background)).toBeNull()
      expect(await db.getSetting(checkpoint)).toBeNull()
      expect(await db.getSetting(unrelated)).toBe('saved')
    })

    it('preserves historical calibration checkpoints and fails retired interrupted work on recovery', async () => {
      const db = getDatabase()
      const prefix = 'optimization.calibration.'
      const statuses = ['completed', 'partial', 'failed', 'cancelled', 'interrupted']
      // Create a persisted legacy row through the actual queue storage, not retired admission.
      const ids = statuses.map((_, index) => `task_1234567890_terminal${index}`)
      db.savePendingTasks([{ taskId: ids[4], type: 'optimization-calibration', label: 'interrupted', createdAt: new Date().toISOString() }], true)
      expect(new Set(ids).size).toBe(statuses.length)
      const unrelated = prefix + ids[0] + '.unrelated'
      for (const key of [...ids.map(id => prefix + id), unrelated]) await db.setSetting(key, 'saved')
      const terminal = statuses.map((status, index) => ({
        taskId: ids[index], type: 'optimization-calibration', label: status, status, createdAt: new Date().toISOString(),
      }))
      const pending = db.getPendingTasks().map(task => ({
        taskId: task.taskId, type: task.type, label: task.label, createdAt: task.createdAt,
        payload: JSON.parse(task.payloadJson!),
      })).filter(task => task.taskId === ids[4])
      database.exec("CREATE TRIGGER reject_pending BEFORE INSERT ON pending_tasks BEGIN SELECT RAISE(ABORT, 'pending rejected'); END")
      expect(() => db.savePendingTasks(pending, true, terminal)).toThrow('pending rejected')
      for (const id of ids) expect(await db.getSetting(prefix + id)).toBe('saved')
      expect(db.getTaskHistory()).toHaveLength(0)
      database.exec('DROP TRIGGER reject_pending')
      db.savePendingTasks(pending, true, terminal)
      for (const id of ids) expect(await db.getSetting(prefix + id)).toBe('saved')
      expect(await db.getSetting(prefix + ids[4])).toBe('saved')
      expect(await db.getSetting(unrelated)).toBe('saved')
      expect(db.getTaskHistory().map(task => task.taskId).sort()).toEqual([...ids].sort())
      expect(db.getPendingTasks().map(task => task.taskId)).toEqual([ids[4]])
      // Restore the committed test snapshot into a fresh service, as on application restart.
      service = new TaskQueueService()
      await service.loadPersistedHistory(undefined, true)
      expect(service.getQueueState().queue).toEqual([])
      expect(db.getPendingTasks()).toEqual([])
      expect(db.getTaskHistory().find(task => task.taskId === ids[4])).toMatchObject({ status: 'failed' })
      for (const id of ids) expect(await db.getSetting(prefix + id)).toBe('saved')
    })

    it('never deletes historical calibration checkpoints or unrelated settings on queue save', async () => {
      const db = getDatabase()
      const prefix = 'optimization.calibration.'
      const live = 'task_1234567890_pending'
      db.savePendingTasks([{ taskId: live, type: 'optimization-calibration', label: 'Pending calibration', createdAt: new Date().toISOString() }], true)
      const old = 'task_1234567890_abcd'
      const unknown = prefix + old + '.diagnostics'
      const unrelated = 'transcoding.preflight.keep'
      for (const key of [prefix + live, prefix + old, unknown, unrelated]) await db.setSetting(key, 'saved')
      db.saveTaskHistory({ taskId: old, type: 'optimization-calibration', label: 'Old calibration', status: 'failed', createdAt: new Date().toISOString() })
      const pending = db.getPendingTasks().map(task => ({
        taskId: task.taskId, type: task.type, label: task.label, createdAt: task.createdAt,
        payload: JSON.parse(task.payloadJson!),
      }))
      database.exec("CREATE TRIGGER reject_checkpoint_delete BEFORE DELETE ON settings WHEN OLD.key = 'optimization.calibration.task_1234567890_abcd' BEGIN SELECT RAISE(ABORT, 'checkpoint deletion rejected'); END")
      expect(() => db.savePendingTasks(pending, true)).not.toThrow()
      expect(await db.getSetting(prefix + old)).toBe('saved')
      expect(db.getPendingTasks().map(task => task.taskId)).toEqual([live])
      database.exec('DROP TRIGGER reject_checkpoint_delete')
      db.savePendingTasks(pending, true)
      expect(await db.getSetting(prefix + old)).toBe('saved')
      for (const key of [prefix + live, unknown, unrelated]) expect(await db.getSetting(key)).toBe('saved')
      expect(db.getTaskHistory().map(task => task.taskId)).toContain(old)
      expect(db.getPendingTasks().map(task => task.taskId)).toEqual([live])
    })

    it('preserves every queued task when a reorder contains duplicate or missing IDs', () => {
      const first = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      const second = service.addTask({ type: 'source-scan', sourceId: 'b', label: 'B' })
      expect(() => service.reorderQueue([first, first])).toThrow('each queued task exactly once')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([first, second])
      service.reorderQueue([second, first])
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([second, first])
    })

    it('completes all waiters and records cancellations when queued work is cleared', async () => {
      const first = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      const second = service.addTask({ type: 'source-scan', sourceId: 'b', label: 'B' })
      const waiters = [service.waitForTask(first), service.waitForTask(second)]
      service.clearQueue()
      expect((await Promise.all(waiters)).map(task => task.status)).toEqual(['cancelled', 'cancelled'])
      expect((await service.waitForTask(first)).status).toBe('cancelled')
      expect(service.getQueueState().queue).toEqual([])
      expect(getDatabase().getPendingTasks()).toEqual([])
    })

    it('persists the final paused state before shutdown and refuses new work', async () => {
      const id = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      await service.stopForShutdown()
      await service.persistInterruptedTasks()
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([id])
      expect(await getDatabase().getSetting('task_queue_paused_on_shutdown')).toBe('true')
      expect(() => service.addTask({ type: 'library-scan', label: 'Late' })).toThrow('shutting down')
    })

    it('persists the queue and paused state atomically, retaining the previous snapshot on failure', async () => {
      const id = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      const circular: Record<string, unknown> = {}
      circular.self = circular
      expect(() => getDatabase().savePendingTasks([{ taskId: 'invalid', type: 'source-scan', label: 'Invalid', createdAt: new Date().toISOString(), payload: circular }], false)).toThrow()
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([id])
      expect(await getDatabase().getSetting('task_queue_paused_on_shutdown')).toBe('true')
    })

    it('rolls back terminal history if saving the pending snapshot fails', () => {
      const id = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      const circular: Record<string, unknown> = {}
      circular.self = circular
      expect(() => getDatabase().savePendingTasks([{ taskId: 'invalid', type: 'source-scan', label: 'Invalid', createdAt: new Date().toISOString(), payload: circular }], false, [{ taskId: id, type: 'source-scan', label: 'A', status: 'cancelled', createdAt: new Date().toISOString() }])).toThrow()
      expect(getDatabase().getTaskHistory().some(task => task.taskId === id)).toBe(false)
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([id])
    })

    it('keeps the queued task when terminal cancellation cannot be committed', async () => {
      const id = service.addTask({ type: 'source-scan', sourceId: 'a', label: 'A' })
      database.exec("CREATE TRIGGER reject_history BEFORE INSERT ON task_history BEGIN SELECT RAISE(ABORT, 'history rejected'); END")
      expect(() => service.removeTask(id)).toThrow('history rejected')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([id])
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([id])
      expect(getDatabase().getTaskHistory().some(task => task.taskId === id)).toBe(false)
      database.exec('DROP TRIGGER reject_history')
      const waiter = service.waitForTask(id)
      expect(service.removeTask(id)).toBe(true)
      expect((await waiter).status).toBe('cancelled')
      expect(getDatabase().getPendingTasks()).toEqual([])
    })

    it('retains the latest reviewed cancellation independently of task history and rejects stale review updates', async () => {
      const db = getDatabase()
      const key = 'transcoding.preflight.retry'
      const initial = JSON.stringify({ result: { preflightId: 'retry', batchId: 'batch-7', queuedTaskIds: [] } })
      await db.setSetting(key, initial)
      const [id] = service.addTasks([{ type: 'transcode', mediaItemId: 7, batchId: 'batch-7', label: 'Film', options: { queuePayload: { preflightId: 'retry' } } }], {
        key, expected: initial,
        buildValue: ids => JSON.stringify({ result: { preflightId: 'retry', batchId: 'batch-7', queuedTaskIds: ids, queuedAttempts: { 7: { taskId: ids[0], status: 'queued' } } } }),
      })
      const admitted = (await db.getSetting(key))!
      database.exec("CREATE TRIGGER reject_history BEFORE INSERT ON task_history BEGIN SELECT RAISE(ABORT, 'history rejected'); END")
      expect(() => service.removeTask(id)).toThrow('history rejected')
      expect(await db.getSetting(key)).toBe(admitted)
      database.exec('DROP TRIGGER reject_history')
      expect(service.removeTask(id)).toBe(true)
      expect(() => db.compareAndSetOptimizationReview({ key, expected: admitted, value: null })).toThrow('review changed')
      db.clearTaskHistory()
      expect(JSON.parse((await db.getSetting(key))!).result.queuedAttempts[7]).toEqual({ taskId: id, status: 'cancelled' })
    })

    it('retains cancelled optimization batch and media identity after restoring history', async () => {
      const id = service.addTask({ type: 'transcode', mediaItemId: 7, batchId: 'batch-7', label: 'Film' })
      service.removeTask(id)
      const restored = new TaskQueueService()
      await restored.loadPersistedHistory()
      expect(restored.getQueueState().completedTasks.find(task => task.id === id)).toMatchObject({ mediaItemId: 7, batchId: 'batch-7', status: 'cancelled' })
    })

    it('should remove a queued task', () => {
      const taskId = service.addTask({ type: 'library-scan', label: 'Test' })

      // If task is already running, removeTask returns false for running tasks
      const state = service.getQueueState()
      if (state.queue.find(t => t.id === taskId)) {
        const removed = service.removeTask(taskId)
        expect(removed).toBe(true)
      }
    })

    it('should return false when removing non-existent task', () => {
      const removed = service.removeTask('non-existent-id')
      expect(removed).toBe(false)
    })

    it('should generate unique task IDs', () => {
      const id1 = service.addTask({ type: 'library-scan', label: 'Task 1', sourceId: 'src1' })
      const id2 = service.addTask({ type: 'library-scan', label: 'Task 2', sourceId: 'src2' })

      expect(id1).not.toBe(id2)
    })

    it('should deduplicate tasks with same type+source+library', () => {
      const id1 = service.addTask({ type: 'library-scan', label: 'Task 1', sourceId: 'src1' })
      const id2 = service.addTask({ type: 'library-scan', label: 'Task 1 dup', sourceId: 'src1' })

      expect(id1).toBe(id2)
    })

    it('deduplicates preflight requests by optimization scope rather than request id', () => {
      const request = { sourceId: 'plex', libraryId: 'shows', seriesIdentityKey: 'show:42', seasonNumber: 2 }
      const first = service.addTask({
        type: 'optimization-preflight',
        label: 'Preflight Show · Season 2',
        options: { requestId: 'first', request },
      })
      const duplicate = service.addTask({
        type: 'optimization-preflight',
        label: 'Preflight Show · Season 2',
        options: { requestId: 'second', request: { ...request } },
      })
      const otherSeason = service.addTask({
        type: 'optimization-preflight',
        label: 'Preflight Show · Season 3',
        options: { requestId: 'third', request: { ...request, seasonNumber: 3 } },
      })

      expect(duplicate).toBe(first)
      expect(otherSeason).not.toBe(first)
    })

    it('rejects conflicting active preflight identities even when another task matches the requested scope', () => {
      const request = { sourceId: 'plex', libraryId: 'shows', seriesIdentityKey: 'show:42' }
      const first = service.addTask({ type: 'optimization-preflight', label: 'First', options: { requestId: 'first', preflightId: 'review-first', batchId: 'batch-first', request: { ...request, seasonNumber: 1 } } })
      const second = service.addTask({ type: 'optimization-preflight', label: 'Second', options: { requestId: 'second', preflightId: 'review-second', batchId: 'batch-second', request: { ...request, seasonNumber: 2 } } })
      expect(() => service.addTask({ type: 'optimization-preflight', label: 'Conflicting', options: { requestId: 'second', preflightId: 'review-second', batchId: 'batch-second', request: { ...request, seasonNumber: 1 } } })).toThrow('Optimization preflight identity is already assigned')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([first, second])
    })

    it('rejects all new retired calibration admissions without disturbing other queued work', () => {
      const first = service.addTask({ type: 'quality-analysis', label: 'Existing analysis' })
      expect(() => service.addTask({ type: 'optimization-calibration', label: 'HEVC' })).toThrow('Legacy local optimization calibration is retired')
      expect(() => service.addTasks([{ type: 'optimization-calibration', label: 'AV1' }])).toThrow('Legacy local optimization calibration is retired')
      expect(service.getQueueState().queue.map(task => task.id)).toEqual([first])
    })
  })

  it('fails a library scan when the provider returns an unsuccessful result without errors', async () => {
    const sourceManager = getSourceManager() as unknown as { scanLibrary: ReturnType<typeof vi.fn> }
    const originalScanLibrary = sourceManager.scanLibrary
    sourceManager.scanLibrary = vi.fn().mockResolvedValue({
      success: false,
      itemsScanned: 2,
      itemsAdded: 0,
      itemsUpdated: 0,
      itemsRemoved: 0,
      errors: [],
      durationMs: 10,
    })

    const taskId = service.addTask({ type: 'library-scan', label: 'Scan bad library', sourceId: 'src', libraryId: 'movies' })
    const completion = service.waitForTask(taskId)
    service.resumeQueue()
    const task = await completion

    expect(task.status).toBe('failed')
    expect(task.error).toContain('did not complete successfully')
    expect(task.result?.itemsScanned).toBe(2)
    expect(task.result?.errors).toEqual([])
    sourceManager.scanLibrary = originalScanLibrary
  })

  it('reports a failed library and retains successful counts in a source scan', async () => {
    const libraries = vi.spyOn(getDatabase(), 'getSourceLibraries').mockReturnValue([{
      libraryId: 'movies',
      libraryName: 'Movies',
      libraryType: 'movie',
      isEnabled: 1,
      lastScanAt: null,
      itemsScanned: 0,
    }, {
      libraryId: 'shows',
      libraryName: 'Shows',
      libraryType: 'show',
      isEnabled: 1,
      lastScanAt: null,
      itemsScanned: 0,
    }] as never)
    const sourceManager = getSourceManager() as unknown as { scanLibrary: ReturnType<typeof vi.fn> }
    const originalScanLibrary = sourceManager.scanLibrary
    sourceManager.scanLibrary = vi.fn().mockResolvedValueOnce({
      success: false,
      itemsScanned: 4,
      itemsAdded: 0,
      itemsUpdated: 0,
      itemsRemoved: 0,
      errors: ['Provider could not read library'],
      durationMs: 12,
    }).mockResolvedValueOnce({
      success: true,
      itemsScanned: 3,
      itemsAdded: 2,
      itemsUpdated: 1,
      itemsRemoved: 0,
      errors: [],
      durationMs: 10,
    })
    try {
      const taskId = service.addTask({ type: 'source-scan', label: 'Scan source', sourceId: 'src' })
      const completion = service.waitForTask(taskId)
      service.resumeQueue()
      const task = await completion
      expect(task.status).toBe('failed')
      expect(task.result?.itemsScanned).toBe(7)
      expect(task.result?.errors).toEqual(['Movies: Provider could not read library'])
      expect(task.error).toContain('Provider could not read library')
    } finally {
      sourceManager.scanLibrary = originalScanLibrary
      libraries.mockRestore()
    }
  })

  describe('queue state', () => {
    it('should return queue state', () => {
      const state = service.getQueueState()

      expect(state).toHaveProperty('currentTask')
      expect(state).toHaveProperty('queue')
      expect(state).toHaveProperty('isPaused')
      expect(state).toHaveProperty('completedTasks')
      expect(Array.isArray(state.queue)).toBe(true)
      expect(Array.isArray(state.completedTasks)).toBe(true)
    })

    it('should track paused state', () => {
      expect(service.getQueueState().isPaused).toBe(true)

      service.resumeQueue()
      expect(service.getQueueState().isPaused).toBe(false)

      service.pauseQueue()
      expect(service.getQueueState().isPaused).toBe(true)
    })

    it('should start unpaused', () => {
      const newService = new TaskQueueService()
      expect(newService.getQueueState().isPaused).toBe(false)
    })
  })

  describe('pause/resume', () => {
    it('should pause the queue', () => {
      service.pauseQueue()

      const state = service.getQueueState()
      expect(state.isPaused).toBe(true)
    })

    it('should resume the queue', () => {
      service.pauseQueue()
      service.resumeQueue()

      const state = service.getQueueState()
      expect(state.isPaused).toBe(false)
    })
  })

  describe('monitoring history', () => {
    it('should return monitoring history', () => {
      const history = service.getMonitoringHistory()
      expect(Array.isArray(history)).toBe(true)
    })
  })

  describe('task definitions', () => {
    it('should accept library-scan task', () => {
      const id = service.addTask({ type: 'library-scan', label: 'Scan' })
      expect(id).toBeDefined()
    })

    it('should accept source-scan task with sourceId', () => {
      const id = service.addTask({
        type: 'source-scan',
        label: 'Scan Source',
        sourceId: 'test-source',
      })
      expect(id).toBeDefined()
    })

    it('should accept music-scan task', () => {
      const id = service.addTask({
        type: 'music-scan',
        label: 'Scan Music',
        sourceId: 'test-source',
        libraryId: 'test-library',
      })
      expect(id).toBeDefined()
    })

    it('should accept series-completeness task', () => {
      const id = service.addTask({
        type: 'series-completeness',
        label: 'Analyze Series',
      })
      expect(id).toBeDefined()
    })

    it('should accept collection-completeness task', () => {
      const id = service.addTask({
        type: 'collection-completeness',
        label: 'Analyze Collections',
      })
      expect(id).toBeDefined()
    })

    it('should accept music-completeness task', () => {
      const id = service.addTask({
        type: 'music-completeness',
        label: 'Analyze Music',
      })
      expect(id).toBeDefined()
    })
  })

  describe('background media analysis', () => {
    it('refreshes stored quality without reading a file or queuing measurement', async () => {
      database.exec(`INSERT INTO media_items (plex_id, title, type, file_path, file_size_bytes, duration_ms,
        resolution, width, height, video_codec, video_bitrate_kbps, audio_codec, audio_channels, audio_bitrate_kbps)
        VALUES ('remote', 'Remote movie', 'movie', '/unavailable/movie.mkv', 1000000, 1000,
        '1080p', 1920, 1080, 'h264', 8000, 'aac', 2, 192)`)
      const mediaItemId = (database.prepare("SELECT id FROM media_items WHERE plex_id = 'remote'").get() as { id: number }).id
      database.prepare(`INSERT INTO quality_scores (media_item_id, quality_tier, tier_quality, tier_score,
        video_savings_bytes, estimated_savings_bytes, savings_coverage, issues)
        VALUES (?, 'SD', 'LOW', 30, 120, 300, 'complete', '["Keep this review"]')`).run(mediaItemId)
      const taskId = service.addTask({ type: 'quality-analysis', label: 'Refresh quality' })
      const completed = service.waitForTask(taskId)
      service.resumeQueue()
      const task = await completed
      service.pauseQueue()
      expect(task.status).toBe('completed')
      expect(task.result?.itemsScanned).toBe(1)
      expect(database.prepare('SELECT quality_tier, video_savings_bytes, estimated_savings_bytes, issues FROM quality_scores').get()).toEqual({
        quality_tier: '1080p', video_savings_bytes: 120, estimated_savings_bytes: 300, issues: '["Keep this review"]',
      })
      expect(service.getQueueState().queue).toEqual([])
    })

    it('rejects optimization admissions during artifact cleanup while preserving unrelated tasks', () => {
      const release = beginOptimizationArtifactCleanup()
      try {
        expect(() => service.addTask({ type: 'optimization-calibration', label: 'Calibration' })).toThrow('Optimization artifact cleanup is in progress')
        expect(() => service.addTasks([
          { type: 'transcode', mediaItemId: 1, label: 'Film' },
        ])).toThrow('Optimization artifact cleanup is in progress')
        expect(() => service.addTask({ type: 'optimization-preflight', label: 'Preflight' })).toThrow('Optimization artifact cleanup is in progress')
        const ordinary = service.addTask({ type: 'quality-analysis', label: 'Quality' })
        expect(service.getQueueState().queue.map(task => task.id)).toEqual([ordinary])
      } finally {
        release()
      }
      expect(service.addTask({ type: 'optimization-preflight', label: 'Preflight after cleanup', options: { requestId: 'after-cleanup' } })).toBeTruthy()
      expect(() => service.addTask({ type: 'optimization-calibration', label: 'Calibration' })).toThrow('Legacy local optimization calibration is retired')
    })

    it('rejects admission of tasks targeting a source under mutation', () => {
      sourceMutations.add('retiring')
      try {
        expect(() => service.addTask({ type: 'source-scan', label: 'Retiring', sourceId: 'retiring' })).toThrow('Media source is being changed')
        expect(() => service.addTasks([
          { type: 'source-scan', label: 'Other', sourceId: 'other' },
          { type: 'source-scan', label: 'Retiring', sourceId: 'retiring' },
        ])).toThrow('Media source is being changed')
        expect(service.getQueueState().queue).toEqual([])
        expect(getDatabase().getPendingTasks()).toEqual([])
      } finally {
        sourceMutations.delete('retiring')
      }
    })

    it('requests artifact maintenance only after startup recovery releases the empty queue', async () => {
      const restored = new TaskQueueService()
      const prune = vi.spyOn(getTranscodingService(), 'pruneMeasuredSamples').mockResolvedValue(undefined)
      try {
        await restored.loadPersistedHistory(undefined, true)
        expect(prune).not.toHaveBeenCalled()
        restored.startRecoveredQueue()
        expect(prune).toHaveBeenCalledOnce()
        service = restored
      } finally {
        prune.mockRestore()
      }
    })

    it('requests artifact maintenance after the final optimization task is durably complete', async () => {
      const id = service.addTask({ type: 'optimization-preflight', label: 'Review', options: { requestId: 'maintenance' } })
      const internal = service as unknown as { executeTask(task: unknown): Promise<void> }
      const execute = vi.spyOn(internal, 'executeTask').mockResolvedValue(undefined)
      const prune = vi.spyOn(getTranscodingService(), 'pruneMeasuredSamples').mockImplementation(async () => {
        expect(service.getQueueState().currentTask).toBeNull()
        expect(getDatabase().getPendingTasks()).toEqual([])
      })
      try {
        service.resumeQueue()
        expect((await service.waitForTask(id)).status).toBe('completed')
        await vi.waitFor(() => expect(prune).toHaveBeenCalledOnce())
      } finally {
        prune.mockRestore()
        execute.mockRestore()
      }
    })

    it('holds recovered execution until application startup explicitly releases it', async () => {
      const id = service.addTask({ type: 'quality-analysis', label: 'Refresh quality' })
      const restored = new TaskQueueService()
      const internal = restored as unknown as { executeTask(task: unknown): Promise<void> }
      const execute = vi.spyOn(internal, 'executeTask').mockResolvedValue(undefined)
      await restored.loadPersistedHistory(async () => restored.resumeQueue(), true)
      expect(execute).not.toHaveBeenCalled()
      expect(restored.getQueueState().currentTask).toBeNull()
      restored.startRecoveredQueue()
      await restored.waitForTask(id)
      expect(execute).toHaveBeenCalledOnce()
      service = restored
    })

    it('holds restored tasks until startup reconciliation finishes', async () => {
      const id = service.addTask({ type: 'quality-analysis', label: 'Refresh quality' })
      const restored = new TaskQueueService()
      let reconcileFinished = false
      const internal = restored as unknown as { executeTask(task: unknown): Promise<void> }
      const execute = vi.spyOn(internal, 'executeTask').mockImplementation(async () => {
        expect(reconcileFinished).toBe(true)
      })
      await restored.loadPersistedHistory(async () => {
        restored.resumeQueue()
        expect(restored.getQueueState().currentTask).toBeNull()
        expect(restored.getQueueState().queue.map(task => task.id)).toEqual([id])
        expect(execute).not.toHaveBeenCalled()
        reconcileFinished = true
      })
      await restored.waitForTask(id)
      expect(execute).toHaveBeenCalledOnce()
      service = restored
    })

    it('retains an uncommitted yielded task and retries without re-execution', async () => {
      const id = service.addTask({ type: 'media-analysis', label: 'Measure files' })
      const internal = service as unknown as {
        executeTask(task: unknown): Promise<void>
        taskYieldRequested: boolean
      }
      vi.spyOn(internal, 'executeTask').mockImplementationOnce(async () => {
        internal.taskYieldRequested = true
        database.exec("CREATE TRIGGER reject_requeue BEFORE INSERT ON pending_tasks BEGIN SELECT RAISE(ABORT, 'requeue rejected'); END")
      }).mockResolvedValue(undefined)
      service.resumeQueue()
      await vi.waitFor(() => expect(service.getQueueState().isPaused).toBe(true))
      expect(service.getQueueState().currentTask?.id).toBe(id)
      expect(getDatabase().getPendingTasks().map(task => task.taskId)).toEqual([id])
      database.exec('DROP TRIGGER reject_requeue')
      service.resumeQueue()
      expect((await service.waitForTask(id)).status).toBe('completed')
      expect(getDatabase().getPendingTasks()).toEqual([])
    })

    it('preserves the durable queue when recovery fails and blocks subsequent writes', async () => {
      const id = service.addTask({ type: 'media-analysis', label: 'Pending analysis', options: { completedMediaItemIds: [1] } })
      const before = getDatabase().getPendingTasks()
      database.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON pending_tasks BEGIN SELECT RAISE(ABORT, 'restore rejected'); END")
      const restored = new TaskQueueService()
      try {
        await expect(restored.restorePendingQueue()).rejects.toThrow('restore rejected')
        expect(restored.getQueueState()).toMatchObject({ isPaused: true, queue: [] })
        expect(getDatabase().getPendingTasks()).toEqual(before)
        expect(() => restored.addTask({ type: 'quality-analysis', label: 'New task' })).toThrow('Pending task recovery failed')
        await expect(restored.persistInterruptedTasks()).rejects.toThrow('Pending task recovery failed')
        expect(getDatabase().getPendingTasks()).toEqual(before)
      } finally {
        database.exec('DROP TRIGGER reject_restore')
      }
      await restored.restorePendingQueue()
      expect(restored.getQueueState().queue.map(task => task.id)).toEqual([id])
    })

    it('restores saved file checkpoints and skips completed files', async () => {
      database.exec(`INSERT INTO media_items (id, plex_id, title, type, file_path, file_size_bytes, duration_ms,
        resolution, width, height, video_codec, video_bitrate_kbps, audio_codec, audio_channels, audio_bitrate_kbps)
        VALUES (1, 'complete', 'Measured movie', 'movie', '/unavailable/measured.mkv', 1000000, 1000,
        '1080p', 1920, 1080, 'h264', 8000, 'aac', 2, 192)`)
      const taskId = service.addTask({ type: 'media-analysis', label: 'Measure media files', options: { completedMediaItemIds: [1] } })
      const restored = new TaskQueueService()
      await restored.restorePendingQueue()
      expect(restored.getQueueState().isPaused).toBe(true)
      expect(restored.getQueueState().queue[0].options).toEqual({ completedMediaItemIds: [1] })
      const completed = restored.waitForTask(taskId)
      restored.resumeQueue()
      const task = await completed
      expect(task.status).toBe('completed')
      expect(task.result?.itemsScanned).toBe(1)
      expect(getDatabase().getPendingTasks()).toEqual([])
    })
  })
})
