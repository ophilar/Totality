import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { SETTING_KEYS, PREFLIGHT_CHECKPOINT_SETTING_PREFIX, CALIBRATION_CHECKPOINT_SETTING_PREFIX } from '../../shared/settingKeys'
import { APP_CONFIG } from '../config'
import { getErrorMessage } from './utils/errorUtils'
/**
 * TaskQueueService - Manages background task queue for scans and analysis
 *
 * Features:
 * - Sequential task execution
 * - Queue management (add, remove, reorder)
 * - Pause/resume functionality
 * - Task cancellation
 * - Progress tracking
 * - Activity logging
 */

import type { BrowserWindow } from 'electron'
import { safeSend } from '../ipc/utils/safeSend'
import { emitLibraryUpdated } from '../ipc/utils/libraryEvents'
import { emitNotificationCreated } from '../ipc/utils/notificationEmitter'
import { getSourceManager } from './SourceManager'
import { blocksSourceTask } from './utils/sourceMutationGate'
import { assertOptimizationTaskAdmission } from './transcoding/OptimizationArtifactGate'
import { getSeriesCompletenessService } from './SeriesCompletenessService'
import { getMovieCollectionService } from './MovieCollectionService'
import { getMusicBrainzService, MusicBrainzReleaseDataNotFoundError } from './MusicBrainzService'
import { getDatabase } from '../database/getDatabase'
import type { QueueReviewUpdate } from '../database/DatabaseInterface'
import { getLiveMonitoringService } from './LiveMonitoringService'
import { scanProviderMusic } from '../providers/utils/scanProviderMusic'
import { getWishlistCompletionService } from './WishlistCompletionService'
import { getTMDBService } from './TMDBService'
import { getTranscodingService } from './TranscodingService'
import { getLoggingService } from './LoggingService'
import { buildValidatedCalibrationEntries, isCompleteCalibrationObservation, candidateDeviceKey, candidateEncodingKey, calibrationInventoryKey, selectCalibrationRepresentatives, summarizeCalibrationCoverage, type CalibrationCandidateEvidence, type EncoderRateLimits, type MeasuredCandidate } from './MeasuredOptimizationPolicy'
import type { OptimizationCandidateScanSummary, ShowTranscodeRequest, ShowTranscodePreflight, ShowTranscodeEpisodeCheckpoint } from './TranscodingService'
import { getQualityAnalyzer } from './QualityAnalyzer'
import { normalizeVideoCodec } from './MediaNormalizer'
import { mergeOptimStreamSealedEvidenceBySource } from './transcoding/OptimStreamVerificationProcess.mjs'
import { calibrationCodecStages, calibrationStagesForSource, playbackProfileSupportsOptimizationCodec } from './transcoding/OptimizationCodecPolicy'
import { analyzeAlbumQuality } from './MusicQualityAnalyzer'
import { getArtistAlbumsCombined } from './utils/musicUtils'
import type {
  ActivityLogEntry,
  MediaAnalysisOptions,
  QueueState,
  QueuedTask,
  TaskDefinition,
  TaskProgress,
  TaskStatus,
  TaskType,
} from '../types/taskQueue'

