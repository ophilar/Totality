import { describe, expect, it, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { getOptimizationQualityChoices, getTranscodingService } from '../../../../src/main/services/TranscodingService'
import { PreflightShowTranscodeSchema } from '../../../../src/main/validation/schemas'
import { registerTranscodingHandlers, resumeBackgroundPreflights } from '../../../../src/main/ipc/transcoding'
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../../../src/shared/ipcChannels'
import { MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION } from '../../../../src/main/services/MeasuredOptimizationPolicy'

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


  it.runIf(process.platform === 'win32' || process.platform === 'linux')('keeps reviewed constant QP distinct from the same number in a manual CQ plan', async () => {
    const service = getTranscodingService()
    const source = path.resolve('source.mkv')
    const analysis = {
      success: true, filePath: source, fileSizeBytes: 100_000, durationMs: 120_000, container: 'matroska',
      video: { codec: 'h264', width: 1920, height: 1080, bitDepth: 8, frameRate: 24, hdrFormat: 'SDR' },
      audioTracks: [], subtitleTracks: [],
    }
    const gpu = { id: 'gpu', vendor: 'NVIDIA',
      encoderDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 0 } : { kind: 'nvenc', index: 0 } }
    const spies = [
      vi.spyOn(service as any, 'getPlanningAnalysis').mockResolvedValue(analysis),
      vi.spyOn(service, 'getCapabilities').mockResolvedValue({ gpus: [gpu], deviceEncoders: { gpu: ['nvenc_h265'] }, selectedGpuId: 'gpu' } as any),
    ]
    try {
      const options = { optimizationMode: 'transcode', qualityProfile: 'balanced', encoderPolicy: 'hardware', targetCodec: 'hevc',
        useGpu: true, gpuId: 'gpu', encoder: 'nvenc_h265', preset: 'p6', crf: 18 } as const
      const ordinary = await service.getTranscodeParameters(source, options, analysis as any)
      expect(ordinary.ffmpegArgs.slice(ordinary.ffmpegArgs.indexOf('-rc'), ordinary.ffmpegArgs.indexOf('-rc') + 4)).toEqual(['-rc', 'vbr', '-cq', '18'])
      const mode = 'nvenc-hevc-constqp' as const
      const native = { ...options, measuredRateControlMode: mode }
      const evidence = { encoder: options.encoder, gpuId: 'gpu', preset: 'p6', quality: 18, measuredRateControlMode: mode,
        vmafMean: 96, vmafP5: 95, cambiMean: 1, outputBytes: 1000, sampledDurationSeconds: 1 }
      const planned = await service.getTranscodeParameters(source, native, analysis as any, evidence)
      expect(planned.ffmpegArgs.slice(planned.ffmpegArgs.indexOf('-rc'), planned.ffmpegArgs.indexOf('-rc') + 4)).toEqual(['-rc', 'constqp', '-qp', '18'])
      await expect(service.getTranscodeParameters(source, native, analysis as any)).rejects.toThrow('requires reviewed')
      await expect(service.getTranscodeParameters(source, options, analysis as any, evidence)).rejects.toThrow('do not match')
      const fractional = { ...options, preset: 'p4', crf: 18.5 }
      const fractionalPlan = await service.getTranscodeParameters(source, fractional, analysis as any, { ...evidence, measuredRateControlMode: undefined, preset: 'p4', quality: 18.5 })
      expect(fractionalPlan.ffmpegArgs[fractionalPlan.ffmpegArgs.indexOf('-cq') + 1]).toBe('18.5')
      await expect(service.getTranscodeParameters(source, fractional, analysis as any)).rejects.toThrow('Invalid video quality')
      const reviewedSettings = { measuredBitDepth: 10, measuredEncoderControl: 'spatial-aq-on' } as const
      const controlled = await service.getTranscodeParameters(source, { ...options, ...reviewedSettings }, analysis as any,
        { ...evidence, measuredRateControlMode: undefined, ...reviewedSettings })
      expect(controlled.ffmpegArgs[controlled.ffmpegArgs.indexOf('-spatial-aq') + 1]).toBe('1')
      const pixelFormatFlag = process.platform === 'win32' ? '-vf' : '-pix_fmt'
      expect(controlled.ffmpegArgs[controlled.ffmpegArgs.indexOf(pixelFormatFlag) + 1]).toContain('p010le')
      await expect(service.getTranscodeParameters(source, { ...options, ...reviewedSettings }, analysis as any,
        { ...evidence, measuredRateControlMode: undefined, ...reviewedSettings, measuredBitDepth: 8 })).rejects.toThrow('do not match')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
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
    const select = vi.spyOn(service, 'selectMeasuredParameters').mockRejectedValue(new Error('Local video measurement must not run from parameters IPC'))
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
      expect(copy.ffmpegArgs.at(-1)).toBe('<output>')
      expect(analysis).toHaveBeenCalledOnce()
      expect(select).not.toHaveBeenCalled()
    } finally {
      analysis.mockRestore()
      select.mockRestore()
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

  it('rejects a playback-compatible but non-queueable saved preflight at the queue boundary', async () => {
    const service = getTranscodingService()
    mockDb.getSetting.mockResolvedValue(JSON.stringify({
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'quality-review', batchId: 'batch-quality', compatible: true,
        measurementVersion: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION,
        episodes: [{ mediaItemId: 101, compatible: true, decisionStatus: 'quality_threshold_unmet', operations: [] }],
      },
    }))
    await expect(service.queueShowTranscode('quality-review')).rejects.toThrow('No episodes have sufficient evidence')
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

  it('retains old sample approvals without permitting ordinary embedded video queue or execution', async () => {
    const service = getTranscodingService()
    const groupId = JSON.stringify([101, ['sample-hash']])
    const preflight = {
      request: { sourceId: 'src1', libraryId: 'lib1', options: { optimizationMode: 'transcode' } },
      result: {
        preflightId: 'sample-review', batchId: 'batch-sample', measurementVersion: MEASUREMENT_VERSION,
        searchVersion: OPTIMIZATION_SEARCH_VERSION,
        episodes: [{ mediaItemId: 101, decisionStatus: 'sample_required', compatible: true, samplingRole: 'measured', sampleRepresentativeMediaItemId: 101, samplePaths: ['sample.mkv'], sampleHashes: ['sample-hash'], sourceSha256: 'source-hash', options: { optimizationMode: 'transcode', targetCodec: 'hevc', encoderPolicy: 'hardware', transcodingEngine: 'ffmpeg' }, operations: ['video_transcode'], params: { encoder: 'qsv_h265', crf: 14, preset: 'medium', measuredCandidate: { encoder: 'qsv_h265', quality: 14, preset: 'medium', outputBytes: 100, sampledDurationSeconds: 30, vmafMean: 96, vmafP5: 93, cambiMean: 1 } } }],
      },
    }
    mockDb.getSetting.mockResolvedValue(JSON.stringify(preflight))
    await service.setShowSampleApproval('sample-review', groupId, false)
    mockDb.compareAndSetOptimizationReview.mockClear()
    await expect(service.approveShowTranscode('sample-review')).rejects.toThrow('Review and approve every measured sample group')
    mockDb.getSetting.mockResolvedValue(JSON.stringify(preflight))
    await service.setShowSampleApproval('sample-review', groupId, true)
    mockDb.getSetting.mockResolvedValue(JSON.stringify(JSON.parse(mockDb.compareAndSetOptimizationReview.mock.calls.at(-1)![0].value)))
    const approved = await service.approveShowTranscode('sample-review')
    expect(approved).toMatchObject({ userApproved: true, approvedSampleGroupIds: [groupId] })
    const saved = JSON.parse(mockDb.compareAndSetOptimizationReview.mock.calls.at(-1)![0].value)
    mockDb.getSetting.mockResolvedValue(JSON.stringify(saved))
    const queuedOptions = (service as any).reviewedExecutionOptions(saved.result, saved.result.episodes[0])
    const availability = vi.spyOn(service, 'checkAvailability')
    try {
      await expect(service.queueShowTranscode('sample-review')).rejects.toThrow('Video optimization requires a selected OptimStream recommendation; run a new optimization review')
      await expect(service.transcode(101, queuedOptions)).rejects.toThrow('Video optimization requires a selected OptimStream recommendation; run a new optimization review')
      expect(mockAddTasks).not.toHaveBeenCalled()
      expect(availability).not.toHaveBeenCalled()
    } finally {
      availability.mockRestore()
    }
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
    expect(result.measurementModel).toBeUndefined()
    expect(mockDb.setSetting).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(`"calibrationFingerprint":"${fingerprint}"`))
  })

  it.each([
    { sourceCodec: 'h265', targetCodec: 'hevc', optimizationMode: 'transcode', engineConfigured: false, decisionStatus: 'measurement_failed', reason: 'OptimStream is required' },
    { sourceCodec: 'av01', targetCodec: 'av1', optimizationMode: 'transcode', engineConfigured: false, decisionStatus: 'measurement_failed', reason: 'OptimStream is required' },
    { sourceCodec: 'h264', targetCodec: 'hevc', optimizationMode: 'transcode', engineConfigured: false, decisionStatus: 'measurement_failed', reason: 'OptimStream is required' },
    { sourceCodec: 'h264', targetCodec: 'hevc', optimizationMode: 'transcode', engineConfigured: true, customArgs: '-preset fast', decisionStatus: 'measurement_failed', reason: 'OptimStream protocol 2 does not support' },
    { sourceCodec: 'h265', targetCodec: 'hevc', optimizationMode: 'smart', engineConfigured: false, decisionStatus: 'already_optimized', reason: undefined },
    { sourceCodec: 'av01', targetCodec: 'av1', optimizationMode: 'remux_only', engineConfigured: false, decisionStatus: 'already_optimized', reason: undefined },
  ] as const)('keeps ordinary video work on the required OptimStream route: $sourceCodec/$targetCodec $optimizationMode', async (scenario) => {
    const service = getTranscodingService() as any
    const sourcePath = path.resolve('src/main/services/TranscodingService.ts')
    const stat = await fs.stat(sourcePath)
    const { fileIdentity } = await import('@main/services/utils/FileIdentity')
    const { getQualityAnalyzer } = await import('@main/services/QualityAnalyzer')
    const episode = { id: 101, type: 'movie', title: 'Movie', source_id: 'src1', library_id: 'lib1', file_path: sourcePath }
    mockDb.getMediaItem.mockReturnValue(episode)
    mockDb.media.updateDeepAnalysisByPath = vi.fn()
    mockDb.media.upsertQualityScore = vi.fn()
    const analyzer = getQualityAnalyzer()
    const spies = [
      vi.spyOn(service, 'assertAuthorizedItem').mockResolvedValue(undefined),
      vi.spyOn(service, 'pruneMeasuredSamples').mockResolvedValue(undefined),
      vi.spyOn(analyzer, 'analyzeMediaItem').mockResolvedValue({} as any),
      vi.spyOn(service, 'loadOptimizationCalibration').mockResolvedValue([]),
      vi.spyOn(service, 'getCapabilities').mockResolvedValue({ gpus: [], deviceEncoders: {} }),
      vi.spyOn(service, 'getCurrentCapabilityFingerprint').mockResolvedValue('gpu'),
      vi.spyOn(service.capabilityService, 'getCapabilitySnapshotFingerprint').mockReturnValue('gpu'),
      vi.spyOn(service.measuredOptimizationService, 'getMeasurementFingerprint').mockResolvedValue('mock'),
      vi.spyOn(service, 'getCachedMeasurement').mockResolvedValue(undefined),
      vi.spyOn(analyzer, 'getOptimizationAdvice').mockResolvedValue({ action: 'video_transcode' } as any),
      vi.spyOn(analyzer, 'analyzeMediaItemFileEvidence').mockResolvedValue({ analysis: {
        success: true, filePath: sourcePath, fileSizeBytes: stat.size,
        fileAnalysisFingerprint: fileIdentity(stat), container: 'matroska', durationMs: 120000,
        video: { codec: scenario.sourceCodec, width: 1920, height: 1080, bitDepth: 8, frameRate: 24, hdrFormat: 'SDR', bitrateKbps: 4000 },
        audioTracks: [], subtitleTracks: [],
      } } as any),
    ]
    // Negative tripwire: this route test must never start embedded measurement,
    // launch a fixture executable, or manufacture a successful native receipt.
    const select = vi.spyOn(service, 'selectMeasuredParameters').mockRejectedValue(new Error('Embedded ordinary video search must not run'))
    const previousExecutable = process.env.OPTIMSTREAM_EXECUTABLE
    if (scenario.engineConfigured) process.env.OPTIMSTREAM_EXECUTABLE = sourcePath
    else delete process.env.OPTIMSTREAM_EXECUTABLE
    const { initializeOptimStreamRuntime } = await import('@main/services/OptimStreamRuntimeService')
    await initializeOptimStreamRuntime()
    try {
      const result = await service.preflightShowTranscode({
        sourceId: 'src1', libraryId: 'lib1', mediaItemId: 101,
        options: { targetProfileId: null, optimizationMode: scenario.optimizationMode, targetCodec: scenario.targetCodec,
          qualityProfile: 'balanced', encoderPolicy: 'software', ...('customArgs' in scenario ? { customArgs: scenario.customArgs } : {}) },
      })
      expect(result.episodes).toHaveLength(1)
      expect(result.episodes[0]).toMatchObject({ mediaItemId: 101, decisionStatus: scenario.decisionStatus, operations: [], compatible: scenario.decisionStatus === 'already_optimized' })
      if (scenario.reason) expect(result.episodes[0].reason).toContain(scenario.reason)
      else expect(result.episodes[0].reason).toBeUndefined()
      expect(select).not.toHaveBeenCalled()
      expect(mockAddTasks).not.toHaveBeenCalled()
    } finally {
      if (previousExecutable === undefined) delete process.env.OPTIMSTREAM_EXECUTABLE
      else process.env.OPTIMSTREAM_EXECUTABLE = previousExecutable
      await initializeOptimStreamRuntime()
      select.mockRestore()
      for (const spy of spies) spy.mockRestore()
    }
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
