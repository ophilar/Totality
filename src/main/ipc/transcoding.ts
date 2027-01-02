import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { z } from 'zod'
import { shell, dialog } from 'electron'
import { getWindowFromEvent } from './utils/safeSend'
import { installOrUpdateManagedOptimStream, managedOptimStreamConfigurationSeed, optimStreamRuntimeStatus, saveConfirmedOptimStreamRuntime } from '@main/services/OptimStreamRuntimeService'
import { OPTIMSTREAM_SCORER_BACKENDS, validateOptimStreamRuntimeBinding } from '@main/services/transcoding/OptimStreamRuntimeBinding.mjs'
import { getMediaFileAnalyzer } from '@main/services/MediaFileAnalyzer'
import { getTranscodingService } from '@main/services/TranscodingService'
import { GetTranscodeParamsByMediaItemSchema, CancelTranscodeSchema, SetSelectedGpuSchema, PreflightShowTranscodeSchema, QueueShowTranscodeSchema, NonEmptyStringSchema, SourceIdSchema, LibraryIdSchema } from '@main/validation/schemas'
import { getLoggingService } from '@main/services/LoggingService'
import { createIpcHandler, createValidatedIpcHandler, createValidatedIpcHandlerWithEvent, createIpcHandlerWithEvent, isAuthenticatedWebRpcEvent } from '@main/ipc/utils/createHandler'
import type { ShowTranscodeRequest, TranscodeOptions } from '@main/services/TranscodingService'
import { getDatabase } from '@main/database/getDatabase'
import { MediaPathAuthorization } from '@main/services/MediaPathAuthorization'
import { getErrorMessage } from './utils'
import { getTaskQueueService } from '@main/services/TaskQueueService'
import { formatMediaDisplayName } from '@shared/mediaDisplayName'
import { SHOW_PREFLIGHT_SETTING_PREFIX } from '@main/services/MeasuredOptimizationPolicy'
import { BACKGROUND_PREFLIGHT_SETTING_PREFIX } from '@shared/settingKeys'
import { assertOptimizationReviewAvailable, backgroundPreflightIdentity } from '@shared/optimizationReviewEligibility'

const showQuarantineIdentityFields = [
  NonEmptyStringSchema,
  SourceIdSchema,
  NonEmptyStringSchema,
  LibraryIdSchema,
] as const
const ShowQuarantineIdentitySchema = z.tuple(showQuarantineIdentityFields)
const PurgeShowQuarantineSchema = z.tuple([
  ...showQuarantineIdentityFields,
  z.array(z.object({
    mediaItemId: z.number().int().positive(),
    path: NonEmptyStringSchema,
    size: z.number().int().nonnegative(),
    modifiedAt: NonEmptyStringSchema,
  })).min(1),
])
const FindShowPreflightSchema = z.tuple([
  NonEmptyStringSchema,
  SourceIdSchema,
  LibraryIdSchema,
  NonEmptyStringSchema,
  z.number().int().positive().optional(),
  z.number().int().nonnegative().optional(),
])

interface PersistedBackgroundPreflight {
  request: ShowTranscodeRequest
  preflightId: string
  batchId: string
  activity?: { state?: string; outcome?: { message?: string } }
}

function queuePreflight(requestId: string, preflightRequest: ShowTranscodeRequest, recoveredIdentity?: Pick<PersistedBackgroundPreflight, 'preflightId' | 'batchId'>): string {
  const { preflightId, batchId } = recoveredIdentity ?? backgroundPreflightIdentity(requestId)
  const stored = getDatabase().getRawSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
  if (stored !== null) {
    if (!recoveredIdentity) throw new Error('Optimization preflight identity already has a saved review; use a new request identity')
    assertOptimizationReviewAvailable(JSON.parse(stored))
  }
  const mediaItem = preflightRequest.mediaItemId === undefined
    ? null
    : getDatabase().media.getItemById(preflightRequest.mediaItemId)
  if (preflightRequest.mediaItemId !== undefined && !mediaItem) throw new Error('Optimization media item was not found')
  const seriesTitle = preflightRequest.seriesTitle ?? mediaItem?.series_title
  const target = mediaItem?.type === 'movie'
    ? `movie: ${formatMediaDisplayName(mediaItem)}${mediaItem.year ? ` (${mediaItem.year})` : ''}`
    : mediaItem
      ? `TV episode: ${formatMediaDisplayName(mediaItem, seriesTitle) || `media item ${preflightRequest.mediaItemId}`}`
      : preflightRequest.seasonNumber !== undefined
        ? `TV season: ${seriesTitle ? `${seriesTitle} · ` : ''}Season ${preflightRequest.seasonNumber}`
        : `TV show${seriesTitle ? `: ${seriesTitle}` : ''}`
  const taskId = getTaskQueueService().addTask({
    type: 'optimization-preflight',
    label: `Preflight ${target}`,
    sourceId: preflightRequest.sourceId,
    libraryId: preflightRequest.libraryId,
    mediaItemId: preflightRequest.mediaItemId,
    batchId,
    options: { requestId, request: preflightRequest, preflightId, batchId, mediaType: mediaItem?.type },
  })
  if (!taskId) throw new Error('Optimization preflight could not be added to the task queue')
  return taskId
}