function formatCandidateSavings(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 || value >= 100 ? 0 : 1)} ${units[unit]}`
}

export type {
  ActivityLogEntry,
  QueueState,
  QueuedTask,
  TaskDefinition,
  TaskProgress,
  TaskStatus,
  TaskType,
} from '../types/taskQueue'

// ============================================================================
// Types
// ============================================================================

// ============================================================================
// TaskQueueService
// ============================================================================

export class TaskQueueService {
  private queue: QueuedTask[] = []
  private currentTask: QueuedTask | null = null
  private pendingTerminalTask: QueuedTask | null = null
  private recoveryFailed = false
  private recoveryInProgress = false
  private executionDeferred = false
  private pendingRequeue: { task: QueuedTask; front: boolean } | null = null
  private isPaused = false
  private isProcessing = false
  private mainWindow: BrowserWindow | null = null
  private stateChangeListeners: Array<() => void> = []
  private completedTasks: QueuedTask[] = []
  private taskHistory: ActivityLogEntry[] = []
  private monitoringHistory: ActivityLogEntry[] = []
  private cancelRequested = false
  private shuttingDown = false
  private interruptionRequested = false
  private monitoringWasPausedByUs = false // Track if we paused monitoring
  private monitoringResumeTimer: ReturnType<typeof setTimeout> | null = null
  private progressThrottleTimer: NodeJS.Timeout | null = null
  private progressUpdatePending = false
  private processingIdleWaiters: Array<() => void> = []
  private currentTaskAbortController?: AbortController
  private taskCommitStarted = false
  private taskPauseRequested = false
  private taskYieldRequested = false
  private readonly taskCompletionWaiters = new Map<string, Set<(task: QueuedTask) => void>>()

  private static readonly MAX_COMPLETED_TASKS = 50
  private static readonly MAX_HISTORY_ENTRIES = 100
  private static readonly MAX_QUEUE_DEPTH = 50
  private static readonly PROGRESS_THROTTLE_MS = 250 // Max ~4 progress events/second

  /**
   * Set the main window reference for IPC events
   */
  setMainWindow(window: BrowserWindow | null): void {
    this.mainWindow = window
  }

  /**
   * Add a task to the queue
   */
  addTask(definition: TaskDefinition): string {
    assertOptimizationTaskAdmission(definition.type)
    if (this.shuttingDown) throw new Error('Task queue is shutting down')
    if (definition.sourceId && blocksSourceTask(definition.sourceId)) throw new Error('Media source is being changed')
    if (this.pendingTerminalTask || this.pendingRequeue) throw new Error('Task queue has an uncommitted transition; resume the queue to retry persistence')
    // Check for duplicate: same type + sourceId + libraryId already queued or running
    const isDuplicate = (t: QueuedTask) => {
      if (definition.type === 'optimization-preflight') {
        if (t.type !== definition.type) return false
        type PreflightIdentity = { requestId?: string; preflightId?: string; batchId?: string; request?: ShowTranscodeRequest }
        const current = definition.options as PreflightIdentity | undefined
        const existing = t.options as PreflightIdentity | undefined
        const sameRequest = JSON.stringify(current?.request) === JSON.stringify(existing?.request)
        const identityFields = ['requestId', 'preflightId', 'batchId'] as const
        const sharesIdentity = identityFields.some(key => current?.[key] !== undefined && current[key] === existing?.[key])
        if (sharesIdentity && (!sameRequest || identityFields.some(key => current?.[key] !== existing?.[key]))) {
          throw new Error('Optimization preflight identity is already assigned to a different request')
        }
        return sameRequest
      }
      if (definition.type === 'optimization-calibration' && t.type === definition.type) {
        const current = definition.options as { includeAv1?: boolean } | undefined
        const existing = t.options as { includeAv1?: boolean } | undefined
        if (current?.includeAv1 !== existing?.includeAv1) throw new Error('An optimization calibration with different codec coverage is already queued or running')
        return true
      }
      if (definition.type === 'transcode' && definition.mediaItemId !== undefined) {
        return t.type === 'transcode' && t.mediaItemId === definition.mediaItemId
      }
      return (
        t.type === definition.type &&
        t.sourceId === definition.sourceId &&
        t.libraryId === definition.libraryId
      )
    }

    // Inspect every active optimization identity before returning a scope match.
    const duplicates = this.getTasks().filter(isDuplicate)

    // Check running task
    if (this.currentTask && duplicates.includes(this.currentTask)) {
      console.log(`[TaskQueue] Duplicate task already running: ${definition.label} (${this.currentTask.id})`)
      return this.currentTask.id
    }

    // Check queued tasks
    const existing = this.queue.find(task => duplicates.includes(task))
    if (existing) {
      console.log(`[TaskQueue] Duplicate task already queued: ${definition.label} (${existing.id})`)
      return existing.id
    }

    // Guard against runaway queue accumulation
    if (this.queue.length >= TaskQueueService.MAX_QUEUE_DEPTH) {
      console.warn(`[TaskQueue] Queue depth limit reached (${TaskQueueService.MAX_QUEUE_DEPTH}), rejecting: ${definition.label}`)
      return ''
    }

    const task = this.createQueuedTask(definition)
    const nextQueue = [...this.queue, task]
    this.saveQueueSnapshot(nextQueue, this.currentTask)
    this.queue = nextQueue
    console.log(`[TaskQueue] Added task: ${task.label} (${task.id})`)
    this.publishQueueState()
    this.processNext()
    return task.id
  }

  private createQueuedTask(definition: TaskDefinition): QueuedTask {
    return {
      id: this.generateId(),
      type: definition.type,
      label: definition.label,
      sourceId: definition.sourceId,
      libraryId: definition.libraryId,
      artistId: definition.artistId,
      mediaItemId: definition.mediaItemId,
      batchId: definition.batchId,
      options: definition.options,
      status: 'queued',
      createdAt: new Date().toISOString(),
    }

  }

  /**
   * Add multiple tasks to the queue
   */
  addTasks(definitions: TaskDefinition[], review?: Omit<QueueReviewUpdate, 'value'> & { buildValue: (taskIds: string[]) => string }): string[] {
    for (const definition of definitions) assertOptimizationTaskAdmission(definition.type)
    if (this.shuttingDown) throw new Error('Task queue is shutting down')
    if (definitions.some(definition => definition.sourceId && blocksSourceTask(definition.sourceId))) throw new Error('Media source is being changed')
    if (this.pendingTerminalTask || this.pendingRequeue) throw new Error('Task queue has an uncommitted transition; resume the queue to retry persistence')
    if (definitions.some(definition => definition.type === 'transcode')) {
      if (definitions.some(definition => definition.type !== 'transcode')) throw new Error('Optimization batches must contain only transcode tasks')
      // Validate the whole batch before the first enqueue: deduplication must not
      // substitute a different approved plan or leave a partially admitted batch.
      if (this.queue.length + definitions.length > TaskQueueService.MAX_QUEUE_DEPTH) throw new Error('Insufficient queue capacity for the entire optimization batch')
      const occupied = new Set(this.getTasks().filter(task => task.type === 'transcode').map(task => task.mediaItemId))
      for (const definition of definitions) {
        if (definition.mediaItemId === undefined || !Number.isSafeInteger(definition.mediaItemId) || definition.mediaItemId <= 0) throw new Error('Optimization task requires a media item identity')
        if (occupied.has(definition.mediaItemId)) throw new Error(`An optimization is already queued for media item ${definition.mediaItemId}`)
        occupied.add(definition.mediaItemId)
      }
      const tasks = definitions.map(definition => this.createQueuedTask(definition))
      const taskIds = tasks.map(task => task.id)
      const nextQueue = [...this.queue, ...tasks]
      const reviewUpdate = review && { key: review.key, expected: review.expected, value: review.buildValue(taskIds) }
      this.saveQueueSnapshot(nextQueue, this.currentTask, [], reviewUpdate)
      this.queue = nextQueue
      this.publishQueueState()
      this.processNext()
      return taskIds
    }
    if (review) throw new Error('A reviewed admission requires optimization tasks')
    return definitions.map(def => this.addTask(def))
  }

  /**
   * Remove a task from the queue (only if not running)
   */
  removeTask(taskId: string): boolean {
    const index = this.queue.findIndex(t => t.id === taskId)
    if (index === -1) return false

    this.cancelQueuedTasks([this.queue[index]])
    console.log(`[TaskQueue] Removed task: ${taskId}`)
    this.publishQueueState()
    return true
  }

  private cancelQueuedTasks(tasks: QueuedTask[]): void {
    if (!tasks.length) return
    if (this.pendingRequeue) throw new Error('Commit the pending requeue before cancelling queued tasks')
    if (this.pendingTerminalTask) this.commitPendingTerminalTask()
    const ids = new Set(tasks.map(task => task.id))
    const remaining = this.queue.filter(task => !ids.has(task.id))
    const completedAt = new Date().toISOString()
    const cancelled: QueuedTask[] = tasks.map(task => ({ ...task, status: 'cancelled', completedAt }))
    this.saveQueueSnapshot(remaining, this.currentTask, cancelled)
    this.queue = remaining
    for (const task of cancelled) {
      this.recordCompletedTask(task)
      this.addTaskHistoryEntry(task, 'task-cancelled', `Cancelled: ${task.label}`)
      this.resolveTaskCompletion(task)
      this.emitTaskComplete(task)
    }
    if (!this.queue.length && !this.currentTask) void this.processNext()
  }

  waitForTask(taskId: string): Promise<QueuedTask> {
    if (this.currentTask?.id === taskId || this.queue.some(task => task.id === taskId)) {
      return new Promise(resolve => {
        const waiters = this.taskCompletionWaiters.get(taskId) ?? new Set<(task: QueuedTask) => void>()
        waiters.add(resolve)
        this.taskCompletionWaiters.set(taskId, waiters)
      })
    }
    const completedTask = this.completedTasks.find(task => task.id === taskId)
    if (completedTask) return Promise.resolve(completedTask)
    throw new Error(`Task ${taskId} is no longer available`)
  }

  /**
   * Reorder the queue
   */
  reorderQueue(taskIds: string[]): void {
    const byId = new Map(this.queue.map(task => [task.id, task]))
    if (taskIds.length !== this.queue.length || new Set(taskIds).size !== taskIds.length || taskIds.some(id => !byId.has(id))) throw new Error('Queue reorder must contain each queued task exactly once')
    if (this.pendingTerminalTask || this.pendingRequeue) throw new Error('Commit the pending queue transition before reordering the queue')
    const reordered = taskIds.map(id => byId.get(id)!)
    this.saveQueueSnapshot(reordered, this.currentTask)
    this.queue = reordered
    console.log(`[TaskQueue] Queue reordered`)
    this.publishQueueState()
  }

  /**
   * Clear all queued tasks (not the current running task)
   */
  clearQueue(): void {
    this.cancelQueuedTasks(this.queue)
    console.log(`[TaskQueue] Queue cleared`)
    this.publishQueueState()

    // If no task is currently running, resume monitoring
    if (!this.currentTask && this.monitoringWasPausedByUs) {
      console.log('[TaskQueue] Queue cleared with no running task, resuming live monitoring')
      this.monitoringWasPausedByUs = false
      getLiveMonitoringService().resume()
    }
  }

  /**
   * Pause the queue and checkpoint resumable analysis work.
   */
  pauseQueue(): void {
    if (!this.pendingTerminalTask && !this.pendingRequeue) this.saveQueueSnapshot(this.queue, this.currentTask, [], undefined, true)
    this.isPaused = true
    if ((this.currentTask?.type === 'optimization-preflight' || this.currentTask?.type === 'media-analysis') && !this.taskPauseRequested && !this.taskCommitStarted) {
      this.taskPauseRequested = true
      this.currentTaskAbortController?.abort(new DOMException('Task paused', 'AbortError'))
    }
    console.log(`[TaskQueue] Queue paused`)
    this.publishQueueState()
  }

  async stopForShutdown(): Promise<void> {
    const queueWasPaused = this.isPaused
    this.shuttingDown = true
    this.pauseQueue()
    if (this.currentTask) this.cancelCurrentTask()
    if (this.isProcessing) await new Promise<void>(resolve => this.processingIdleWaiters.push(resolve))
    this.isPaused = queueWasPaused
    await this.persistPendingQueue()
  }

  /**
   * Resume the queue
   */
  resumeQueue(): void {
    if (this.pendingTerminalTask) this.commitPendingTerminalTask()
    if (this.pendingRequeue) this.commitPendingRequeue()
    this.saveQueueSnapshot(this.queue, this.currentTask, [], undefined, false)
    this.isPaused = false
    console.log(`[TaskQueue] Queue resumed`)
    this.publishQueueState()
    this.processNext()
  }

  /**
   * Cancel the current running task
   */
  cancelCurrentTask(): void {
    if (!this.currentTask || this.cancelRequested || this.pendingTerminalTask || this.pendingRequeue) return
    if (this.taskCommitStarted) {
      console.info(`[TaskQueue] ${this.currentTask.label} is publishing its verified result; cancellation is closed`)
      return
    }

    console.log(`[TaskQueue] Cancelling current task: ${this.currentTask.label}`)
    this.cancelRequested = true
    this.interruptionRequested = this.shuttingDown
    this.taskPauseRequested = false
    this.currentTaskAbortController?.abort(new Error('Task cancelled'))
    this.currentTask.status = 'cancelling'
    this.emitQueueUpdate()

    // Also cancel in underlying services
    switch (this.currentTask.type) {
      case 'library-scan':
      case 'source-scan':
        getSourceManager().stopScan()
        break
      case 'music-scan':
        if (this.currentTask.sourceId) getSourceManager().cancelMusicScan(this.currentTask.sourceId)
        break
      case 'series-completeness':
        getSeriesCompletenessService().cancel()
        break
      case 'collection-completeness':
        getMovieCollectionService().cancel()
        break
      case 'transcode':
        getTranscodingService().cancel()
        break
      case 'optimization-preflight':
        break
      case 'optimization-calibration':
        break
    }
  }

  /**
   * Check if a task of the given type is currently running or queued
   * for the specified source/library combination
   */
  hasActiveTask(type: TaskType, sourceId?: string, libraryId?: string): boolean {
    const matches = (t: QueuedTask) =>
      t.type === type &&
      t.sourceId === sourceId &&
      t.libraryId === libraryId

    if (this.currentTask && matches(this.currentTask)) return true
    return this.queue.some(matches)
  }

  /**
   * Get current queue state
   */
  getQueueState(): QueueState {
    return {
      currentTask: this.currentTask,
      queue: [...this.queue],
      isPaused: this.isPaused,
      completedTasks: [...this.completedTasks],
    }
  }

  /**
   * Get all queued and currently running tasks
   */
  getTasks(): QueuedTask[] {
    return [...this.queue, ...(this.currentTask ? [this.currentTask] : [])]
  }

  /**
   * Get activity history (task completions)
   */
  getTaskHistory(): ActivityLogEntry[] {
    return [...this.taskHistory]
  }

  /**
   * Get monitoring history
   */
  getMonitoringHistory(): ActivityLogEntry[] {
    return [...this.monitoringHistory]
  }

  /**
   * Add monitoring event to history
   */
  addMonitoringEvent(message: string): void {
    const entry: ActivityLogEntry = {
      id: this.generateId(),
      timestamp: new Date().toISOString(),
      type: 'monitoring',
      message,
    }

    this.monitoringHistory.unshift(entry)
    if (this.monitoringHistory.length > TaskQueueService.MAX_HISTORY_ENTRIES) {
      this.monitoringHistory = this.monitoringHistory.slice(0, TaskQueueService.MAX_HISTORY_ENTRIES)
    }

    // Persist to database
    try {
      const db = getDatabase()
      db.saveActivityLogEntry({ entryType: 'monitoring', message })
    } catch (err) {
      console.error('[TaskQueue] Failed to persist monitoring event:', getErrorMessage(err))
    }

    this.emitHistoryUpdate()
  }

  /**
   * Clear task history
   */
  clearTaskHistory(): void {
    getDatabase().clearTaskHistory()
    this.taskHistory = []
    this.completedTasks = []
    this.emitHistoryUpdate()
    this.emitQueueUpdate()
  }

  /**
   * Clear monitoring history
   */
  clearMonitoringHistory(): void {
    getDatabase().clearActivityLog('monitoring')
    this.monitoringHistory = []
    this.emitHistoryUpdate()
  }

  /**
   * Load persisted task history from database on startup
   */
  async loadPersistedHistory(reconcile?: () => Promise<void>, deferExecution = false): Promise<void> {
    if (this.recoveryInProgress) throw new Error('Task queue recovery is already in progress')
    this.recoveryInProgress = true
    this.executionDeferred = deferExecution
    try {
      await this.loadPersistedHistoryInternal()
      await reconcile?.()
    } catch (error) {
      this.recoveryFailed = true
      this.isPaused = true
      throw error
    } finally {
      this.recoveryInProgress = false
    }
    if (!deferExecution) void this.processNext()
  }

  /** Called after startup recovery and application endpoint initialization. */
  startRecoveredQueue(): void {
    if (this.recoveryInProgress || this.recoveryFailed) throw new Error('Task queue recovery has not completed')
    this.executionDeferred = false
    void this.processNext()
  }

  private async loadPersistedHistoryInternal(): Promise<void> {
    try {
      const db = getDatabase()

      const dbTasks = db.getTaskHistory(TaskQueueService.MAX_COMPLETED_TASKS)
      this.completedTasks = dbTasks.map((row: { taskId: string; type: string; label: string; sourceId: string | null; libraryId: string | null; mediaItemId: number | null; batchId: string | null; status: string; error: string | null; result: string | null; createdAt: string; startedAt: string | null; completedAt: string | null }) => ({
        id: row.taskId,
        type: row.type as TaskType,
        label: row.label,
        sourceId: row.sourceId || undefined,
        libraryId: row.libraryId || undefined,
        mediaItemId: row.mediaItemId ?? undefined,
        batchId: row.batchId ?? undefined,
        status: row.status as TaskStatus,
        error: row.error || undefined,
        result: row.result ? JSON.parse(row.result) : undefined,
        createdAt: row.createdAt,
        startedAt: row.startedAt || undefined,
        completedAt: row.completedAt || undefined,
      }))

      const taskEntries = db.getActivityLog('task', TaskQueueService.MAX_HISTORY_ENTRIES)
      this.taskHistory = taskEntries.map((row: { id: number; entryType: string; message: string; taskId: string | null; taskType: string | null; createdAt: string }) => ({
        id: `db_${row.id}`,
        timestamp: row.createdAt,
        type: row.entryType as ActivityLogEntry['type'],
        message: row.message,
        taskId: row.taskId || undefined,
        taskType: (row.taskType as TaskType) || undefined,
      }))

      const monEntries = db.getActivityLog('monitoring', TaskQueueService.MAX_HISTORY_ENTRIES)
      this.monitoringHistory = monEntries.map((row: { id: number; entryType: string; message: string; createdAt: string }) => ({
        id: `db_${row.id}`,
        timestamp: row.createdAt,
        type: 'monitoring' as const,
        message: row.message,
      }))

      console.log(`[TaskQueue] Loaded ${this.completedTasks.length} tasks, ${this.taskHistory.length} task events, ${this.monitoringHistory.length} monitoring events from DB`)
    } catch (err) {
      console.error('[TaskQueue] Failed to load persisted history:', getErrorMessage(err))
    }

    const db = getDatabase()
    db.setSeriesCompletenessInvalidationHandler((sourceId: string, libraryId: string) => {
      this.queueSeriesCompletenessRecovery(sourceId, libraryId)
    })

    // Re-enqueue tasks that were pending when the app last quit
    await this.restorePendingQueue()

    for (const scope of db.consumeInvalidatedSeriesCompletenessScopes()) {
      this.queueSeriesCompletenessRecovery(scope.sourceId, scope.libraryId)
    }
  }

  /**
   * Persist any in-flight or queued tasks on app shutdown.
   * Queued tasks (and the interrupted running task) are saved to pending_tasks so
   * they can be restored on next startup. All are also logged as interrupted.
   */
  async persistInterruptedTasks(): Promise<void> {
    // Clear any pending progress throttle timer
    if (this.progressThrottleTimer) {
      clearTimeout(this.progressThrottleTimer)
      this.progressThrottleTimer = null
    }

    const now = new Date().toISOString()
    try {
      if (this.pendingTerminalTask) this.commitPendingTerminalTask()
      if (this.pendingRequeue) this.commitPendingRequeue()
      const interrupted = [...(this.currentTask ? [this.currentTask] : []), ...this.queue]
        .map(task => ({ ...task, status: 'interrupted' as const, completedAt: now }))
      this.saveQueueSnapshot(this.queue, this.currentTask, interrupted)
      for (const task of interrupted) {
        getDatabase().saveActivityLogEntry({
          entryType: 'task-interrupted',
          message: `Interrupted (app quit${task.id === this.currentTask?.id ? '' : ', was queued'}): ${task.label}`,
          taskId: task.id, taskType: task.type,
        })
      }
    } catch (err) {
      console.error('[TaskQueue] Failed to persist interrupted tasks:', getErrorMessage(err))
      throw err
    }
  }

  /**
   * Restore any tasks that were pending when the app last quit.
   * Called once on startup after loadPersistedHistory().
   */
  async restorePendingQueue(): Promise<void> {
    if (this.currentTask || this.queue.length) throw new Error('Cannot restore pending tasks into an active queue')
    try {
      this.recoveryFailed = false
      const db = getDatabase()
      this.isPaused = await db.getSetting(SETTING_KEYS.task_queue_paused_on_shutdown) === 'true'
      const pending = db.getPendingTasks()
      if (pending.length === 0) return
      const restoredTasks: QueuedTask[] = []
      const failedTasks: QueuedTask[] = []
      for (const row of pending) {
        try {
          const savedTask = row.payloadJson ? JSON.parse(row.payloadJson) as QueuedTask : undefined
          if (savedTask && (savedTask.id !== row.taskId || savedTask.type !== row.type)) throw new Error('Persisted task identity does not match its queue record')
          if ((row.type === 'transcode' || row.type === 'optimization-preflight') && !savedTask?.options) throw new Error('Persisted optimization plan is unavailable')
          restoredTasks.push({
            ...(savedTask ?? {
              type: row.type as TaskType,
              label: row.label,
              sourceId: row.sourceId ?? undefined,
              libraryId: row.libraryId ?? undefined,
              artistId: row.artistId ?? undefined,
            }),
            id: row.taskId,
            createdAt: row.createdAt,
            status: 'queued',
            progress: undefined,
            completedAt: undefined,
            error: undefined,
          })
        } catch (error) {
          const message = `Could not resume interrupted task: ${getErrorMessage(error)}`
          console.error(`[TaskQueue] ${row.label}: ${message}`)
          failedTasks.push({
            id: row.taskId, type: row.type as TaskType, label: row.label, sourceId: row.sourceId ?? undefined,
            libraryId: row.libraryId ?? undefined, status: 'failed', error: message,
            createdAt: row.createdAt, completedAt: new Date().toISOString(),
          })
        }
      }

      this.saveQueueSnapshot(restoredTasks, null, failedTasks)
      this.queue = restoredTasks
      for (const task of failedTasks) {
        this.recordCompletedTask(task)
        this.addTaskHistoryEntry(task, 'task-failed', `${task.label}: ${task.error}`)
      }
      this.publishQueueState()
      if (restoredTasks.length > 0) {
        console.log(`[TaskQueue] Restored ${restoredTasks.length} task(s) from previous session`)
        if (!this.isPaused) this.processNext()
      }
    } catch (err) {
      // Startup/shutdown must not overwrite the last durable snapshot after a
      // recovery failure. Propagate the failure to the application lifecycle.
      this.recoveryFailed = true
      this.isPaused = true
      console.error('[TaskQueue] Failed to restore pending queue:', getErrorMessage(err))
      throw err
    }
  }

  /**
   * Remove all queued tasks for a specific source
   * Called when a source is deleted
   */
  removeTasksForSource(sourceId: string): void {
    // Cancel current task if it belongs to this source
    if (this.currentTask?.sourceId === sourceId) {
      this.cancelCurrentTask()
    }

    // Remove queued tasks for this source
    this.cancelQueuedTasks(this.queue.filter(task => task.sourceId === sourceId))

    // Remove from completed tasks history
    this.completedTasks = this.completedTasks.filter(task => task.sourceId !== sourceId)

    // Notify UI of queue change
    this.emitQueueUpdate()

    console.log(`[TaskQueueService] Removed tasks for source: ${sourceId}`)
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Process the next task in the queue
   */
  notifySourceMutationComplete(): void {
    void this.processNext()
  }

  private async processNext(): Promise<void> {
    // Maintenance must run after durable recovery/completion has released all queue owners.
    if (!this.executionDeferred && !this.recoveryInProgress && !this.recoveryFailed && !this.shuttingDown &&
        !this.isProcessing && !this.pendingTerminalTask && !this.pendingRequeue && !this.queue.length && !this.currentTask) {
      void getTranscodingService().pruneMeasuredSamples()
    }
    // Don't start if paused, already processing, or queue is empty
    if (this.executionDeferred || this.recoveryInProgress || this.recoveryFailed || this.shuttingDown || this.isPaused || this.isProcessing || this.pendingTerminalTask || this.pendingRequeue || this.queue.length === 0) {
      // If queue is empty and we paused monitoring, resume after a brief delay
      // to allow post-scan operations (auto-completeness, quality analysis) to finish
      if (!this.shuttingDown && !this.recoveryInProgress && this.queue.length === 0 && !this.currentTask && this.monitoringWasPausedByUs && !this.monitoringResumeTimer) {
        this.monitoringResumeTimer = setTimeout(() => {
          this.monitoringResumeTimer = null
          this.monitoringWasPausedByUs = false
          console.log('[TaskQueue] All tasks complete, resuming live monitoring')
          getLiveMonitoringService().resume()
        }, 5000)
      }
      return
    }

    if (blocksSourceTask(this.queue[0].sourceId)) return
    const task: QueuedTask = { ...this.queue[0], status: 'running', startedAt: new Date().toISOString() }
    const remaining = this.queue.slice(1)
    try {
      this.saveQueueSnapshot(remaining, task)
    } catch (error) {
      this.isPaused = true
      console.error('[TaskQueue] Cannot persist task start; queue paused:', getErrorMessage(error))
      try {
        this.saveQueueSnapshot(this.queue, this.currentTask)
      } catch (pauseError) {
        console.error('[TaskQueue] Could not persist the paused queue:', getErrorMessage(pauseError))
      }
      this.publishQueueState()
      return
    }

    // Cancel any pending monitoring resume (new task arrived during delay)
    if (this.monitoringResumeTimer) {
      clearTimeout(this.monitoringResumeTimer)
      this.monitoringResumeTimer = null
    }

    // Pause monitoring when we start processing (first task)
    if (!this.monitoringWasPausedByUs) {
      const liveMonitoring = getLiveMonitoringService()
      if (liveMonitoring.isActiveAndEnabled()) {
        console.log('[TaskQueue] Pausing live monitoring during task execution')
        liveMonitoring.pause()
        this.monitoringWasPausedByUs = true
      }
    }

    this.isProcessing = true
    this.queue = remaining
    this.currentTask = task
    this.cancelRequested = false
    this.interruptionRequested = false
    this.taskPauseRequested = false
    this.taskYieldRequested = false
    this.taskCommitStarted = false
    this.currentTaskAbortController = new AbortController()

    this.publishQueueState()

    console.log(`[TaskQueue] Starting task: ${task.label}`)

    try {
      await this.executeTask(task)

      if (this.taskYieldRequested && !this.cancelRequested) {
        this.finishRequeue(task, false)
        return
      } else if (this.cancelRequested) {
        task.status = this.interruptionRequested ? 'interrupted' : 'cancelled'
        this.addTaskHistoryEntry(task, this.interruptionRequested ? 'task-interrupted' : 'task-cancelled', `${this.interruptionRequested ? 'Interrupted (app quit)' : 'Cancelled'}: ${task.label}`)
      } else if ((task.result?.failedCount ?? 0) > 0) {
        task.status = 'partial'
        this.addTaskHistoryEntry(task, 'task-partial', this.formatCompletionMessage(task))
      } else {
        task.status = 'completed'
        this.addTaskHistoryEntry(task, 'task-complete', this.formatCompletionMessage(task))
      }
    } catch (error: unknown) {
      const errorMsg = getErrorMessage(error) || 'Unknown error'
      const isCancellation = this.cancelRequested || errorMsg === 'Task cancelled'

      if (this.taskPauseRequested && !this.cancelRequested) {
        this.finishRequeue(task, true)
        return
      } else if (isCancellation) {
        task.status = this.interruptionRequested ? 'interrupted' : 'cancelled'
        this.addTaskHistoryEntry(task, this.interruptionRequested ? 'task-interrupted' : 'task-cancelled', `${this.interruptionRequested ? 'Interrupted (app quit)' : 'Cancelled'}: ${task.label}`)
        console.log(`[TaskQueue] Task ${this.interruptionRequested ? 'interrupted for shutdown' : 'cancelled'}: ${task.label}`)
      } else {
        task.status = 'failed'
        task.error = errorMsg
        this.addTaskHistoryEntry(task, 'task-failed', `Failed: ${task.label} - ${task.error}`)
        console.error(`[TaskQueue] Task failed: ${task.label} (type=${task.type}, sourceId=${task.sourceId || 'all'}, libraryId=${task.libraryId || 'all'})`, error)
        try {
          getDatabase().createNotification({
            type: 'error',
            title: 'Task failed',
            message: `${task.label}: ${errorMsg}`,
            sourceId: task.sourceId,
            sourceName: task.label,
          })
          emitNotificationCreated()
        } catch (err) { console.error('[TaskQueue] Failed to create notification:', err) }
      }
    }

    task.completedAt = new Date().toISOString()

    this.pendingTerminalTask = task
    try {
      this.commitPendingTerminalTask()
    } catch (error) {
      // Keep the finished task in memory and stop execution until its result can
      // be persisted. Do not retry the operation or advertise a durable result.
      this.isPaused = true
      console.error('[TaskQueue] Terminal queue transaction failed; queue paused:', getErrorMessage(error))
    } finally {
      this.isProcessing = false
      for (const resolve of this.processingIdleWaiters.splice(0)) resolve()
      this.publishQueueState()
      setImmediate(() => this.processNext())
    }
  }

  /** A paused/yielded task is still owned until its queue position is durable. */
  private finishRequeue(task: QueuedTask, front: boolean): void {
    this.pendingRequeue = {
      task: { ...task, status: 'queued', progress: undefined, startedAt: undefined, completedAt: undefined, error: undefined },
      front,
    }
    try {
      this.commitPendingRequeue()
    } catch (error) {
      this.isPaused = true
      console.error('[TaskQueue] Could not persist requeue; queue paused:', getErrorMessage(error))
    } finally {
      this.isProcessing = false
      for (const resolve of this.processingIdleWaiters.splice(0)) resolve()
      this.publishQueueState()
      setImmediate(() => this.processNext())
    }
  }

  private commitPendingRequeue(): void {
    const pending = this.pendingRequeue
    if (!pending) return
    const next = pending.front ? [pending.task, ...this.queue] : [...this.queue, pending.task]
    this.saveQueueSnapshot(next, null)
    this.queue = next
    this.currentTask = null
    this.pendingRequeue = null
    this.taskYieldRequested = false
    this.taskPauseRequested = false
    this.currentTaskAbortController = undefined
  }

  private commitPendingTerminalTask(): void {
    const task = this.pendingTerminalTask
    if (!task) return
    const remaining: QueuedTask[] = task.status === 'interrupted'
      ? [{ ...task, status: 'queued', progress: undefined, completedAt: undefined, error: undefined }, ...this.queue]
      : this.queue
    this.saveQueueSnapshot(remaining, null, [task])
    this.queue = remaining
    this.currentTask = null
    this.pendingTerminalTask = null
    this.cancelRequested = false
    this.taskPauseRequested = false
    this.currentTaskAbortController = undefined
    this.recordCompletedTask(task)
    this.emitTaskComplete(task)
    this.resolveTaskCompletion(task)
  }

  private recordCompletedTask(task: QueuedTask): void {
    // Add to completed tasks
    this.completedTasks.unshift(task)
    if (this.completedTasks.length > TaskQueueService.MAX_COMPLETED_TASKS) {
      const evicted = this.completedTasks.slice(TaskQueueService.MAX_COMPLETED_TASKS)
      this.completedTasks = this.completedTasks.slice(0, TaskQueueService.MAX_COMPLETED_TASKS)
      // Remove history entries for evicted tasks to prevent memory leak
      const evictedIds = new Set(evicted.map(t => t.id))
      this.taskHistory = this.taskHistory.filter(entry => !entry.taskId || !evictedIds.has(entry.taskId))
    }

  }

  private resolveTaskCompletion(task: QueuedTask): void {
    const waiters = this.taskCompletionWaiters.get(task.id)
    if (!waiters) return
    this.taskCompletionWaiters.delete(task.id)
    for (const resolve of waiters) resolve(task)
  }

  /**
   * Execute a task based on its type
   */
  private async executeTask(task: QueuedTask): Promise<void> {
    // Throttled library:updated emission — lets the UI show items as they're scanned/analyzed
    let lastLibraryUpdateTime = 0
    const LIBRARY_UPDATE_INTERVAL = 3000

    const progressCallback = (progress: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string; optimStreamSealedEvidence?: NonNullable<TaskProgress['optimStreamSealedEvidenceBySource']>[number] }) => {
      if (this.cancelRequested && !progress.optimStreamSealedEvidence) {
        throw new Error('Task cancelled')
      }

      const current = progress.current ?? 0
      const total = progress.total ?? 0
      // Calculate percentage if not provided
      const percentage = progress.percentage ?? (task.type === 'optimization-preflight' ? undefined : total > 0 ? Math.round((current / total) * 100) : 0)
      const previousSealedEvidence = task.progress?.optimStreamSealedEvidenceBySource
      const optimStreamSealedEvidenceBySource = progress.optimStreamSealedEvidence
        ? mergeOptimStreamSealedEvidenceBySource(previousSealedEvidence ?? [], progress.optimStreamSealedEvidence)
        : previousSealedEvidence

      task.progress = {
        current,
        total,
        ...(percentage === undefined ? {} : { percentage }),
        phase: progress.phase ?? 'processing',
        currentItem: progress.currentItem,
        ...(optimStreamSealedEvidenceBySource ? { optimStreamSealedEvidenceBySource } : {}),
      }
      this.emitProgressUpdate()
      if (this.cancelRequested) throw new Error('Task cancelled')

      // Periodically tell the renderer to reload data so items appear during scans
      const now = Date.now()
      if (now - lastLibraryUpdateTime >= LIBRARY_UPDATE_INTERVAL) {
        lastLibraryUpdateTime = now
        const updateType = (task.type === 'music-scan' || task.type === 'music-completeness') ? 'music' : 'media'
        this.sendLibraryUpdated(updateType)
      }
    }

    switch (task.type) {
      case 'library-scan':
        await this.executeLibraryScan(task, progressCallback)
        break

      case 'source-scan':
        await this.executeSourceScan(task, progressCallback)
        break

      case 'series-completeness':
        await this.executeSeriesCompleteness(task, progressCallback)
        this.sendLibraryUpdated()
        try { getDatabase().createNotification({ type: 'info', title: 'Series completeness analyzed', message: task.label || 'TV series completeness analysis complete' }); emitNotificationCreated() } catch (err) { console.error('[TaskQueue] Failed to create notification:', err) }
        break

      case 'collection-completeness':
        await this.executeCollectionCompleteness(task, progressCallback)
        this.sendLibraryUpdated()
        try { getDatabase().createNotification({ type: 'info', title: 'Collection completeness analyzed', message: task.label || 'Movie collection completeness analysis complete' }); emitNotificationCreated() } catch (err) { console.error('[TaskQueue] Failed to create notification:', err) }
        break

      case 'music-completeness':
        await this.executeMusicCompleteness(task, progressCallback)
        this.sendLibraryUpdated('music')
        try { getDatabase().createNotification({ type: 'info', title: 'Music completeness analyzed', message: task.label || 'Artist completeness analysis complete' }); emitNotificationCreated() } catch (err) { console.error('[TaskQueue] Failed to create notification:', err) }
        break

      case 'music-scan':
        await this.executeMusicScan(task, progressCallback)
        this.sendLibraryUpdated('music')
        break

      case 'quality-analysis':
        {
        await getQualityAnalyzer().loadThresholdsFromDatabase()
        const errors: string[] = []
        const analysisResult = await getQualityAnalyzer().analyzeAllMediaItems(
          (current, total) => {
            progressCallback({ current, total, phase: 'Refreshing media quality' })
            this.sendToRenderer(IPC_CHANNELS.qualityAnalysisProgress, { current, total })
          },
          () => this.cancelRequested,
          task.sourceId,
          task.libraryId,
          this.currentTaskAbortController!.signal,
          undefined,
          (mediaItemId, error) => errors.push(`Media item ${mediaItemId ?? 'unknown'}: ${getErrorMessage(error)}`),
        )
        const itemsScanned = typeof analysisResult === 'number' ? analysisResult : analysisResult.itemsScanned
        task.result = { itemsScanned, failedCount: errors.length, errors }
        if (errors.length === 0 && !this.cancelRequested) {
          await getDatabase().deleteSetting(SETTING_KEYS.optimization_quality_reanalysis_pending)
        }
        }
        this.sendLibraryUpdated()
        break
      case 'media-analysis': {
        const options = task.options as MediaAnalysisOptions
        const errors = new Set(task.result?.errors ?? [])
        let currentItem: string | undefined
        const analysisResult = await getQualityAnalyzer().analyzeAllMediaItems(
          (current, total) => progressCallback({ current, total, phase: 'Measuring media files', currentItem }),
          () => this.cancelRequested,
          task.sourceId,
          task.libraryId,
          this.currentTaskAbortController!.signal,
          undefined,
          (mediaItemId, error) => errors.add(`Media item ${mediaItemId}: ${getErrorMessage(error)}`),
          {
            completedMediaItemIds: options.completedMediaItemIds,
            onItemStarted: (title, current, total) => {
              currentItem = title
              progressCallback({ current, total, phase: 'Measuring media files', currentItem })
            },
            onItemComplete: mediaItemId => {
              options.completedMediaItemIds.push(mediaItemId)
              void this.persistPendingQueue().catch(error => console.error('[TaskQueue] Failed to persist pending queue:', getErrorMessage(error)))
            },
            shouldYield: () => this.queue.some(queuedTask => queuedTask.type !== 'media-analysis'),
          },
        )
        const itemsScanned = typeof analysisResult === 'number' ? analysisResult : analysisResult.itemsScanned
        if (typeof analysisResult !== 'number') this.taskYieldRequested = true
        task.result = { itemsScanned, failedCount: errors.size, errors: [...errors] }
        if (typeof analysisResult === 'number' && errors.size === 0 && !this.cancelRequested) {
          await getDatabase().deleteSetting(SETTING_KEYS.optimization_savings_reanalysis_pending)
        }
        this.sendLibraryUpdated()
        break
      }

      case 'transcode':
        await this.executeTranscode(task, progressCallback)
        break

      case 'optimization-preflight':
        await this.executeOptimizationPreflight(task, progressCallback)
        break

      case 'optimization-calibration':
        await this.executeOptimizationCalibration(task, progressCallback)
        break

      default:
        throw new Error(`Unknown task type: ${task.type}`)
    }
  }

  private async executeOptimizationPreflight(
    task: QueuedTask,
    onProgress: (progress: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string; optimStreamSealedEvidence?: NonNullable<TaskProgress['optimStreamSealedEvidenceBySource']>[number] }) => void,
  ): Promise<void> {
    const payload = task.options as { requestId: string; request: ShowTranscodeRequest; preflightId: string; batchId: string; mediaType?: string }
    const checkpointPrefix = `${PREFLIGHT_CHECKPOINT_SETTING_PREFIX}${payload.requestId}.`
    const signal = this.currentTaskAbortController!.signal
    const result: ShowTranscodePreflight = await getTranscodingService().preflightShowTranscode(payload.request, {
      signal,
      beginCommit: () => { signal.throwIfAborted(); this.taskCommitStarted = true },
      waitUntilRunning: async () => { signal.throwIfAborted() },
      update: update => onProgress({
        current: update.progress?.current,
        total: update.progress?.total,
        percentage: update.progress?.percentage,
        phase: update.phase,
        currentItem: update.progress?.currentItem,
        optimStreamSealedEvidence: update.progress?.optimStreamSealedEvidence,
      }),
      preflightId: payload.preflightId,
      batchId: payload.batchId,
      loadEpisodeCheckpoint: async mediaItemId => {
        const raw = await getDatabase().getSetting(`${checkpointPrefix}${mediaItemId}`)
        if (!raw) return undefined
        const checkpoint = JSON.parse(raw) as ShowTranscodeEpisodeCheckpoint
        if (checkpoint.version !== 1 || checkpoint.plan.mediaItemId !== mediaItemId) throw new Error(`Invalid optimization checkpoint for media item ${mediaItemId}`)
        return checkpoint
      },
      saveEpisodeCheckpoint: async (mediaItemId, checkpoint) => {
        await getDatabase().setSetting(`${checkpointPrefix}${mediaItemId}`, JSON.stringify(checkpoint))
      },
    })
    task.result = { preflightId: result.preflightId, batchId: result.batchId, episodeCount: result.episodeCount, mediaItemId: payload.request.mediaItemId, mediaType: payload.mediaType }
  }

  private async executeOptimizationCalibration(
    task: QueuedTask,
    onProgress: (progress: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void,
  ): Promise<void> {
    const signal = this.currentTaskAbortController!.signal
    signal.throwIfAborted()
    const sources = await getSourceManager().getEnabledSources()
    const libraries: Array<{ sourceId: string; libraryId: string; name: string; type: string; itemCount?: number }> = []
    const checkpointKey = `${CALIBRATION_CHECKPOINT_SETTING_PREFIX}${task.id}`
    // Restart with fresh evidence: checkpoint records cannot establish current file,
    // playback profile or device identity. Keep the old checkpoint until rewritten.
    type CalibrationRecordContext = {
      key?: string
      stage: string
      groupKey: string
      contextKey?: string
      mediaItemId?: number
      sourceCodec?: string
      hdrFormat?: string
      targetCodec?: 'hevc' | 'av1'
      reason?: string
    }
    type MeasuredCalibrationRecord = CalibrationRecordContext & CalibrationCandidateEvidence & {
      status: 'measured'
      encoder: string
      gpuId?: string
      preset: string
      crf: number
    }
    type UnvalidatedCalibrationRecord = CalibrationRecordContext & {
      status: 'unvalidated'
      role: 'calibration' | 'holdout' | 'unvalidated'
      scopeKey?: string
      reason: string
    }
    const measurements: Array<MeasuredCalibrationRecord | UnvalidatedCalibrationRecord> = []
    const startedAt = performance.now()
    const attemptedMediaIds = new Set<number>()
    const stageExecution: Array<{ stage: string; groups: number; eligibleGroups: number; plannedObservations: number; completedObservations: number; elapsedMs: number }> = []
    for (const source of sources) {
      signal.throwIfAborted()
      const sourceLibraries = await getSourceManager().getLibraries(source.source_id)
      libraries.push(...sourceLibraries
        .filter(library => library.type === 'movie' || library.type === 'show')
        .map(library => ({ sourceId: source.source_id, libraryId: library.id, name: library.name, type: library.type, itemCount: library.itemCount })))
      onProgress({ phase: 'inventory', current: libraries.length, total: libraries.length, currentItem: source.source_id })
    }
    const mediaItems = libraries.flatMap(library => getDatabase().getMediaItems({ sourceId: library.sourceId, libraryId: library.libraryId }).filter(item => item.file_path))
    const playbackProfiles = (await getDatabase().playbackTargetProfiles.list()).sort((a, b) => a.id.localeCompare(b.id))
    const playbackContexts = [
      { targetProfileId: null, playbackPolicy: 'allow-transcoding' as const, profile: undefined },
      ...playbackProfiles.flatMap(profile => (['allow-transcoding', 'avoid-video-transcoding', 'direct-play'] as const).map(playbackPolicy => ({ targetProfileId: profile.id, playbackPolicy, profile }))),
    ]
    const taskOptions = task.options as { includeAv1?: unknown } | undefined
    const includeAv1 = taskOptions?.includeAv1 === true
    const stages = calibrationCodecStages(includeAv1)
    getLoggingService().info('[OptimizationCalibration]', 'Calibration started', {
      taskId: task.id,
      libraryCount: libraries.length,
      mediaItemCount: mediaItems.length,
      playbackContexts: playbackContexts.map(({ targetProfileId, playbackPolicy }) => ({ targetProfileId, playbackPolicy })),
      stages: stages.map(stage => stage.stage),
    })
    const measureRepresentatives = async (items: typeof mediaItems, targetCodec: 'hevc' | 'av1', stage: string): Promise<void> => {
      const stageStartedAt = performance.now()
      const groups = new Map<string, typeof mediaItems>()
      for (const item of items) {
        const key = calibrationInventoryKey(item)
        const group = groups.get(key) ?? []
        group.push(item)
        groups.set(key, group)
      }
      const representatives = [...groups.keys()].sort().flatMap(groupKey =>
        selectCalibrationRepresentatives(groups.get(groupKey)!, APP_CONFIG.transcoding.calibrationRepresentativesPerGroup)
          .map(representative => ({ ...representative, groupKey })))
      getLoggingService().info('[OptimizationCalibration]', 'Calibration representatives selected', {
        stage,
        groupCount: groups.size,
        representativeCount: representatives.length,
        representativesPerGroup: APP_CONFIG.transcoding.calibrationRepresentativesPerGroup,
      })
      const contexts = playbackContexts.filter(context => context.playbackPolicy === 'allow-transcoding' || playbackProfileSupportsOptimizationCodec(targetCodec, context.profile?.definition.video.codecs))
      const titleCounts = new Map([...groups.keys()].map(groupKey => [groupKey, 0]))
      for (const representative of representatives) titleCounts.set(representative.groupKey, (titleCounts.get(representative.groupKey) ?? 0) + 1)
      for (const [groupKey, count] of titleCounts) {
        if (count >= 3) continue
        for (const context of contexts) measurements.push({ stage, groupKey, contextKey: JSON.stringify([context.targetProfileId, context.playbackPolicy]), role: 'unvalidated', status: 'unvalidated', reason: `Only ${count} independent titles; two training titles and one holdout are required` })
      }
      const jobs = representatives.filter(representative => titleCounts.get(representative.groupKey)! >= 3).flatMap(representative => contexts.map(context => ({ ...representative, context }))).map((job, index) => ({ ...job, index }))
      let completedRepresentatives = 0
      let nextRepresentativeIndex = 0
      let checkpointWrite = Promise.resolve()
      const saveCheckpoint = async (): Promise<void> => {
        checkpointWrite = checkpointWrite.then(() => getDatabase().setSetting(checkpointKey, JSON.stringify(measurements)))
        await checkpointWrite
      }
      const processRepresentative = async ({ item, groupKey, role, context, index }: typeof jobs[number]): Promise<void> => {
          signal.throwIfAborted()
          if (item.id !== undefined) attemptedMediaIds.add(item.id)
          const contextKey = JSON.stringify([context.targetProfileId, context.playbackPolicy])
          const measurementKeyPrefix = JSON.stringify([stage, groupKey, contextKey, role, item.id])
          onProgress({ phase: stage, current: completedRepresentatives, total: jobs.length, currentItem: item.title })
          let measuredCandidates: MeasuredCandidate[] = []
          let calibrationScopeKey: string | undefined
          let deviceFingerprints: Readonly<Record<string, string>> | undefined
          let preflightValidated = false
          let maximumOutputBytesPerSecond: number | undefined
          let rateLimits: EncoderRateLimits | undefined
          let failureReason: string | undefined
          try {
            const preflight = await getTranscodingService().preflightShowTranscode({
              mediaItemId: item.id,
              sourceId: item.source_id!,
              libraryId: item.library_id,
              remeasure: true,
              options: {
                optimizationMode: 'transcode',
                targetCodec,
                qualityProfile: 'balanced',
                encoderPolicy: 'automatic',
                targetProfileId: context.targetProfileId,
                targetContainerSelection: 'automatic',
                playbackPolicy: context.playbackPolicy,
                transcodingEngine: 'ffmpeg',
                outputMode: 'copy',
              },
            }, {
              signal,
              beginCommit: () => undefined,
              waitUntilRunning: async () => { signal.throwIfAborted() },
              update: update => onProgress({ phase: stage, current: completedRepresentatives, total: jobs.length, currentItem: [item.title, update.progress?.currentItem ?? update.phase].filter(Boolean).join(' · ') }),
              preflightId: `calibration_${task.id}_${stage}_${index}`,
              batchId: `calibration_${task.id}`,
              calibration: true,
              onMeasuredCandidates: async (candidates, complete, scopeKey, maximumRate, encoderRateLimits, runtimeFingerprints) => {
                measuredCandidates = candidates
                calibrationScopeKey = scopeKey
                deviceFingerprints = runtimeFingerprints
                maximumOutputBytesPerSecond = maximumRate
                rateLimits = encoderRateLimits
                preflightValidated = complete
              },
            })
            signal.throwIfAborted()
            const episode = preflight.episodes[0]
            preflightValidated = isCompleteCalibrationObservation(preflightValidated, episode)
            if (preflightValidated && normalizeVideoCodec(episode?.sourceAnalysis?.video?.codec) !== normalizeVideoCodec(item.video_codec)) {
              preflightValidated = false
              failureReason = 'Analyzed source codec differs from calibration inventory; refresh the library before calibration'
            }
            if (!preflightValidated) failureReason ??= episode?.reason ?? 'Calibration did not complete a valid candidate catalogue'
            else if (!calibrationScopeKey || maximumOutputBytesPerSecond === undefined || !Number.isFinite(maximumOutputBytesPerSecond) || measuredCandidates.length === 0) {
              preflightValidated = false
              failureReason = 'Calibration has no complete scoped candidate evidence'
            }
          } catch (error) {
            signal.throwIfAborted()
            preflightValidated = false
            failureReason = error instanceof Error ? error.message : String(error)
          }
          if (calibrationScopeKey && maximumOutputBytesPerSecond !== undefined && Number.isFinite(maximumOutputBytesPerSecond)) {
            for (const measuredCandidate of measuredCandidates) {
              measurements.push({ key: `${measurementKeyPrefix}:${candidateEncodingKey(measuredCandidate)}`, stage, role, groupKey, contextKey, scopeKey: calibrationScopeKey, mediaItemId: item.id, sourceCodec: item.video_codec, hdrFormat: item.hdr_format ?? 'SDR', targetCodec, status: 'measured', preflightValidated, maximumOutputBytesPerSecond, rateLimit: rateLimits?.[measuredCandidate.encoder], reason: failureReason, measuredCandidate, deviceFingerprint: deviceFingerprints?.[candidateDeviceKey(measuredCandidate)], encoder: measuredCandidate.encoder, gpuId: measuredCandidate.gpuId, preset: measuredCandidate.preset, crf: measuredCandidate.quality })
            }
          }
          if (failureReason !== undefined) {
            measurements.push({ key: measurementKeyPrefix, stage, role, groupKey, contextKey, scopeKey: calibrationScopeKey, mediaItemId: item.id, sourceCodec: item.video_codec, hdrFormat: item.hdr_format ?? 'SDR', targetCodec, status: 'unvalidated', reason: failureReason })
          }
          await saveCheckpoint()
          completedRepresentatives++
          onProgress({ phase: stage, current: completedRepresentatives, total: jobs.length, currentItem: item.title })
      }
      const workerCount = Math.min(APP_CONFIG.transcoding.calibrationRepresentativeConcurrency, jobs.length)
      const results = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
        while (true) {
          signal.throwIfAborted()
          const index = nextRepresentativeIndex++
          const representative = jobs[index]
          if (!representative) return
          await processRepresentative(representative)
        }
      }))
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
      signal.throwIfAborted()
      stageExecution.push({ stage, groups: groups.size, eligibleGroups: [...titleCounts.values()].filter(count => count >= 3).length,
        plannedObservations: jobs.length, completedObservations: completedRepresentatives, elapsedMs: Math.round(performance.now() - stageStartedAt) })
    }
    const stageInventory = stages.map(stage => ({
      ...stage,
      items: mediaItems.filter(item => normalizeVideoCodec(item.video_codec) === stage.sourceCodec),
    }))
    const stageCoverage = stageInventory.map(({ items, ...stage }) => ({
      ...stage,
      sourceCount: items.length,
      contextCount: playbackContexts.filter(context => context.playbackPolicy === 'allow-transcoding' || playbackProfileSupportsOptimizationCodec(stage.targetCodec, context.profile?.definition.video.codecs)).length,
    }))
    getLoggingService().info('[OptimizationCalibration]', 'Calibration source codecs inventoried', {
      codecs: mediaItems.reduce<Record<string, number>>((counts, item) => {
        const codec = normalizeVideoCodec(item.video_codec)
        counts[codec] = (counts[codec] ?? 0) + 1
        return counts
      }, {}),
      stageCoverage,
    })
    for (const { items, targetCodec, stage } of stageInventory) {
      signal.throwIfAborted()
      await measureRepresentatives(items, targetCodec, stage)
    }
    const excludedFormats = new Set<string>()
    for (const item of mediaItems) {
      const formatKey = calibrationInventoryKey(item)
      if (calibrationStagesForSource(item.video_codec, includeAv1).length || excludedFormats.has(formatKey)) continue
      const sourceCodec = normalizeVideoCodec(item.video_codec)
      const reason = calibrationStagesForSource(item.video_codec, true).length
        ? 'AV1 calibration is disabled for this source codec'
        : `Source codec ${sourceCodec} has no forward conversion in the calibration catalogue`
      measurements.push({ key: `unsupported:${formatKey}`, stage: 'unsupported-source', role: 'unvalidated', groupKey: formatKey, mediaItemId: item.id, sourceCodec: item.video_codec, hdrFormat: item.hdr_format ?? 'SDR', status: 'unvalidated', reason })
      excludedFormats.add(formatKey)
    }
    const failedGroups = new Set(measurements.filter(measurement => measurement.status === 'unvalidated' && measurement.role !== 'unvalidated').map(measurement => JSON.stringify([measurement.stage, measurement.groupKey, measurement.contextKey])))
    const evidence = measurements.filter((measurement): measurement is MeasuredCalibrationRecord => measurement.status === 'measured' && !failedGroups.has(JSON.stringify([measurement.stage, measurement.groupKey, measurement.contextKey])))
    const entries = buildValidatedCalibrationEntries(evidence, new Date().toISOString())
    const coverage = summarizeCalibrationCoverage(measurements, entries)
    const { uncoveredScopes, missingProfiles } = coverage
    const sparseCount = measurements.filter(measurement => measurement.role === 'unvalidated' && measurement.stage !== 'unsupported-source').length
    const incompleteCount = failedGroups.size + sparseCount + uncoveredScopes.length + missingProfiles.length
    const profileStatus = entries.length > 0 ? incompleteCount ? 'partial' : 'validated' : 'unvalidated'
    signal.throwIfAborted()
    this.taskCommitStarted = true
    if (entries.length) await getTranscodingService().mergeOptimizationCalibration(entries)
    task.result = { libraries, libraryCount: libraries.length, representatives: attemptedMediaIds.size, measurements, stageCoverage, stageExecution,
      coverage, elapsedMs: Math.round(performance.now() - startedAt), excludedSourceFormats: excludedFormats.size,
      calibrationEntries: entries.length, calibrationStatus: profileStatus, status: entries.length ? incompleteCount ? 'partial' : 'completed' : 'failed',
      validation: entries.length ? 'holdout-measured' : 'unvalidated',
      outputApprovalCalibrated: false, failedCount: incompleteCount, sparseCount, uncoveredScopes, missingProfiles,
      unvalidated: measurements.filter(measurement => measurement.status !== 'measured').length }
    if (!entries.length) throw new Error('Calibration produced no holdout-validated search priors; prior settings were preserved')
    getLoggingService().info('[OptimizationCalibration]', 'Calibration completed', {
      taskId: task.id,
      libraryCount: libraries.length,
      mediaItemCount: mediaItems.length,
      measuredCount: measurements.filter(measurement => measurement.status === 'measured').length,
      unvalidatedCount: measurements.filter(measurement => measurement.status !== 'measured').length,
      validatedCalibrationEntries: entries.length,
      status: profileStatus,
    })
  }

  private async executeTranscode(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    if (!task.mediaItemId) throw new Error('Missing mediaItemId for transcode task')
    const service = getTranscodingService()

    onProgress({
      current: 0,
      total: 100,
      percentage: 0,
      phase: 'initializing',
      currentItem: task.label,
    })

    const success = await service.transcode(
      task.mediaItemId,
      task.options || {},
      (p) => {
        safeSend(this.mainWindow, IPC_CHANNELS.transcodingProgress, { mediaItemId: task.mediaItemId, ...p })
        onProgress({
          current: Math.round(p.percent),
          total: 100,
          percentage: p.percent,
          phase: p.phase ?? p.status,
          currentItem: task.label,
        })
      },
      () => { this.currentTaskAbortController!.signal.throwIfAborted(); this.taskCommitStarted = true }
    )
    if (success) {
      const db = getDatabase()
      const job = await db.mediaRemuxJobs.getLatest(task.mediaItemId)
      if (job?.outputAnalysis) {
        const output = JSON.parse(job.outputAnalysis) as { encodedReductionBytes?: number; retainedOriginalBytes?: number; physicallyReclaimedBytes?: number; qualityVerification?: NonNullable<QueuedTask['result']>['qualityVerification']; playbackVerification?: NonNullable<QueuedTask['result']>['playbackVerification'] }
        task.result = {
          encodedReductionBytes: output.encodedReductionBytes,
          outputBytes: job.actualOutputBytes ?? undefined,
          retainedOriginalBytes: output.retainedOriginalBytes,
          physicallyReclaimedBytes: output.physicallyReclaimedBytes,
          qualityVerification: output.qualityVerification,
          playbackVerification: output.playbackVerification,
        }
      }
    } else if (!this.cancelRequested) {
      throw new Error('Transcoding ended without producing a verified output')
    }
  }

  private async executeLibraryScan(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    if (!task.sourceId || !task.libraryId) {
      throw new Error('Library scan requires sourceId and libraryId')
    }

    // Check if this is the first scan for this library
    const db = getDatabase()
    const existingScanTime = db.getLibraryScanTime(task.sourceId, task.libraryId)
    const isFirstScan = !existingScanTime

    const manager = getSourceManager()
    const result = await manager.scanLibrary(task.sourceId, task.libraryId, onProgress)
    let optimizationCandidates: OptimizationCandidateScanSummary | undefined
    let optimizationCandidateError: string | undefined
    if (result.success) {
      try {
        optimizationCandidates = await getTranscodingService().discoverLibraryOptimizationCandidates(task.sourceId, task.libraryId)
      } catch (error) {
        optimizationCandidateError = getErrorMessage(error)
      }
    }

    task.result = {
      itemsScanned: result.itemsScanned,
      itemsAdded: result.itemsAdded,
      itemsUpdated: result.itemsUpdated,
      itemsRemoved: result.itemsRemoved,
      isFirstScan,
      optimizationCandidates,
      optimizationCandidateError,
      errors: result.errors,
    }

    if (!result.success) {
      throw new Error(result.errors.length > 0 ? result.errors.join('; ') : 'Library scan did not complete successfully')
    }
  }

  private async executeSourceScan(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    if (!task.sourceId) {
      throw new Error('Source scan requires sourceId')
    }

    const manager = getSourceManager()
    const db = getDatabase()

    // Get all enabled libraries for this source
    type LibraryInfo = { libraryId: string; libraryName: string; libraryType: string; isEnabled: boolean; lastScanAt: string | null; itemsScanned: number }
    const libraries = db.getSourceLibraries(task.sourceId) as LibraryInfo[]
    const enabledLibraries = libraries.filter((lib: LibraryInfo) => lib.isEnabled)

    let totalScanned = 0
    let totalAdded = 0
    let totalUpdated = 0
    let totalRemoved = 0
    let allLibrariesScannedSuccessfully = true
    let optimizationCandidateError: string | undefined
    const scanFailures: string[] = []
    const scanItemErrors: string[] = []

    for (let i = 0; i < enabledLibraries.length; i++) {
      const lib = enabledLibraries[i]

      // Update progress for overall source scan
      onProgress({
        current: i,
        total: enabledLibraries.length,
        phase: 'processing',
        currentItem: lib.libraryName,
        percentage: (i / enabledLibraries.length) * 100,
      })

      const result = await manager.scanLibrary(task.sourceId, lib.libraryId, (p) => {
        // Emit sub-progress
        onProgress({
          current: i,
          total: enabledLibraries.length,
          phase: p.phase,
          currentItem: p.currentItem,
          percentage: ((i + (p.percentage || 0) / 100) / enabledLibraries.length) * 100,
        })
      })

      totalScanned += result.itemsScanned || 0
      totalAdded += result.itemsAdded || 0
      totalUpdated += result.itemsUpdated || 0
      totalRemoved += result.itemsRemoved || 0
      allLibrariesScannedSuccessfully &&= result.success
      if (!result.success) scanFailures.push(`${lib.libraryName}: ${result.errors.join('; ') || 'scan failed'}`)
      else if (result.errors.length > 0) scanItemErrors.push(`${lib.libraryName}: ${result.errors.join('; ')}`)
    }

    let optimizationCandidates: OptimizationCandidateScanSummary | undefined
    if (allLibrariesScannedSuccessfully) {
      try {
        optimizationCandidates = await getTranscodingService().discoverSourceOptimizationCandidates(task.sourceId)
      } catch (error) {
        optimizationCandidateError = getErrorMessage(error)
      }
    } else optimizationCandidateError = 'One or more libraries failed to scan; source-wide candidates were not calculated.'

    task.result = {
      itemsScanned: totalScanned,
      itemsAdded: totalAdded,
      itemsUpdated: totalUpdated,
      itemsRemoved: totalRemoved,
      optimizationCandidates,
      optimizationCandidateError,
      errors: [...scanFailures, ...scanItemErrors],
    }
    if (scanFailures.length > 0) {
      throw new Error(`Source scan failed for ${scanFailures.length} libraries: ${scanFailures.join(' | ')}`)
    }
    if (scanFailures.length > 0) throw new Error(`Source scan failed for ${scanFailures.length} libraries: ${scanFailures.join(' | ')}`)
  }

  private async executeSeriesCompleteness(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    const service = getSeriesCompletenessService()
    const result = await service.analyzeAllSeries(onProgress, task.sourceId, task.libraryId)

    task.result = {
      itemsScanned: result.analyzed,
    }

    if (!result.completed && !this.cancelRequested) {
      throw new Error('Series analysis did not complete')
    }
  }

  private queueSeriesCompletenessRecovery(sourceId: string, libraryId: string): void {
    this.addTask({
      type: 'series-completeness',
      label: 'Recover invalidated series completeness',
      sourceId,
      libraryId,
    })
  }

  private async executeCollectionCompleteness(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    const service = getMovieCollectionService()
    const result = await service.analyzeAllCollections(onProgress, task.sourceId, task.libraryId)

    task.result = {
      itemsScanned: result.analyzed,
    }

    if (!result.completed && !this.cancelRequested) {
      throw new Error('Collection analysis did not complete')
    }
  }

  private async executeMusicCompleteness(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    const mbService = getMusicBrainzService()

    // Single artist analysis
    if (task.artistId) {
      const db = getDatabase()
      const artist = db.getMusicArtistById(task.artistId)
      if (!artist) throw new Error(`Artist not found: ${task.artistId}`)

      // Get albums by FK and name (same logic as music:analyzeArtistCompleteness IPC handler)
      const albums = getArtistAlbumsCombined(db, task.artistId, artist.name)

      onProgress({ phase: 'Analyzing artist', currentItem: artist.name, percentage: 5 })

      const errors: string[] = []
      const ownedTitles = albums.map(a => a.title)
      const ownedMbIds = albums.filter(a => a.musicbrainz_id).map(a => a.musicbrainz_id!)
      try {
        const completeness = await mbService.analyzeArtistCompleteness(
          artist.name, artist.musicbrainz_id, ownedTitles, ownedMbIds
        )
        await db.upsertArtistCompleteness(completeness)
      } catch (error) {
        errors.push(`Artist ${artist.name}: ${getErrorMessage(error)}`)
      }

      // Analyze track completeness for each album
      for (let i = 0; i < albums.length; i++) {
        if (this.cancelRequested) break
        const album = albums[i]
        if (!album.id) continue

        onProgress({ current: i + 1, total: albums.length, phase: 'Analyzing albums', currentItem: album.title })

        try {
          const tracks = db.getMusicTracks({ albumId: album.id })
          const trackTitles = tracks.map((t: { title: string }) => t.title)
          const albumCompleteness = await mbService.analyzeAlbumTrackCompleteness(
            album.id, album.artist_name, album.title, album.musicbrainz_id, trackTitles
          )
          if (albumCompleteness) {
            await db.upsertAlbumCompleteness(albumCompleteness)
          }
        } catch (albumError) {
          if (albumError instanceof MusicBrainzReleaseDataNotFoundError) {
            errors.push(`Album ${album.title}: ${getErrorMessage(albumError)}`)
          } else {
            errors.push(`Album ${album.title}: ${getErrorMessage(albumError)}`)
          }
        }
      }

      task.result = { itemsScanned: albums.length + 1, failedCount: errors.length, errors }
      return
    }

    // Full music completeness analysis
    const result = await mbService.analyzeAllMusic(onProgress, task.sourceId)

    task.result = {
      itemsScanned: (result.artistsAnalyzed || 0) + (result.albumsAnalyzed || 0) + result.skipped,
      skippedCount: result.skipped,
      failedCount: result.failedCount,
      errors: result.errors,
    }

  }

  private async executeMusicScan(task: QueuedTask, onProgress: (p: { current?: number; total?: number; percentage?: number; phase?: string; currentItem?: string }) => void): Promise<void> {
    if (!task.sourceId || !task.libraryId) {
      throw new Error('Music scan requires sourceId and libraryId')
    }

    const manager = getSourceManager()
    const { sourceId, libraryId } = task
    await manager.withSourceScan(sourceId, async provider => {
      const libraries = await provider.getLibraries()
      const library = libraries.find(lib => lib.id === libraryId)
      const result = await scanProviderMusic(provider, libraryId, onProgress)

      task.result = {
        itemsScanned: result.itemsScanned,
        itemsAdded: result.itemsAdded,
        itemsUpdated: result.itemsUpdated,
        itemsRemoved: result.itemsRemoved,
      }

      if (this.cancelRequested || result.cancelled) return

      if (!result.success && result.errors?.length > 0) {
        throw new Error(result.errors.join(', '))
      }

      // Analyze quality for all albums after scan
      const db = getDatabase()
      console.log(`[TaskQueue] Analyzing music quality for source ${task.sourceId}...`)
      await analyzeAlbumQuality(db, task.sourceId, (current, total) => onProgress({
        current,
        total,
        phase: 'music quality analysis',
        currentItem: `Album ${current} of ${total}`,
      }))
      console.log('[TaskQueue] Music quality analysis complete')
      if (result.success && !this.cancelRequested && library) {
        db.updateLibraryScanTime(sourceId, libraryId, library.name, library.type, result.itemsScanned)
      }
    })
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Send library:updated event to trigger UI refresh
   * Called after completeness tasks complete to refresh MediaBrowser
   */
  private sendLibraryUpdated(type: 'media' | 'music' = 'media'): void {
    emitLibraryUpdated({ type })
  }

  private generateId(): string {
    return `task_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  }

  private formatCompletionMessage(task: QueuedTask): string {
    const result = task.result
    if (!result) {
      return `Completed: ${task.label}`
    }

    const parts: string[] = []
    if (result.itemsScanned) parts.push(`${result.itemsScanned} scanned`)
    if (result.itemsAdded) parts.push(`${result.itemsAdded} added`)
    if (result.itemsUpdated) parts.push(`${result.itemsUpdated} updated`)
    if (result.itemsRemoved) parts.push(`${result.itemsRemoved} removed`)
    if (result.failedCount) parts.push(`${result.failedCount} item${result.failedCount === 1 ? '' : 's'} failed`)

    if (parts.length === 0) {
      return `Completed: ${task.label}`
    }

    return `Completed: ${task.label} (${parts.join(', ')})`
  }

  private addTaskHistoryEntry(task: QueuedTask, type: ActivityLogEntry['type'], message: string): void {
    const entry: ActivityLogEntry = {
      id: this.generateId(),
      timestamp: new Date().toISOString(),
      type,
      message,
      taskId: task.id,
      taskType: task.type,
    }

    this.taskHistory.unshift(entry)
    if (this.taskHistory.length > TaskQueueService.MAX_HISTORY_ENTRIES) {
      this.taskHistory = this.taskHistory.slice(0, TaskQueueService.MAX_HISTORY_ENTRIES)
    }

    // Persist to database
    try {
      const db = getDatabase()
      db.saveActivityLogEntry({ entryType: type, message, taskId: task.id, taskType: task.type })
    } catch (err) {
      console.error('[TaskQueue] Failed to persist activity log entry:', getErrorMessage(err))
    }

    this.emitHistoryUpdate()
  }

  // ============================================================================
  // IPC Communication
  // ============================================================================

  private emitQueueUpdate(): void {
    if (!this.pendingTerminalTask && !this.pendingRequeue) void this.persistPendingQueue().catch(error => console.error('[TaskQueue] Failed to persist pending queue:', getErrorMessage(error)))
    this.publishQueueState()
  }

  private publishQueueState(): void {
    this.sendToRenderer('taskQueue:updated', this.getQueueState())
    for (const listener of this.stateChangeListeners) {
      try { listener() } catch { /* ignore */ }
    }
  }

  onStateChange(listener: () => void): void {
    this.stateChangeListeners.push(listener)
  }

  private async persistPendingQueue(): Promise<void> {
    if (this.pendingTerminalTask) {
      this.commitPendingTerminalTask()
      return
    }
    if (this.pendingRequeue) {
      this.commitPendingRequeue()
      return
    }
    this.saveQueueSnapshot(this.queue, this.currentTask)
  }

  private saveQueueSnapshot(queue: QueuedTask[], current: QueuedTask | null, terminal: QueuedTask[] = [], review?: QueueReviewUpdate, paused = this.isPaused): void {
    if (this.recoveryFailed) throw new Error('Pending task recovery failed; the persisted queue must be recovered before writing')
    const tasks = [...(current ? [current] : []), ...queue]
    getDatabase().savePendingTasks(tasks.map(task => ({
      taskId: task.id, type: task.type, label: task.label,
      sourceId: task.sourceId, libraryId: task.libraryId, artistId: task.artistId,
      createdAt: task.createdAt, payload: task,
    })), paused, terminal.map(task => ({
      taskId: task.id, type: task.type, label: task.label,
      sourceId: task.sourceId, libraryId: task.libraryId, mediaItemId: task.mediaItemId, batchId: task.batchId,
      status: task.status, error: task.error, result: task.result as Record<string, unknown> | undefined,
      preflightId: (task.options as { queuePayload?: { preflightId?: string } } | undefined)?.queuePayload?.preflightId,
      preflightRequestId: task.type === 'optimization-preflight' ? (task.options as { requestId?: string } | undefined)?.requestId : undefined,
      createdAt: task.createdAt, startedAt: task.startedAt, completedAt: task.completedAt,
    })), review)
  }

  /**
   * Throttled version of emitQueueUpdate for progress events.
   * Limits IPC sends to avoid flooding the renderer during large scans.
   */
  private emitProgressUpdate(): void {
    if (this.progressThrottleTimer) {
      this.progressUpdatePending = true
      return
    }
    this.emitQueueUpdate()
    this.progressThrottleTimer = setTimeout(() => {
      this.progressThrottleTimer = null
      if (this.progressUpdatePending) {
        this.progressUpdatePending = false
        this.emitQueueUpdate()
      }
    }, TaskQueueService.PROGRESS_THROTTLE_MS)
  }

  private emitTaskComplete(task: QueuedTask): void {
    this.sendToRenderer('taskQueue:taskComplete', task)

    // Emit scan:completed for library/source scans to show toast notification
    if (task.status === 'completed' && (task.type === 'library-scan' || task.type === 'source-scan' || task.type === 'music-scan')) {
      this.sendToRenderer('scan:completed', {
        sourceId: task.sourceId,
        libraryId: task.libraryId,
        libraryName: task.label,
        itemsAdded: task.result?.itemsAdded || 0,
        itemsUpdated: task.result?.itemsUpdated || 0,
        itemsScanned: task.result?.itemsScanned || 0,
        isFirstScan: task.result?.isFirstScan || false,
        optimizationCandidates: task.result?.optimizationCandidates,
        optimizationCandidateError: task.result?.optimizationCandidateError,
      })

      // Create notification for scan completion
      try {
        const added = task.result?.itemsAdded || 0
        const updated = task.result?.itemsUpdated || 0
        const scanned = task.result?.itemsScanned || 0
        const parts = []
        if (added > 0) parts.push(`${added} added`)
        if (updated > 0) parts.push(`${updated} updated`)
        if (parts.length === 0) parts.push(`${scanned} scanned`)
        const optimizationCandidates = task.result?.optimizationCandidates as OptimizationCandidateScanSummary | undefined
        if (optimizationCandidates && optimizationCandidates.candidateCount > 0) {
          const candidates = `${optimizationCandidates.candidateCount} optimization candidates`
          if (optimizationCandidates.estimatedSavingsBytes === null) parts.push(candidates)
          else parts.push(`${candidates}, about ${formatCandidateSavings(optimizationCandidates.estimatedSavingsBytes)} potential savings`)
        }
        if (task.result?.optimizationCandidateError) parts.push('optimization candidate discovery failed')
        getDatabase().createNotification({
          type: 'scan_complete',
          title: 'Library scan complete',
          message: `${task.label}: ${parts.join(', ')}`,
          sourceId: task.sourceId,
          sourceName: task.label,
          itemCount: scanned,
        })
        emitNotificationCreated()
      } catch (err) { console.error('[TaskQueue] Failed to create notification:', err) }

      // Check for quality upgrades detected during this scan (video + music)
      try {
        if (task.startedAt) {
          const db = getDatabase()
          const videoUpgrades = db.getRecentlyUpgraded(1)
            .filter((u: { upgraded_at: string }) => u.upgraded_at >= task.startedAt!)
            .map((u: { title: string; previous_quality_tier: string; quality_tier: string }) =>
              `${u.title}: ${u.previous_quality_tier} → ${u.quality_tier}`)
          const musicUpgrades = db.getRecentlyUpgradedMusic(1)
            .filter((u: { upgraded_at: string }) => u.upgraded_at >= task.startedAt!)
            .map((u: { title: string; artist_name: string; previous_quality_tier: string; quality_tier: string }) =>
              `${u.title} (${u.artist_name}): ${u.previous_quality_tier} → ${u.quality_tier}`)
          const allUpgrades = [...videoUpgrades, ...musicUpgrades]
          if (allUpgrades.length > 0) {
            const summaries = allUpgrades.slice(0, 5)
            const message = allUpgrades.length <= 5
              ? summaries.join(', ')
              : `${summaries.join(', ')} + ${allUpgrades.length - 5} more`
            db.createNotification({
              type: 'info',
              title: `${allUpgrades.length} quality upgrade${allUpgrades.length !== 1 ? 's' : ''} detected`,
              message,
              sourceId: task.sourceId,
              sourceName: task.label,
              itemCount: allUpgrades.length,
            })
            emitNotificationCreated()
          }
        }
      } catch (err) { console.error('[TaskQueue] Failed to create upgrade notification:', err) }

      // Check wishlist for auto-completion after items were added or updated
      if ((task.result?.itemsAdded || 0) > 0 || (task.result?.itemsUpdated || 0) > 0) {
        getWishlistCompletionService().checkAndComplete().catch((err) => {
          console.error('[TaskQueue] Wishlist completion check failed:', getErrorMessage(err))
        })
      }

      // Auto-queue completeness analysis for scanned libraries
      if ((task.type === 'library-scan' || task.type === 'source-scan' || task.type === 'music-scan') &&
          ((task.result?.itemsAdded || 0) > 0 || (task.result?.itemsUpdated || 0) > 0 || (task.result?.itemsRemoved || 0) > 0)) {
        this.autoQueueCompleteness(task)
      }
    }
  }

  /**
   * Auto-trigger completeness analysis for libraries that were just scanned.
   * For 'show' libraries → targeted series completeness (only affected series, requires TMDB)
   * For 'movie' libraries → collection completeness task (requires TMDB)
   * For 'music' libraries → music quality analysis (no external API required)
   */
  private async autoQueueCompleteness(task: QueuedTask): Promise<void> {
    try {
      const db = getDatabase()

      if (!task.sourceId) return

      // For library scans, check the specific library type
      // For source scans, check all libraries for the source
      const libraries = task.libraryId
        ? db.getSourceLibraries(task.sourceId).filter(
            (l: { libraryId: string }) => l.libraryId === task.libraryId
          )
        : db.getSourceLibraries(task.sourceId).filter(
            (l: { isEnabled: boolean }) => l.isEnabled
          )

      const tmdbApiKey = await db.getSetting(SETTING_KEYS.tmdb_api_key)

      for (const lib of libraries) {
        if (lib.libraryType === 'show' && tmdbApiKey) {
          // Targeted: analyze only series whose episode counts changed
          this.autoAnalyzeAffectedSeries(task.sourceId, lib.libraryId, lib.libraryName)
        } else if (lib.libraryType === 'movie' && tmdbApiKey) {
          const taskId = this.addTask({
            type: 'collection-completeness',
            label: `Collection completeness: ${lib.libraryName}`,
            sourceId: task.sourceId,
            libraryId: lib.libraryId,
          })
          console.log(`[TaskQueue] Auto-queued collection completeness for ${lib.libraryName} (${taskId})`)
        } else if (lib.libraryType === 'music') {
          // Music quality analysis (already runs after music-scan tasks,
          // but also needed for library-scan/source-scan of music libraries)
          if (task.type !== 'music-scan') {
            this.autoRunMusicQualityAnalysis(task.sourceId, lib.libraryName)
          }
        }
      }
    } catch (err) {
      console.error('[TaskQueue] Auto-queue completeness failed:', getErrorMessage(err))
    }
  }

  /**
   * Run music quality analysis after a non-music-scan updates a music library.
   * (music-scan tasks already run quality analysis inline.)
   */
  private autoRunMusicQualityAnalysis(sourceId: string, libraryName: string): void {
    const doAnalysis = async () => {
      const db = getDatabase()
      console.log(`[TaskQueue] Auto-analyzing music quality for ${libraryName}...`)
      await analyzeAlbumQuality(db, sourceId)

      // Sync completeness — remove newly-owned items from missing lists (no API calls)
      const artistsSynced = db.syncArtistCompletenessAfterScan(sourceId)
      const albumsSynced = db.syncAlbumCompletenessAfterScan(sourceId)
      if (artistsSynced > 0 || albumsSynced > 0) {
        console.log(`[TaskQueue] Updated completeness for ${artistsSynced} artists, ${albumsSynced} albums in ${libraryName}`)
      }

      console.log(`[TaskQueue] Music quality analysis complete for ${libraryName}`)
      this.sendLibraryUpdated('music')
    }

    doAnalysis().catch(err => {
      console.error('[TaskQueue] Auto music quality analysis failed:', getErrorMessage(err))
    })
  }

  /**
   * Analyze only series whose episode counts changed after a scan.
   * Finds series that are new (no completeness record) or stale (owned count mismatch).
   * Removes completeness records for series with no remaining episodes.
   * Runs asynchronously to not block the scan completion flow.
   */
  private autoAnalyzeAffectedSeries(sourceId: string, libraryId: string, libraryName: string): void {
    const doAnalysis = async () => {
      const db = getDatabase()
      const service = getSeriesCompletenessService()

      // Get distinct series in this library from media_items
      const episodes = db.getMediaItems({ type: 'episode' as const, sourceId, libraryId }) as Array<{ series_title?: string; series_identity_key?: string | null }>
      const currentSeries = new Map<string, { title: string; count: number }>()
      for (const ep of episodes) {
        const identityKey = ep.series_identity_key
        if (!identityKey) throw new Error('Episode is missing its canonical series identity key')
        const series = currentSeries.get(identityKey)
        currentSeries.set(identityKey, { title: ep.series_title || identityKey, count: (series?.count || 0) + 1 })
      }

      // Get existing completeness records for this library
      const existing = db.getAllSeriesCompleteness(sourceId, libraryId)
      const existingMap = new Map<string, { owned_episodes: number }>(
        existing.filter(sc => sc.series_identity_key).map(sc => [sc.series_identity_key!, { owned_episodes: sc.owned_episodes }])
      )

      // Find affected series:
      // 1. New series (in media_items but no completeness record)
      // 2. Changed series (owned_episodes mismatch)
      const affectedSeries: Array<{ identityKey: string; title: string }> = []
      for (const [identityKey, { title, count }] of currentSeries) {
        const record = existingMap.get(identityKey)
        if (!record || record.owned_episodes !== count) {
          affectedSeries.push({ identityKey, title })
        }
      }

      // 3. Removed series (in completeness but no longer in media_items)
      for (const sc of existing) {
        if (sc.series_identity_key && !currentSeries.has(sc.series_identity_key) && sc.id) {
          // Series completely removed — delete the completeness record
          db.deleteSeriesCompleteness(sc.id)
          console.log(`[TaskQueue] Removed completeness for deleted series: ${sc.series_title}`)
        }
      }

      if (affectedSeries.length === 0) {
        console.log(`[TaskQueue] No series changes detected in ${libraryName}`)
        return
      }

      console.log(`[TaskQueue] Analyzing ${affectedSeries.length} affected series in ${libraryName}: ${affectedSeries.map(series => series.title).join(', ')}`)

      // Initialize TMDB service
      const tmdb = getTMDBService()
      await tmdb.initialize()

      // Analyze each affected series
      for (const { identityKey, title } of affectedSeries) {
        try {
          await service.analyzeSeries(identityKey, sourceId, libraryId)
          console.log(`[TaskQueue] Completed series analysis: ${title}`)
        } catch (err) {
          console.error(`[TaskQueue] Failed to analyze series "${title}":`, getErrorMessage(err))
        }
      }

      // Emit library updated so dashboard refreshes
      this.sendLibraryUpdated()
    }

    doAnalysis().catch(err => {
      console.error('[TaskQueue] Auto-analyze affected series failed:', getErrorMessage(err))
    })
  }

  private emitHistoryUpdate(): void {
    this.sendToRenderer('taskQueue:historyUpdated', {
      taskHistory: this.taskHistory,
      monitoringHistory: this.monitoringHistory,
    })
  }

  private sendToRenderer(channel: string, data: unknown): void {
    safeSend(this.mainWindow, channel, data)
  }
}

// ============================================================================
// Singleton Export
// ============================================================================

let taskQueueService: TaskQueueService | null = null

export function getTaskQueueService(): TaskQueueService {
  if (!taskQueueService) {
    taskQueueService = new TaskQueueService()
  }
  return taskQueueService
}
