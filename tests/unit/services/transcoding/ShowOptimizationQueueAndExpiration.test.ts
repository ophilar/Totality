import { describe, expect, it, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { getTranscodingService } from '../../../../src/main/services/TranscodingService'
import { PreflightShowTranscodeSchema } from '../../../../src/main/validation/schemas'
import { registerTranscodingHandlers, resumeBackgroundPreflights } from '../../../../src/main/ipc/transcoding'
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../../../src/shared/ipcChannels'

// The tests use a real isolated managed-runtime directory; never inspect a user's installation.
let isolatedLocalAppData: string | undefined
const originalLocalAppData = process.env.LOCALAPPDATA
beforeAll(async () => {
  isolatedLocalAppData = await fs.mkdtemp(path.join(os.tmpdir(), 'totality-runtime-route-test-'))
  process.env.LOCALAPPDATA = isolatedLocalAppData
})
afterAll(async () => {
  if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = originalLocalAppData
  if (isolatedLocalAppData) await fs.rm(isolatedLocalAppData, { recursive: true, force: true })
})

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

  it('allows only explicit stream-copy command preview over the public parameters IPC', async () => {
    const service = getTranscodingService() as any
    const source = path.resolve('src/main/services/TranscodingService.ts')
    mockDb.getMediaItem.mockReturnValue({ id: 101, source_id: 'src1', library_id: 'lib1', file_path: source })
    mockDb.getMediaSource.mockReturnValue({ connection_config: JSON.stringify({ folderPath: path.dirname(source) }) })
    registerTranscodingHandlers()
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC_CHANNELS.transcodingGetParameters)![1]
    const event = { senderFrame: { url: 'file:///test' } } as any
    const analysis = vi.spyOn(service, 'getPlanningAnalysis').mockResolvedValue({
      success: true, filePath: source, container: 'matroska', durationMs: 120000,
      video: { index: 0, codec: 'hevc', width: 1920, height: 1080, bitDepth: 8, frameRate: 24, hdrFormat: 'SDR' },
      audioTracks: [], subtitleTracks: [],
    })
    try {
      const video = { optimizationMode: 'transcode', targetCodec: 'hevc', qualityProfile: 'balanced', encoderPolicy: 'software' }
      for (const options of [video, { ...video, encoder: 'x265', crf: 22, preset: 'medium' }, { ...video, optimizationMode: 'smart' }, { ...video, encoder: 'copy' }]) {
        await expect(handler(event, 101, options)).rejects.toThrow('Video optimization parameters require an OptimStream recommendation; prepare an optimization review')
      }
      expect(analysis).not.toHaveBeenCalled()
      const copy = await handler(event, 101, { optimizationMode: 'remux_only', targetContainer: 'mkv' })
      expect(copy.encoder).toBe('copy')
      expect(copy.ffmpegArgs.slice(copy.ffmpegArgs.indexOf('-c:v'), copy.ffmpegArgs.indexOf('-c:v') + 2)).toEqual(['-c:v', 'copy'])
      expect(copy.ffmpegArgs).toContain('<input>')
      expect(copy.ffmpegArgs.at(-1)).toBe('<output>.mkv')
      expect(analysis).toHaveBeenCalledOnce()
    } finally {
      analysis.mockRestore()
    }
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

  it('keeps an archived comparison review readable but refuses to queue it', async () => {
    const service = getTranscodingService()
    const request = { options: { encoderPolicy: 'compare' } }
    const result = { preflightId: 'archived-comparison', episodes: [] }
    mockDb.getSetting.mockResolvedValue(JSON.stringify({ request, result }))
    await expect(service.getShowPreflight(result.preflightId)).resolves.toMatchObject({ request })
    await expect(service.queueShowTranscode(result.preflightId)).rejects.toThrow('Run a new optimization review')
    expect(mockAddTasks).not.toHaveBeenCalled()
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
        userApproved: true,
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

  it('rejects a playback-compatible but non-queueable saved preflight at the queue boundary', async () => {
    const service = getTranscodingService()
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'quality-review', batchId: 'batch-quality', compatible: true,
        episodes: [{ mediaItemId: 101, compatible: true, decisionStatus: 'insufficient_evidence', operations: [] }],
      },
    }))
    await expect(service.queueShowTranscode('quality-review')).rejects.toThrow('No episodes have sufficient evidence')
    expect(mockAddTasks).not.toHaveBeenCalled()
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

  it.each([{ preset: 'p5' }, { crf: 26 }, { encoder: 'nvenc_av1' }])('does not admit a caller encoding coordinate to preflight: %o', coordinate => {
    expect(PreflightShowTranscodeSchema.safeParse([{
      requestId: 'no-encoding-override', mediaItemId: 123, sourceId: 'src1',
      options: { outputMode: 'copy', ...coordinate },
    }]).success).toBe(false)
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
        userApproved: true,
        episodes: [
          {
            mediaItemId: 101,
            label: 'Show S01E01 Title',
            compatible: true,
            decisionStatus: 'actionable',
            sourceSize: sourceStat.size,
            sourceMtimeMs: sourceStat.mtimeMs,
            sourceSha256: createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex'),
            options: { optimizationMode: 'remux_only', encoder: 'copy' },
          },
          {
            mediaItemId: 102,
            label: 'Show S01E02 Title',
            compatible: true,
            decisionStatus: 'actionable',
            sourceSize: sourceStat.size,
            sourceMtimeMs: sourceStat.mtimeMs,
            sourceSha256: createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex'),
            options: { optimizationMode: 'remux_only', encoder: 'copy' },
          }
        ]
      }
    }))

    const saved = JSON.parse(await mockDb.getSetting())
    saved.result.approvalFingerprint = createHash('sha256').update(JSON.stringify(saved.result.episodes)).digest('hex')
    saved.request.seriesIdentityKey = 'tmdb:42'
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    await expect(transcodingService.queueShowTranscode(preflightId)).rejects.toThrow('reviewed optimization scope')
    expect(mockAddTasks).not.toHaveBeenCalled()
    delete saved.request.seriesIdentityKey
    saved.result.episodes[0].sourceSha256 = 'a'.repeat(64)
    saved.result.approvalFingerprint = createHash('sha256').update(JSON.stringify(saved.result.episodes)).digest('hex')
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    await expect(transcodingService.queueShowTranscode(preflightId)).rejects.toThrow('Source file contents changed')
    expect(mockAddTasks).not.toHaveBeenCalled()
    saved.result.episodes[0].sourceSha256 = createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex')
    saved.result.approvalFingerprint = createHash('sha256').update(JSON.stringify(saved.result.episodes)).digest('hex')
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
      options: { optimizationMode: 'remux_only', encoder: 'copy' },
    })
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1' },
      result: {
        preflightId,
        batchId: 'batch_retry',
        queuedAt: '2026-01-01T00:00:00.000Z',
        queuedMediaItemIds: [101, 102],
        queuedAttempts: { 101: { taskId: 'task-101', status: 'completed' }, 102: { taskId: 'task-102', status: 'failed' } },
        episodes: [episode(101), episode(102)],
      },
    }))
    const saved = JSON.parse(await mockDb.getSetting())
    saved.result.userApproved = true
    saved.result.approvalFingerprint = createHash('sha256').update(JSON.stringify(saved.result.episodes)).digest('hex')
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))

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