export async function resumeBackgroundPreflights(): Promise<void> {
  const db = getDatabase()
  const pending = Object.entries(await db.getSettingsByPrefix(BACKGROUND_PREFLIGHT_SETTING_PREFIX))
  for (const [key, raw] of pending) {
    const requestId = key.slice(BACKGROUND_PREFLIGHT_SETTING_PREFIX.length)
    try {
      const saved = JSON.parse(raw) as Partial<PersistedBackgroundPreflight>
      let record: PersistedBackgroundPreflight
      if (saved.request && saved.preflightId && saved.batchId) {
        record = saved as PersistedBackgroundPreflight
      } else {
        const legacy = PreflightShowTranscodeSchema.safeParse([{ ...saved, requestId }])
        if (!legacy.success) throw new Error('Background preflight record is incomplete')
        const [{ requestId: parsedRequestId, ...request }] = legacy.data
        if (parsedRequestId !== requestId) throw new Error('Background preflight identity does not match its saved key')
        record = { request, ...backgroundPreflightIdentity(requestId) }
        await db.setSetting(key, JSON.stringify(record))
      }
      if (!record.request || !record.preflightId || !record.batchId) throw new Error('Background preflight record is incomplete')
      const interruptedForShutdown = record.activity?.state === 'partial' && record.activity.outcome?.message === 'Interrupted because the app is closing. Saved progress will resume on next launch.'
      if (record.activity?.outcome && !interruptedForShutdown) continue
      const restored = getTaskQueueService().getTasks().find(task => {
        if (task.type !== 'optimization-preflight') return false
        const payload = task.options as { requestId?: string; preflightId?: string } | undefined
        return payload?.requestId === requestId || payload?.preflightId === record.preflightId
      })
      if (restored) {
        const payload = restored.options as { requestId: string; preflightId: string; batchId: string; request: ShowTranscodeRequest }
        if (payload.requestId !== requestId || payload.preflightId !== record.preflightId || payload.batchId !== record.batchId || JSON.stringify(payload.request) !== JSON.stringify(record.request)) throw new Error('Restored preflight does not match the background record')
        continue
      }
      queuePreflight(requestId, record.request, record)
    } catch (error) {
      getLoggingService().error('[TVOptimization]', `Could not resume background preflight record: key=${key}`, getErrorMessage(error))
    }
  }
}

