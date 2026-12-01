import { describe, expect, it, vi, beforeEach } from 'vitest'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { getOptimizationQualityChoices, getTranscodingService } from '../../../../src/main/services/TranscodingService'
import { PreflightShowTranscodeSchema } from '../../../../src/main/validation/schemas'
import { registerTranscodingHandlers, resumeBackgroundPreflights } from '../../../../src/main/ipc/transcoding'
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../../../src/shared/ipcChannels'
import { MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION } from '../../../../src/main/services/MeasuredOptimizationPolicy'

vi.mock('@main/database/getDatabase')
vi.mock('@main/services/LoggingService', () => ({
  getLoggingService: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })
}))

const mockAddTasks = vi.fn()
const mockAddTask = vi.fn()
const mockGetTasks = vi.fn()
const mockGetQueueState = vi.fn()
vi.mock('../../../../src/main/services/TaskQueueService', () => ({
  getTaskQueueService: () => ({
    getTasks: mockGetTasks,
    getQueueState: mockGetQueueState,
    addTask: mockAddTask,
    addTasks: mockAddTasks,
  })
}))

describe('ShowOptimizationQueueAndPersistence', () => {
  let mockDb: any

  beforeEach(async () => {
    vi.clearAllMocks()
    mockGetQueueState.mockReturnValue({ currentTask: null, queue: [], completedTasks: [], isPaused: false })
    mockGetTasks.mockReturnValue([])
    mockAddTask.mockReturnValue('restored-task')
    mockDb = {
      getSetting: vi.fn(),
      getRawSetting: vi.fn().mockReturnValue(null),
      setSetting: vi.fn(),
      compareAndSetOptimizationReview: vi.fn(),
      getTaskHistory: vi.fn().mockReturnValue([]),
      deleteSetting: vi.fn(),
      getSettingsByPrefix: vi.fn().mockReturnValue({}),
      playbackTargetProfiles: {
        get: vi.fn().mockResolvedValue({ id: 'prof-1', name: 'Profile 1' }),
      },
      getMediaItem: vi.fn(),
      getMediaSource: vi.fn(),
      media: {
        getItemById: vi.fn(),
      },
      sources: {
        getSourceById: vi.fn(),
      },
    }

    const { getDatabase } = await import('@main/database/getDatabase')
    vi.mocked(getDatabase).mockReturnValue(mockDb)
  })

  it('awaits persisted background records and resumes only requests not already restored in the queue', async () => {
    const request = { sourceId: 'src1', libraryId: 'lib1', seriesTitle: 'Show', seriesIdentityKey: 'show', options: {} }
    const restored = { request, preflightId: 'preflight_existing', batchId: 'batch_existing' }
    const pending = { request: { ...request, seriesTitle: 'Other', seriesIdentityKey: 'other' }, preflightId: 'preflight_pending', batchId: 'batch_pending' }
    mockDb.getSettingsByPrefix.mockResolvedValue({
      'transcoding.backgroundPreflight.existing': JSON.stringify(restored),
      'transcoding.backgroundPreflight.pending': JSON.stringify(pending),
    })
    mockGetTasks.mockReturnValue([{ type: 'optimization-preflight', options: { requestId: 'existing', ...restored } }])
    await resumeBackgroundPreflights()
    expect(mockDb.getSettingsByPrefix).toHaveBeenCalledWith('transcoding.backgroundPreflight.')
    expect(mockAddTask).toHaveBeenCalledTimes(1)
    expect(mockAddTask).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ requestId: 'pending', ...pending }) }))
  })

  it('rejects fresh admission with an already published review identity', async () => {
    mockDb.getRawSetting.mockReturnValue('existing review')
    registerTranscodingHandlers()
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC_CHANNELS.transcodingStartPreflightShow)![1]
    await expect(handler({ senderFrame: { url: 'file:///test' } } as any, {
      requestId: 'existing', mediaItemId: 101, sourceId: 'src1', options: { outputMode: 'copy' },
    })).rejects.toThrow('already has a saved review')
    expect(mockAddTask).not.toHaveBeenCalled()
  })

  it('recovers an already published review without replacing approval or queued state', async () => {
    const request = { sourceId: 'src1', mediaItemId: 101, options: {} }
    const result = { preflightId: 'preflight_existing', batchId: 'batch_existing', userApproved: true, queuedAt: 'saved', episodes: [] }
    mockDb.getSetting.mockResolvedValue(JSON.stringify({ request, result }))
    const operation = { preflightId: result.preflightId, batchId: result.batchId, signal: new AbortController().signal, beginCommit: vi.fn(), waitUntilRunning: async () => undefined, update: vi.fn() }
    await expect(getTranscodingService().preflightShowTranscode(request, operation)).resolves.toMatchObject(result)
    expect(operation.beginCommit).toHaveBeenCalledOnce()
    expect(mockDb.setSetting).not.toHaveBeenCalled()
    await expect(getTranscodingService().preflightShowTranscode({ ...request, mediaItemId: 102 }, operation)).rejects.toThrow('does not match the recovering request')
    expect(mockDb.setSetting).not.toHaveBeenCalled()
  })

  it('rejects mismatched saved review identities on read', async () => {
    mockDb.getSetting.mockResolvedValue(JSON.stringify({ request: {}, result: { preflightId: 'other', episodes: [] } }))
    await expect(getTranscodingService().getShowPreflight('requested')).rejects.toThrow('Saved review identity does not match')
  })

  it('retains a saved show preflight after its legacy expiration timestamp', async () => {
    const transcodingService = getTranscodingService()
    const preflightId = 'expired_preflight_1'
    const expiredTime = new Date(Date.now() - 60000).toISOString()

    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1' },
      result: {
        preflightId,
        batchId: 'batch_1',
        expiresAt: expiredTime,
        userApproved: false,
        episodes: [
          {
            mediaItemId: 101,
            label: 'Show S01E01',
            compatible: true,
            decisionStatus: 'actionable',
          }
        ]
      }
    }))

    await expect(transcodingService.getShowPreflight(preflightId)).resolves.toMatchObject({ result: { preflightId, expiresAt: expiredTime } })
    expect(mockDb.deleteSetting).not.toHaveBeenCalled()
    expect(mockAddTasks).not.toHaveBeenCalled()
  })

  it('rejects review deletion of the shared cache or paths outside its owned directory', async () => {
    const service = getTranscodingService()
    for (const id of ['cache', 'CACHE', '../outside', 'nested/path', 'nested\\path']) {
      await expect(service.discardShowPreflight(id)).rejects.toThrow('Invalid preflight sample directory')
    }
    expect(mockDb.getSetting).not.toHaveBeenCalled()
    expect(mockDb.compareAndSetOptimizationReview).not.toHaveBeenCalled()
  })

  it('rejects path-like preflight operation identities before accessing review data', async () => {
    const signal = new AbortController().signal
    await expect(getTranscodingService().preflightShowTranscode({ sourceId: 'source', options: {} }, {
      signal, preflightId: '../outside', beginCommit: () => undefined, waitUntilRunning: async () => undefined, update: () => undefined,
    })).rejects.toThrow('Invalid preflight sample directory')
    expect(mockDb.getSetting).not.toHaveBeenCalled()
  })

  it('rejects request identities that cannot form valid preflight directories before queue admission', () => {
    const request = { mediaItemId: 101, sourceId: 'src1', options: { outputMode: 'copy' } }
    for (const requestId of ['../outside', 'nested/path', 'nested\\path', 'with space', 'invalid:identity']) {
      expect(PreflightShowTranscodeSchema.safeParse([{ ...request, requestId }]).success).toBe(false)
    }
    expect(PreflightShowTranscodeSchema.safeParse([{ ...request, requestId: 'review_123-456' }]).success).toBe(true)
  })

  it('throws when show preflight is not found', async () => {
    const transcodingService = getTranscodingService()
    mockDb.getSetting.mockResolvedValue(null)

    await expect(transcodingService.queueShowTranscode('nonexistent')).rejects.toThrow(
      'Show transcode preflight was not found'
    )
    expect(mockAddTasks).not.toHaveBeenCalled()
  })

  it('requires new measurement before approving or queuing plans from an older measurement method', async () => {
    const service = getTranscodingService()
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'old-measurement', batchId: 'batch-old', measurementVersion: MEASUREMENT_VERSION - 1,
        episodes: [{ mediaItemId: 101, decisionStatus: 'sample_required', compatible: true, params: { measuredCandidate: { encoder: 'qsv_h265', quality: 14, preset: 'medium', outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 1 } } }],
      },
    }))
    await expect(service.approveShowTranscode('old-measurement')).rejects.toThrow('Measurement or search policy changed')
    await expect(service.queueShowTranscode('old-measurement')).rejects.toThrow('Measurement or search policy changed')
    expect(mockAddTasks).not.toHaveBeenCalled()
  })

  it('requires a new search before approving or queuing plans from an older search policy', async () => {
    const service = getTranscodingService()
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'old-search', batchId: 'batch-old', measurementVersion: MEASUREMENT_VERSION,
        searchVersion: OPTIMIZATION_SEARCH_VERSION - 1,
        episodes: [{ mediaItemId: 101, decisionStatus: 'sample_required', compatible: true, params: { measuredCandidate: { encoder: 'qsv_h265', quality: 14, preset: 'medium', outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 1 } } }],
      },
    }))
    await expect(service.approveShowTranscode('old-search')).rejects.toThrow('Measurement or search policy changed')
    await expect(service.queueShowTranscode('old-search')).rejects.toThrow('Measurement or search policy changed')
    expect(mockAddTasks).not.toHaveBeenCalled()
  })

  it('persists sample group approval and restores it when the saved review is reopened', async () => {
    const service = getTranscodingService()
    const groupId = JSON.stringify([101, ['sample-hash']])
    const preflight = {
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'sample-review', batchId: 'batch-sample', measurementVersion: MEASUREMENT_VERSION,
        searchVersion: OPTIMIZATION_SEARCH_VERSION,
        episodes: [{
          mediaItemId: 101, label: 'Film', decisionStatus: 'sample_required', compatible: true, samplingRole: 'measured',
          sourceSha256: 'source-hash', sampleRepresentativeMediaItemId: 101, samplePaths: ['sample.mkv'], sampleHashes: ['sample-hash'],
          params: { encoder: 'qsv_h265', crf: 14, preset: 'medium', measuredCandidate: { encoder: 'qsv_h265', quality: 14, preset: 'medium', outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 1 } },
          options: { optimizationMode: 'transcode' }, operations: [], changes: [],
        }],
      },
    }
    mockDb.getSetting.mockResolvedValue(JSON.stringify(preflight))

    await expect(service.setShowSampleApproval('sample-review', groupId, true)).resolves.toEqual([groupId])
    const persisted = JSON.parse(mockDb.compareAndSetOptimizationReview.mock.calls.at(-1)![0].value)
    expect(persisted.result.sampleGroupApprovalFingerprints[groupId]).toMatch(/^[a-f0-9]{64}$/)
    mockDb.getSetting.mockResolvedValue(JSON.stringify(persisted))
    await expect(service.getShowPreflight('sample-review')).resolves.toMatchObject({ result: { approvedSampleGroupIds: [groupId] } })
  })

  it('rejects plan approval until every measured sample group has persisted approval', async () => {
    const service = getTranscodingService()
    const groupId = JSON.stringify([101, ['sample-hash']])
    const preflight = {
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'sample-review', batchId: 'batch-sample', measurementVersion: MEASUREMENT_VERSION,
        searchVersion: OPTIMIZATION_SEARCH_VERSION,
        episodes: [{ mediaItemId: 101, decisionStatus: 'sample_required', compatible: true, samplingRole: 'measured', sampleRepresentativeMediaItemId: 101, samplePaths: ['sample.mkv'], sampleHashes: ['sample-hash'], sourceSha256: 'source-hash', params: { measuredCandidate: { encoder: 'qsv_h265', quality: 14, preset: 'medium', outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 1 } } }],
      },
    }
    mockDb.getSetting.mockResolvedValue(JSON.stringify(preflight))
    await service.setShowSampleApproval('sample-review', groupId, false)
    mockDb.compareAndSetOptimizationReview.mockClear()
    await expect(service.approveShowTranscode('sample-review')).rejects.toThrow('Review and approve every measured sample group')
    mockDb.getSetting.mockResolvedValue(JSON.stringify(preflight))
    await service.setShowSampleApproval('sample-review', groupId, true)
    mockDb.getSetting.mockResolvedValue(JSON.stringify(JSON.parse(mockDb.compareAndSetOptimizationReview.mock.calls.at(-1)![0].value)))
    await expect(service.approveShowTranscode('sample-review')).resolves.toMatchObject({ userApproved: true, approvedSampleGroupIds: [groupId] })
  })

  it('projects quality choices using the member duration, size and retained-stream rate', () => {
    const candidate = { encoder: 'qsv_h265', preset: 'medium', quality: 18, outputBytes: 100, sampledDurationSeconds: 10, vmafMean: 99, vmafP5: 99, cambiMean: 0 }
    const cache = { version: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION, cacheKey: 'representative', sourceSha256: 'hash', complete: true, candidates: [candidate], sampleHashes: [[]], partialSamples: [], partialSampleHashes: [] }
    expect(getOptimizationQualityChoices(1000, 20, 5, cache, 'balanced').find(choice => choice.profile === 'balanced')).toMatchObject({ status: 'available', estimatedSavingsBytes: 700 })
    expect(getOptimizationQualityChoices(2000, 40, 20, cache, 'balanced').find(choice => choice.profile === 'balanced')).toMatchObject({ status: 'available', estimatedSavingsBytes: 800 })
    expect(getOptimizationQualityChoices(100, 20, 0, cache, 'balanced').find(choice => choice.profile === 'balanced')).toMatchObject({ status: 'no_positive_savings' })
  })

  it('binds representative approval to projected members and rejects orphaned projections', async () => {
    const service = getTranscodingService()
    const candidate = { encoder: 'qsv_h265', preset: 'medium', quality: 18, outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 0 }
    const representative = { mediaItemId: 101, compatible: true, decisionStatus: 'sample_required', samplingRole: 'measured', samplingGroupKey: 'profile-1', samplePaths: ['sample.mkv'], sampleHashes: ['sample-hash'], params: { measuredCandidate: candidate } }
    const projected = { mediaItemId: 102, compatible: true, decisionStatus: 'sample_required', samplingRole: 'projected', samplingGroupKey: 'profile-1', sampleRepresentativeMediaItemId: 101, sourceSha256: 'projected-source', params: { measuredCandidate: candidate } }
    const review = { request: { sourceId: 'src1' }, result: { preflightId: 'projection-review', batchId: 'projection-batch', measurementVersion: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION, episodes: [representative, projected] } }
    mockDb.getSetting.mockResolvedValue(JSON.stringify(review))
    await service.setShowSampleApproval('projection-review', JSON.stringify([101, ['sample-hash']]), true)
    const approved = JSON.parse(mockDb.compareAndSetOptimizationReview.mock.calls.at(-1)![0].value)
    approved.result.episodes[1].sourceSha256 = 'changed-source'
    mockDb.getSetting.mockResolvedValue(JSON.stringify(approved))
    await expect(service.approveShowTranscode('projection-review')).rejects.toThrow('Review and approve every measured sample group')
    approved.result.episodes = [projected]
    mockDb.getSetting.mockResolvedValue(JSON.stringify(approved))
    await expect(service.approveShowTranscode('projection-review')).rejects.toThrow('no complete representative sample evidence')
  })

  it('rejects stale same-size file analysis in the explicit stream-pruning review', async () => {
    const service = getTranscodingService()
    const file = path.resolve('src/main/services/TranscodingService.ts')
    const source = await fs.stat(file)
    const fingerprint = { size: source.size, mtimeMs: source.mtimeMs, ctimeMs: source.ctimeMs, ino: source.ino }
    const analysis = { success: true, filePath: file, fileSizeBytes: source.size, fileAnalysisFingerprint: { ...fingerprint, ctimeMs: source.ctimeMs - 1 }, audioTracks: [{ index: 1, isDefault: true }, { index: 2 }], subtitleTracks: [] }
    const item = { id: 101, title: 'Film', source_id: 'src1', library_id: 'lib1', file_path: file, deep_analysis: JSON.stringify(analysis) }
    mockDb.getMediaItem.mockReturnValue(item)
    mockDb.getMediaSource.mockReturnValue({ connection_config: JSON.stringify({ folderPath: path.dirname(file) }) })
    await expect(service.preflightRemux(101)).rejects.toThrow('Persisted file analysis is stale')
    expect(mockDb.setSetting).not.toHaveBeenCalled()
    item.deep_analysis = JSON.stringify({ ...analysis, fileAnalysisFingerprint: fingerprint })
    await expect(service.preflightRemux(101)).resolves.toMatchObject({ episodes: [{ mediaItemId: 101, decisionStatus: 'actionable', sourceSha256: createHash('sha256').update(await fs.readFile(file)).digest('hex') }] })
  })

  it('preflights a single movie without requiring a series identity', async () => {
    const transcodingService = getTranscodingService()
    mockDb.getMediaItem.mockReturnValue({
      id: 101,
      title: 'Movie',
      source_id: 'src1',
      series_identity_key: null,
    })

    const result = await transcodingService.preflightShowTranscode({
      mediaItemId: 101,
      sourceId: 'src1',
      options: { targetProfileId: 'prof-1' },
    })

    expect(result.episodes).toHaveLength(1)
    expect(result.episodes[0].compatible).toBe(false)
    expect(result.episodes[0].reason).toContain('no local source identity')
  })

  it('accepts an explicit no-target optimization without consulting the saved default', async () => {
    const transcodingService = getTranscodingService()
    mockDb.getSetting.mockResolvedValue('saved-default')
    mockDb.getMediaItem.mockReturnValue({
      id: 101,
      title: 'Movie',
      source_id: 'src1',
    })
    const request = {
      requestId: 'request-no-target',
      mediaItemId: 101,
      sourceId: 'src1',
      options: { targetProfileId: null, outputMode: 'copy' },
    }

    expect(PreflightShowTranscodeSchema.safeParse([request]).success).toBe(true)
    const result = await transcodingService.preflightShowTranscode(request)

    expect(result.episodes[0].reason).toContain('no local source identity')
    expect(mockDb.getSetting).not.toHaveBeenCalledWith('optimization_default_target_profile_id')
    expect(mockDb.playbackTargetProfiles.get).not.toHaveBeenCalled()
  })

  it('persists the consumed calibration snapshot fingerprint with the review', async () => {
    mockDb.getMediaItem.mockReturnValue({ id: 101, title: 'Movie', source_id: 'src1' })
    const result = await getTranscodingService().preflightShowTranscode({
      mediaItemId: 101, sourceId: 'src1', options: { targetProfileId: null, optimizationMode: 'remux_only' },
    })
    const fingerprint = createHash('sha256').update('[]').digest('hex')
    expect(result.calibrationFingerprint).toBe(fingerprint)
    expect(mockDb.setSetting).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(`"calibrationFingerprint":"${fingerprint}"`))
  })

  it('accepts an explicitly selected representative episode for a show preflight', () => {
    expect(PreflightShowTranscodeSchema.safeParse([{
      requestId: 'representative-retry',
      seasonNumber: 1,
      representativeMediaItemId: 123,
      sourceId: 'src1',
      options: { outputMode: 'copy' },
    }]).success).toBe(true)
  })

  it('accepts a remeasurement request for a newly discovered candidate set', () => {
    expect(PreflightShowTranscodeSchema.safeParse([{
      requestId: 'remeasure-candidates',
      seasonNumber: 1,
      selectedMediaItemIds: [123],
      remeasure: true,
      sourceId: 'src1',
      options: { outputMode: 'copy' },
    }]).success).toBe(true)
  })

  it('queues authorized episodes in sequence when preflight is valid', async () => {
    const transcodingService = getTranscodingService()
    const preflightId = 'valid_preflight_1'
    const sourcePath = path.resolve('src/main/services/TranscodingService.ts')
    const sourceStat = await fs.stat(sourcePath)
    mockDb.getMediaItem.mockImplementation((id: number) => ({
      id, title: `Show S01E0${id - 100}`, source_id: 'src1', library_id: 'lib1', file_path: sourcePath,
    }))
    mockDb.getMediaSource.mockReturnValue({ connection_config: JSON.stringify({ folderPath: path.dirname(sourcePath) }) })
    mockAddTasks.mockImplementation((tasks: unknown[]) => tasks.map((_, index) => `task-${index}`))

    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1' },
      result: {
        preflightId,
        batchId: 'batch_valid',
        userApproved: false,
        episodes: [
          {
            mediaItemId: 101,
            label: 'Show S01E01 Title',
            compatible: true,
            decisionStatus: 'actionable',
            sourceSize: sourceStat.size,
            sourceMtimeMs: sourceStat.mtimeMs,
            sourceSha256: createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex'),
            options: { crf: 20 },
            targetProfile: { id: 'prof-1', name: 'Profile 1' },
          },
          {
            mediaItemId: 102,
            label: 'Show S01E02 Title',
            compatible: true,
            decisionStatus: 'actionable',
            sourceSize: sourceStat.size,
            sourceMtimeMs: sourceStat.mtimeMs,
            sourceSha256: createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex'),
            options: { crf: 20 },
            targetProfile: { id: 'prof-1', name: 'Profile 1' },
          }
        ]
      }
    }))

    const saved = JSON.parse(await mockDb.getSetting())
    saved.request.seriesIdentityKey = 'tmdb:42'
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    await expect(transcodingService.queueShowTranscode(preflightId)).rejects.toThrow('reviewed optimization scope')
    expect(mockAddTasks).not.toHaveBeenCalled()
    delete saved.request.seriesIdentityKey
    saved.result.episodes[0].sourceSha256 = 'a'.repeat(64)
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    await expect(transcodingService.queueShowTranscode(preflightId)).rejects.toThrow('Source file contents changed')
    expect(mockAddTasks).not.toHaveBeenCalled()
    saved.result.episodes[0].sourceSha256 = createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex')
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    const result = await transcodingService.queueShowTranscode(preflightId)
    expect(result.batchId).toBe('batch_valid')
    expect(result.queuedMediaItemIds).toEqual([101, 102])

    expect(mockAddTasks).toHaveBeenCalledTimes(1)
    const queuedTasks = mockAddTasks.mock.calls[0][0]
    expect(queuedTasks).toHaveLength(2)
    expect(queuedTasks[0].mediaItemId).toBe(101)
    expect(queuedTasks[0].label).toBe('Show S01E01 Title')
    expect(queuedTasks[1].mediaItemId).toBe(102)
    expect(queuedTasks[1].label).toBe('Show S01E02 Title')

    const admission = mockAddTasks.mock.calls[0][1]
    expect(admission.key).toBe(`transcoding.preflight.${preflightId}`)
    expect(admission.expected).toBe(await mockDb.getSetting())
    expect(JSON.parse(admission.buildValue(result.queuedTaskIds)).result).toMatchObject({ queuedAt: expect.any(String), queuedTaskIds: result.queuedTaskIds, queuedMediaItemIds: [101, 102] })
    expect(mockDb.setSetting).not.toHaveBeenCalled()
  })

  it('requeues only failed or cancelled episodes from an already queued plan', async () => {
    const transcodingService = getTranscodingService()
    const preflightId = 'retry_preflight_1'
    const sourcePath = path.resolve('src/main/services/TranscodingService.ts')
    const sourceStat = await fs.stat(sourcePath)
    mockDb.getMediaItem.mockImplementation((id: number) => ({ id, title: `Episode ${id}`, source_id: 'src1', library_id: 'lib1', file_path: sourcePath }))
    mockDb.getMediaSource.mockReturnValue({ connection_config: JSON.stringify({ folderPath: path.dirname(sourcePath) }) })
    mockAddTasks.mockReturnValue(['retry-task-102'])
    mockGetQueueState.mockReturnValue({
      currentTask: null,
      queue: [],
      isPaused: false,
      completedTasks: [],
    })
    const sourceHash = createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex')
    const episode = (mediaItemId: number) => ({
      mediaItemId,
      label: `Episode ${mediaItemId}`,
      compatible: true,
      decisionStatus: 'actionable',
      sourceSize: sourceStat.size,
      sourceMtimeMs: sourceStat.mtimeMs,
      sourceSha256: sourceHash,
      options: { crf: 20 },
    })
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1' },
      result: {
        preflightId,
        batchId: 'batch_retry',
        queuedAt: '2026-01-01T00:00:00.000Z',
        queuedMediaItemIds: [101, 102],
        queuedAttempts: { 101: { taskId: 'task-101', status: 'completed' }, 102: { taskId: 'task-102', status: 'failed' } },
        userApproved: false,
        episodes: [episode(101), episode(102)],
      },
    }))

    const result = await transcodingService.queueShowTranscode(preflightId)

    expect(result).toEqual({ batchId: 'batch_retry', queuedMediaItemIds: [102], queuedTaskIds: ['retry-task-102'] })
    expect(mockAddTasks).toHaveBeenCalledTimes(1)
    expect(mockAddTasks.mock.calls[0][0]).toHaveLength(1)
    expect(mockAddTasks.mock.calls[0][0][0].mediaItemId).toBe(102)
    const admission = mockAddTasks.mock.calls[0][1]
    expect(JSON.parse(admission.buildValue(result.queuedTaskIds)).result).toMatchObject({ queuedMediaItemIds: [101, 102], queuedTaskIds: ['retry-task-102'], queuedAttempts: { 101: { status: 'completed' }, 102: { taskId: 'retry-task-102', status: 'queued' } } })
    expect(mockDb.setSetting).not.toHaveBeenCalled()
  })
})