export function registerTranscodingHandlers(): void {
  createIpcHandlerWithEvent(IPC_CHANNELS.optimStreamRuntimeStatus, async event => {
    if(isAuthenticatedWebRpcEvent(event)) throw new Error('Desktop-only OptimStream configuration')
    return optimStreamRuntimeStatus()
  })
  createIpcHandlerWithEvent(IPC_CHANNELS.optimStreamManagedRuntimeInstall, async (event,...args:unknown[]) => {
    if(isAuthenticatedWebRpcEvent(event)||args.length) throw new Error('Desktop-only OptimStream installation')
    return installOrUpdateManagedOptimStream()
  })
  createIpcHandlerWithEvent(IPC_CHANNELS.configureOptimStreamRuntime, async (event, ...args:unknown[]) => {
    if(isAuthenticatedWebRpcEvent(event)||args.length) throw new Error('Desktop-only native OptimStream configuration')
    const win=getWindowFromEvent(event)
    if(!win) throw new Error('Native desktop window required')
    const choose=async(title:string,directory=false)=>{
      const result=await dialog.showOpenDialog(win,{title,properties:[directory?'openDirectory':'openFile']})
      return result.canceled?undefined:result.filePaths[0]
    }
    const managed=managedOptimStreamConfigurationSeed()
    const entry=managed?.entry??await choose('Select OptimStream executable or .mjs entry'); if(!entry)return {saved:false}
    const nodeExecutable=managed?.nodeExecutable??(/\.mjs$/i.test(entry)?await choose('Select Node executable'):null)
    if(nodeExecutable===undefined)return {saved:false}
    let ffmpegPath:string
    let ffprobePath:string
    if(managed){
      const analyzer=getMediaFileAnalyzer()
      if(!await analyzer.isAvailable())throw new Error('FFprobe must be installed and available before configuring managed OptimStream')
      ffprobePath=analyzer.getFFprobePath()??''
      ffmpegPath=analyzer.getFFmpegPath()
      if(!ffprobePath||!ffprobePath.includes('/')&&!ffprobePath.includes('\\')){const selected=await choose('Select the existing FFprobe executable');if(!selected)return {saved:false};ffprobePath=selected}
      if(!ffmpegPath.includes('/')&&!ffmpegPath.includes('\\')){const selected=await choose('Select the existing FFmpeg executable');if(!selected)return {saved:false};ffmpegPath=selected}
    } else {
      const selectedFFmpeg=await choose('Select FFmpeg executable');if(!selectedFFmpeg)return {saved:false}
      const selectedFFprobe=await choose('Select FFprobe executable');if(!selectedFFprobe)return {saved:false}
      ffmpegPath=selectedFFmpeg;ffprobePath=selectedFFprobe
    }
    const scorerExecutable=await choose('Select VMAFx scorer executable');if(!scorerExecutable)return {saved:false}
    const dataDirectory=await choose('Select existing OptimStream data directory',true);if(!dataDirectory)return {saved:false}
    const backends=[...OPTIMSTREAM_SCORER_BACKENDS]
    const answer=await dialog.showMessageBox(win,{type:'question',title:'VMAFx backend',message:'Select the qualified scoring backend',buttons:[...backends,'Cancel'],cancelId:backends.length})
    const scorerBackend=backends[answer.response];if(!scorerBackend)return {saved:false}
    const binding=await validateOptimStreamRuntimeBinding({entry,nodeExecutable,ffmpegPath,ffprobePath,scorerExecutable,scorerBackend,dataDirectory})
    const confirm=await dialog.showMessageBox(win,{type:'warning',title:'Confirm OptimStream runtime',message:'Authorize these local programs for Muximality optimization after restart?',detail:Object.entries(binding).map(([key,value])=>`${key}: ${value??'not required'}`).join('\n'),buttons:['Cancel','Authorize'],cancelId:0,defaultId:0})
    if(confirm.response!==1)return {saved:false}
    await saveConfirmedOptimStreamRuntime(binding)
    return {saved:true,restartRequired:true}
  })
  createIpcHandler(IPC_CHANNELS.transcodingCleanupArtifacts, async () => {
    await getTranscodingService().cleanupMeasuredSamples()
    return { cleaned: true }
  })

  createIpcHandler(IPC_CHANNELS.transcodingCheckAvailability, async () => {
    return await getTranscodingService().checkAvailability()
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingGetCapabilities, z.boolean().optional(), async (refresh) => {
    return await getTranscodingService().getCapabilities({ refresh })
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingSetSelectedGpu, SetSelectedGpuSchema, async (gpuId) => {
    return await getTranscodingService().setSelectedGpu(gpuId)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingGetParameters, GetTranscodeParamsByMediaItemSchema, async (mediaItemId, options) => {
    const { file_path: filePath } = await MediaPathAuthorization.resolveAuthorizedMediaItem(getDatabase(), mediaItemId)
    return await getTranscodingService().getTranscodeParameters(filePath, options as TranscodeOptions)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingCancel, CancelTranscodeSchema, async (mediaItemId) => {
    return getTranscodingService().cancelTranscode(mediaItemId)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingDiscoverShow, PreflightShowTranscodeSchema, async (request) => {
    const { requestId: _requestId, ...discoveryRequest } = request
    return getTranscodingService().discoverShowOptimization(discoveryRequest)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingPreflightShow, PreflightShowTranscodeSchema, async (request) => {
    const { requestId, ...preflightRequest } = request
    const taskId = queuePreflight(requestId, preflightRequest)
    const task = await getTaskQueueService().waitForTask(taskId)
    if (task.status !== 'completed') throw new Error(task.error ?? 'Optimization preflight was cancelled')
    if (typeof task.result?.preflightId !== 'string') throw new Error('Completed optimization preflight has no saved review identifier')
    const saved = await getTranscodingService().getShowPreflight(task.result.preflightId)
    if (!saved) throw new Error('Completed optimization review could not be found')
    return saved.result
  })
  createValidatedIpcHandlerWithEvent(IPC_CHANNELS.transcodingStartPreflightShow, PreflightShowTranscodeSchema, async (_event, request) => {
    const { requestId, ...preflightRequest } = request
    const taskId = queuePreflight(requestId, preflightRequest)
    return { requestId, taskId }
  })
  createValidatedIpcHandler(IPC_CHANNELS.transcodingPreflightRemux, z.number().int().positive(), async (mediaItemId) => getTranscodingService().preflightRemux(mediaItemId))
  createValidatedIpcHandler(IPC_CHANNELS.transcodingGetShowPreflight, NonEmptyStringSchema, async (preflightId) => getTranscodingService().getShowPreflight(preflightId))
  createValidatedIpcHandler(IPC_CHANNELS.transcodingFindShowPreflight, FindShowPreflightSchema, async (seriesIdentityKey, sourceId, libraryId, seriesTitle, mediaItemId, seasonNumber) => getTranscodingService().findLatestShowPreflight({ seriesIdentityKey, sourceId, libraryId, seriesTitle, mediaItemId, seasonNumber }))
  createValidatedIpcHandler(IPC_CHANNELS.transcodingSetShowSampleApproval, z.tuple([NonEmptyStringSchema, NonEmptyStringSchema, z.boolean()]), async (preflightId, groupId, approved) => getTranscodingService().setShowSampleApproval(preflightId, groupId, approved))

  createValidatedIpcHandler(IPC_CHANNELS.transcodingDiscardShow, QueueShowTranscodeSchema, async (preflightId) => getTranscodingService().discardShowPreflight(preflightId))
  createValidatedIpcHandler(IPC_CHANNELS.transcodingOpenShowSample, z.tuple([NonEmptyStringSchema, z.number().int().positive(), z.number().int().nonnegative()]), async (preflightId, mediaItemId, index) => {
    const plan = await getTranscodingService().getShowPreflight(preflightId)
    if (!plan) throw new Error('Sample plan no longer exists')
    const sample = plan.result.episodes.find(episode => episode.mediaItemId === mediaItemId)?.samplePaths?.[index]
    if (!sample) throw new Error('Sample is not part of the reviewed plan')
    const error = await shell.openPath(sample)
    if (error) throw new Error(error)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingOpenOptimStreamPreview,
    z.tuple([NonEmptyStringSchema,z.number().int().positive(),NonEmptyStringSchema,z.number().int().nonnegative()]),
    async (preflightId,mediaItemId,candidateKey,sampleIndex) =>
      getTranscodingService().openOptimStreamPreview(preflightId,mediaItemId,candidateKey,sampleIndex))

  createValidatedIpcHandler(IPC_CHANNELS.transcodingQueueShow, QueueShowTranscodeSchema, async (preflightId) => {
    return await getTranscodingService().queueShowTranscode(preflightId)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingSelectRecommendation, z.tuple([NonEmptyStringSchema, z.number().int().positive(), NonEmptyStringSchema]), async (preflightId, mediaItemId, candidateKey) => {
    return await getTranscodingService().selectOptimStreamRecommendation(preflightId, mediaItemId, candidateKey)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingApproveShow, QueueShowTranscodeSchema, async (preflightId) => {
    return await getTranscodingService().approveShowTranscode(preflightId)
  })

  createValidatedIpcHandler(IPC_CHANNELS.transcodingListShowQuarantine, ShowQuarantineIdentitySchema, async (seriesTitle, sourceId, seriesIdentityKey, libraryId) => getTranscodingService().listShowQuarantine(seriesTitle, sourceId, seriesIdentityKey, libraryId))
  createValidatedIpcHandler(IPC_CHANNELS.transcodingPurgeShowQuarantine, PurgeShowQuarantineSchema, async (seriesTitle, sourceId, seriesIdentityKey, libraryId, confirmed) => getTranscodingService().purgeShowQuarantine(seriesTitle, sourceId, seriesIdentityKey, libraryId, confirmed))

  getLoggingService().info('[transcoding]', 'Transcoding IPC handlers registered')
}
