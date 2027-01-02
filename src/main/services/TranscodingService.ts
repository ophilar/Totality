import { availableOptimStreamEntry, requireOptimStreamEntry, optimStreamProcessOptions } from './OptimStreamRuntimeService'
import { assertOptimizationArtifactsAvailable, beginOptimizationArtifactCleanup } from './transcoding/OptimizationArtifactGate'

import { OptimStreamTerminationError, runOptimStreamMediaProcess } from './transcoding/OptimStreamMediaProcess'
import { withOptimStreamCpuBudget } from './transcoding/FfmpegCpuBudget'
import { boundedOptimStreamDiscoveryRequest, resolveOptimStreamPreviewSelection, validOptimStreamPreviewReport, runOptimStreamDiscovery, runOptimStreamSelectedExecution, runOptimStreamSelectedPreview, OptimStreamProcessUnconfirmedError, type OptimStreamSelectedPreviewRequest, type OptimStreamSelectedExecutionReport } from './transcoding/OptimStreamVerificationProcess.mjs'
import * as fs from 'fs/promises'
import { existsSync } from 'fs'
import { app, shell } from 'electron'
import { APP_CONFIG } from '@main/config'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as path from 'node:path'
import { getDatabase } from '@main/database/getDatabase'
import { formatMediaDisplayName } from '@shared/mediaDisplayName'
import { getLoggingService } from '@main/services/LoggingService'
import { getMediaFileAnalyzer } from '@main/services/MediaFileAnalyzer'
import { PathUtils } from '@main/services/utils/PathUtils'
import { TranscodeCommandFactory } from './transcoding/TranscodeCommandFactory'
import { assertGrainPolicySource, grainPolicy } from './transcoding/GrainPolicy'
import type { TranscodeOptions } from './transcoding/types'
import { verifyCompletedOutputMetadata, verifyCompletedOutputStreams, type MeasurementProcessRunner } from './transcoding/VerifyPlannedStreams'
import type { FileAnalysisResult } from './MediaFileAnalyzer'
import type { StreamSelectionPolicy } from './transcoding/StreamSelectionPlan'
import { buildStreamSelectionPlan, getPlannedAudioStreams, type PlannedAudioStream } from './transcoding/StreamSelectionPlan'
import { MediaPathAuthorization } from './MediaPathAuthorization'
import { TaskType, MediaItem } from '@main/types/database'
import { getStatsCacheService } from './StatsCacheService'
import { getQualityAnalyzer } from './QualityAnalyzer'
import { OptimizationCandidateService, type OptimizationCandidateReason } from './OptimizationCandidateService'
import { assertLiveOptimizationEncoderPolicy } from '../../shared/optimizationEncoderPolicies'
import { matchesOptimizationScope, resolveOptimizationScope, validateOptimizationScope } from './transcoding/OptimizationMediaScope'
import type { MediaSourceTier } from './transcoding/TrashSourceClassifier'
import { SHOW_PREFLIGHT_SETTING_PREFIX, SETTING_KEYS } from '@shared/settingKeys'
import { FfmpegFullFileEncoder, TranscodeError, type FullFileEncoder } from './transcoding/FullFileEncoder'
export { TranscodeError } from './transcoding/FullFileEncoder'
import { getErrorMessage } from '@main/services/utils/errorUtils'
import { evaluatePlaybackTarget, getPlaybackTargetContainers, recommendPlaybackTargetContainer, type PlaybackTargetEvaluation, type PlaybackTargetProfile } from '@main/types/playbackTarget'
import { getTaskQueueService } from './TaskQueueService'
import { getSourceManager } from './SourceManager'
import { buildOptimizationSavingsBreakdown, calculateBitrateSavingsBytes, sumMeasuredStreamBytes, type OptimizationSavingsCoverage, type OptimizationSavingsOperation } from './OptimizationSavingsService'
import { normalizeAudioCodec, normalizeVideoCodec } from './MediaNormalizer'
import { DEFAULT_OPTIMIZATION_VIDEO_CODEC, type OptimizationVideoCodec } from './transcoding/OptimizationCodecPolicy'
import { optimStreamDataDirectory } from './transcoding/OptimStreamDataDirectory.mjs'
import { createOptimStreamScratch, cleanOptimStreamScratch } from './transcoding/OptimStreamScratch.mjs'
import { resolveFilesystemIdentity } from './utils/FilesystemIdentity.mjs'
import { sha256File } from './utils/FileHash.mjs'
import { ValidatedFileAnalysisCache } from './transcoding/ValidatedFileAnalysisCache'
import { OperationFileHasher } from './transcoding/OperationFileHasher'
import { fileIdentity, matchesFileIdentity } from './utils/FileIdentity'
import { validatePersistedFileAnalysis } from './utils/PersistedFileAnalysis'
import { aggregateShowOptimizationMetrics } from './ShowOptimizationMetricsService'
import { resolveActivationJob, parsePublicationJournal, PUBLICATION_JOURNAL_PREFIX, publicationJournalKey, type ActivationJournal, type SiblingCopyJournal } from './transcoding/ActivationJournal'
import { MediaPublicationService } from './transcoding/MediaPublicationService'
import { assertSelectedExecutionOutputFingerprint } from './transcoding/PublicationEvidence'
import { reserveTranscodeOutput } from './transcoding/reserveTranscodeOutput'
import { createOptimizationDeviceScheduler } from './OptimizationEngine'
import type { TranscodingCapabilities } from './TranscodingCapabilities'
import { assertOptimizationReviewAvailable, isOptimizationReviewDiscardPending, applyOptimStreamReviewSelection, isOptimizationReviewQueueable, sameOptimStreamReviewSelection } from '@shared/optimizationReviewEligibility'
import { createAppEncoderCapabilityService, getEncoderCapabilityService } from './transcoding/AppEncoderCapabilityService'

export type { TranscodeOptions } from './transcoding/types'

function resolveOutputExtension(filePath: string, options: TranscodeOptions): string {
  const container = options.targetConversion?.container ?? options.targetContainer
  return container === 'mp4' ? '.mp4' : container === 'mkv' ? '.mkv' : path.extname(filePath)
}

export interface QueuedTranscodePayload {
  /** Source-bound engine receipt; never reconstruct from local candidate parameters. */
  optimStreamSelection?: import('./transcoding/OptimStreamVerificationProcess.mjs').OptimStreamSelectionReceipt
  batchId?: string
  preflightId?: string
  sourceSize: number
  sourceMtimeMs: number
  sourceSha256?: string
  params?: TranscodingParams
  sourceAnalysis?: FileAnalysisResult
  targetProfile?: PlaybackTargetProfile
  capabilityFingerprint?: string
}

export interface TranscodeProgress {
  percent: number
  phase?: string
  fps?: number
  eta?: string
  speed?: string
  status: 'initializing' | 'encoding' | 'muxing' | 'verifying' | 'complete' | 'failed' | 'cancelled'
  error?: string
}

export interface TranscodingParams {
  summary: string
  ffmpegArgs?: string[]
  expectedSizeReduction?: string
  warnings?: string[]
  encoder?: string
  crf?: number
  preset?: string
  sourceHdrFormat?: string
  expectedAudioCount?: number
  expectedSubtitleCount?: number
  audioTracks?: FileAnalysisResult['audioTracks']
  subtitleTracks?: FileAnalysisResult['subtitleTracks']
}


export interface ShowTranscodeRequest {
  mediaItemId?: number
  seasonNumber?: number
  representativeMediaItemId?: number
  representativeMediaItemIds?: Record<string, number>
  selectedMediaItemIds?: number[]
  seriesTitle?: string
  seriesIdentityKey?: string
  sourceId: string
  libraryId?: string
  options: TranscodeOptions
}

export interface OptimizationDiscoveryGroup {
  id: string
  seasonNumber?: number
  mediaItemIds: number[]
  mediaItemLabels: Record<number, string>
  representativeMediaItemId: number
  representativeLabel: string
  technicalProfile: string
  targetCodec?: OptimizationVideoCodec
  candidateReasons: string[]
  candidateReasonsByMediaItemId: Record<number, string[]>
  estimatedSavingsByMediaItemId: Record<number, number | null>
  estimatedSavingsBytes: number | null
}

export interface OtherOperationCandidate {
  mediaItemId: number
  label: string
  candidateReasons: string[]
  estimatedSavingsBytes: number | null
}

export interface OptimizationCandidateScanSummary {
  candidateCount: number
  estimatedSavingsBytes: number | null
  candidatesWithoutEstimate: number
  reasonCounts: Partial<Record<OptimizationCandidateReason, number>>
}

export interface ShowOptimizationDiscovery {
  candidateCount: number
  groups: OptimizationDiscoveryGroup[]
  otherOperationMediaItemIds: number[]
  otherOperationCandidates: OtherOperationCandidate[]
}

function isCompatibleWithPlaybackPolicy(
  policy: NonNullable<TranscodeOptions['playbackPolicy']>,
  evaluation?: PlaybackTargetEvaluation,
): boolean {
  if (policy === 'allow-transcoding') return true
  if (!evaluation) return false
  if (policy === 'direct-play') return evaluation.overall === 'compatible'
  return [evaluation.findings.video, evaluation.findings.hdr, evaluation.findings.network, evaluation.findings.subtitle]
    .every(finding => finding.status !== 'incompatible')
}

export interface QuarantinedShowFile {
  mediaItemId: number
  label: string
  path: string
  size: number
  modifiedAt: string
  owned: boolean
}

export type QuarantinePurgeSelection = Pick<QuarantinedShowFile, 'mediaItemId' | 'path' | 'size' | 'modifiedAt'>

function buildAudioConversions(analysis: FileAnalysisResult, options: TranscodeOptions): Array<NonNullable<TranscodeOptions['audioConversions']>[number] & { codec: NonNullable<TranscodeOptions['targetAudioCodec']> }> {
  if (!options.targetAudioCodec) return []
  const codec = options.targetAudioCodec
  if (codec !== 'aac' && codec !== 'ac3' && codec !== 'eac3') throw new Error('Unsupported target audio codec')
  const selected = new Set(buildStreamSelectionPlan(analysis, options).audioStreamIndexes)
  return analysis.audioTracks.flatMap(track => {
    const protectedTrack = track.hasObjectAudio || track.isCommentary || track.isAudioDescription || track.isAccessibility
    if (!selected.has(track.index) || protectedTrack || normalizeAudioCodec(track.codec, track.profile) === normalizeAudioCodec(codec)) return []
    const bitrateKbps = track.channels >= 6 ? APP_CONFIG.transcoding.audioSurroundTargetBitrateKbps : APP_CONFIG.transcoding.audioStereoTargetBitrateKbps
    return [{ sourceIndex: track.index, codec, bitrateKbps, channels: track.channels }]
  })
}

function estimateAudioConversionSavings(analysis: FileAnalysisResult, conversions: NonNullable<TranscodeOptions['audioConversions']>): number | null {
  if (analysis.durationMs == null || analysis.durationMs <= 0) return null
  let total = 0
  for (const conversion of conversions) {
    const source = analysis.audioTracks.find(track => track.index === conversion.sourceIndex)
    if (source?.bitrateKbps == null || !Number.isFinite(source.bitrateKbps) || source.bitrateKbps <= 0) return null
    total += calculateBitrateSavingsBytes(source.bitrateKbps, conversion.bitrateKbps, analysis.durationMs / 1000)
  }
  return total
}

export type PlannedOptimizationOperation = 'video_transcode' | 'audio_transcode' | 'stream_pruning' | 'subtitle_pruning' | 'container_change'

export interface ShowTranscodePreflight {
  preflightId: string
  batchId: string
  createdAt?: string
  seriesTitle: string
  episodeCount: number
  compatible: boolean
  capabilityFingerprint?: string
  userApproved?: boolean
  approvedAt?: string
  approvalFingerprint?: string
  episodes: Array<{
    mediaItemId: number
    label: string
    compatible: boolean
    reason?: string
    hdrFormat: string
    sourceSize: number
    sourceMtimeMs: number
    operations: PlannedOptimizationOperation[]
    decisionStatus?: 'actionable' | 'already_optimized' | 'insufficient_evidence' | 'incompatible'
    evidenceStatus?: 'measured' | 'estimated' | 'insufficient'
    savingsCoverage?: OptimizationSavingsCoverage
    confidence?: 'high' | 'medium' | 'low' | 'none'
    estimatedSavingsBytes?: number | null
    savingsBasis?: string
    sourceTier?: MediaSourceTier
    adviceReason?: string
    targetCompatibility?: PlaybackTargetEvaluation
    sourceSha256?: string
    optimStreamSelection?: QueuedTranscodePayload['optimStreamSelection']
    optimStreamDiscovery?: import('./transcoding/OptimStreamVerificationProcess.mjs').OptimStreamDiscoveryReport
    options?: TranscodeOptions
    params?: TranscodingParams
    sourceAnalysis?: FileAnalysisResult
    audioPlan?: PlannedAudioStream[]
    sourceCambiMean?: number
    sourceSelfVmaf?: number
    targetProfile?: PlaybackTargetProfile
    changes?: string[]
  }>
  estimatedSavingsBytes?: number | null
  savingsCoverage?: OptimizationSavingsCoverage
  savingsBasis?: 'planned_operations'
  queuedAt?: string
  queuedMediaItemIds?: number[]
  queuedTaskIds?: string[]
  queuedAttempts?: Record<number, { taskId: string; status: string }>
}

export interface ShowTranscodeEpisodeCheckpoint {
  version: 1
  optionsFingerprint: string
  capabilityFingerprint?: string
  plan: ShowTranscodePreflight['episodes'][number]
}

/**
 * TranscodingService
 *
 * Coordinates FFmpeg transcoding from explicit parameters.
 */
export class TranscodingService {
  private activeJobs = new Map<number, { controller: AbortController; committing: boolean }>()
  private readonly publication = new MediaPublicationService(sha256File, (inputPath, targetPath) => {
    this.analysisCache.delete(inputPath)
    this.analysisCache.delete(targetPath)
    getStatsCacheService().invalidate()
  })
  private initializedPromise: Promise<void> | null = null
  private analysisCache = new ValidatedFileAnalysisCache<Awaited<ReturnType<ReturnType<typeof getMediaFileAnalyzer>['analyzeFile']>>>()
  private readonly optimizationDeviceScheduler = createOptimizationDeviceScheduler()
  private optimizationCandidateService = new OptimizationCandidateService()
  private activePreflights = 0

  constructor(private readonly capabilityService = createAppEncoderCapabilityService(),
    private readonly fullFileEncoder: FullFileEncoder = new FfmpegFullFileEncoder()) {
    // Initialization is deferred until first use to allow DB to be ready
  }


  invalidate(): void {
    this.initializedPromise = null
    this.capabilityService.invalidate()
    this.analysisCache.clear()
    getLoggingService().debug('[TranscodingService]', 'TranscodingService invalidated caches')
  }

  cancel(mediaItemId?: number): boolean {
    return this.cancelTranscode(mediaItemId)
  }

  cancelTranscode(mediaItemId?: number): boolean {
    let cancelled = false
    for (const [id, job] of this.activeJobs) {
      if ((mediaItemId !== undefined && mediaItemId !== id) || job.committing || job.controller.signal.aborted) continue
      job.controller.abort()
      cancelled = true
      getLoggingService().info('[TranscodingService]', `Cancelled transcode job for media item ${id}`)
    }
    return cancelled
  }

  abortAll(): void {
    this.cancelTranscode()
  }

  async discoverShowOptimization(request: ShowTranscodeRequest): Promise<ShowOptimizationDiscovery> {
    const discoveryStartedAt = performance.now()
    const items: MediaItem[] = resolveOptimizationScope(getDatabase(), request)
    const capabilities = await this.getCapabilities()
    await getQualityAnalyzer().loadThresholdsFromDatabase()
    const av1CodecCapabilities = capabilities.encodingMatrix.codecs.find(codec => codec.codec === 'av1')
    const av1HardwareEncodingAvailable = capabilities.encodingMatrix.devices.some((device, index) =>
      device.kind === 'hardware' && av1CodecCapabilities?.capabilities[index] === true)
    const streamSelection = request.options.streamSelection as {
      audio?: 'all' | 'original-and-protected' | string
      originalLanguage?: string
      subtitleLanguageWhitelist?: string[]
    } | undefined
    const evidence = (await Promise.all(items.map(async item => {
      if (item.id === undefined) return []
      const candidate = await this.optimizationCandidateService.discover(item, {
        av1HardwareEncodingAvailable,
        targetCodec: request.options.targetCodec,
        audioPruningEnabled: streamSelection?.audio === 'original-and-protected',
        originalAudioLanguage: streamSelection?.originalLanguage,
        subtitleLanguageWhitelist: streamSelection?.subtitleLanguageWhitelist ?? [],
      })
      return candidate.reasons.length ? [{ item: item as MediaItem & { id: number }, ...candidate }] : []
    }))).flat()
    const candidateById = new Map(evidence.map(candidate => [candidate.item.id, candidate]))
    const videoCandidates = evidence.filter(candidate => candidate.reasons.includes('h264_video_transcode') || candidate.reasons.includes('hevc_to_av1'))
    const otherOperationCandidates: OtherOperationCandidate[] = evidence
      .filter(candidate => !videoCandidates.some(video => video.item.id === candidate.item.id) && candidate.reasons.some(reason => reason === 'audio_stream_pruning' || reason === 'subtitle_stream_pruning' || reason === 'dolby_vision_profile_5_mp4_remux'))
      .map(candidate => ({
        mediaItemId: candidate.item.id,
        label: candidate.item.title,
        candidateReasons: candidate.reasons.filter(reason => reason !== 'h264_video_transcode' && reason !== 'hevc_to_av1'),
        estimatedSavingsBytes: candidate.estimatedSavingsBytes,
      }))
    const otherOperationMediaItemIds = otherOperationCandidates.map(candidate => candidate.mediaItemId)
    const groups = new Map<string, Array<MediaItem & { id: number }>>()
    for (const candidate of videoCandidates) {
      const item = candidate.item
      const hasBitrate = Number.isFinite(item.video_bitrate_kbps) && item.video_bitrate_kbps! > 0
      const targetCodec = candidate.targetCodec ?? request.options.targetCodec ?? 'hevc'
      const technicalProfile = item.type === 'movie' || !hasBitrate ? undefined : undefined
      const id = `${targetCodec}:${technicalProfile ?? `media-item:${item.id}`}`
      groups.set(id, [...(groups.get(id) ?? []), item])
    }
    const discoveryGroups = [...groups].map(([id, members]) => {
      const ordered = [...members].sort((left, right) => (left.video_bitrate_kbps ?? Number.POSITIVE_INFINITY) - (right.video_bitrate_kbps ?? Number.POSITIVE_INFINITY) || left.id - right.id)
      const bitrates = ordered.map(item => item.video_bitrate_kbps).filter((bitrate): bitrate is number => Number.isFinite(bitrate) && bitrate > 0).sort((left, right) => left - right)
      const medianBitrate = bitrates.length ? bitrates[Math.floor((bitrates.length - 1) / 2)] : undefined
      const representative = medianBitrate === undefined
        ? ordered[0]
        : [...ordered].sort((left, right) => Math.abs((left.video_bitrate_kbps ?? Number.POSITIVE_INFINITY) - medianBitrate) - Math.abs((right.video_bitrate_kbps ?? Number.POSITIVE_INFINITY) - medianBitrate) || left.id - right.id)[0]
      const first = members[0]
      const findings = members.map(member => candidateById.get(member.id)!)
      const reasonCodes = findings[0].reasons.filter(reason => findings.every(finding => finding.reasons.includes(reason)))
      const targetCodec = findings[0].targetCodec
      const technicalProfileKey = undefined
      const savings = findings.map(finding => finding.estimatedSavingsBytes)
      const estimatedSavingsBytes = savings.every(value => value !== null)
        ? savings.reduce<number>((sum, value) => sum + value!, 0)
        : null
      return {
        id,
        seasonNumber: first.type === 'movie' ? undefined : first.season_number ?? undefined,
        mediaItemIds: members.map(item => item.id),
        mediaItemLabels: Object.fromEntries(members.map(item => [item.id, item.title])),
        representativeMediaItemId: representative.id,
        representativeLabel: representative.title,
        targetCodec,
        candidateReasons: reasonCodes,
        candidateReasonsByMediaItemId: Object.fromEntries(findings.map(finding => [finding.item.id, finding.reasons])),
        estimatedSavingsByMediaItemId: Object.fromEntries(findings.map(finding => [finding.item.id, finding.estimatedSavingsBytes])),
        estimatedSavingsBytes,
        technicalProfile: first.type === 'movie' ? 'Film — individual analysis' : !(Number.isFinite(first.video_bitrate_kbps) && first.video_bitrate_kbps! > 0)
          ? 'Saved bitrate unavailable — individual analysis'
          : technicalProfileKey === undefined ? 'Technical profile incomplete — individual analysis'
            : first.width && first.height
          ? `${first.width}×${first.height} · ${first.video_codec ?? 'H.264'} · ${first.color_bit_depth ?? 'unknown'}-bit`
          : 'Technical profile incomplete — individual analysis',
      }
    })
    getLoggingService().info('[TVOptimization]', 'Metadata-only optimization discovery completed', {
      sourceId: request.sourceId,
      libraryId: request.libraryId,
      seriesIdentityKey: request.seriesIdentityKey,
      seasonNumber: request.seasonNumber,
      scopedItemCount: items.length,
      candidateCount: evidence.length,
      groupCount: discoveryGroups.length,
      durationMs: Math.round(performance.now() - discoveryStartedAt),
      groups: discoveryGroups.map(group => ({ id: group.id, memberIds: group.mediaItemIds, representativeMediaItemId: group.representativeMediaItemId })),
      otherOperationMediaItemIds,
    })
    return { candidateCount: evidence.length, groups: discoveryGroups, otherOperationMediaItemIds, otherOperationCandidates }
  }

  async discoverLibraryOptimizationCandidates(sourceId: string, libraryId: string): Promise<OptimizationCandidateScanSummary> {
    if (!sourceId.trim() || !libraryId.trim()) throw new Error('Source and library are required for optimization candidate discovery')
    const database = getDatabase()
    return this.summarizeOptimizationCandidates(database.media.getItems({ sourceId, libraryId }))
  }

  async discoverSourceOptimizationCandidates(sourceId: string): Promise<OptimizationCandidateScanSummary> {
    if (!sourceId.trim()) throw new Error('Source is required for optimization candidate discovery')
    return this.summarizeOptimizationCandidates(getDatabase().media.getItems({ sourceId }))
  }

  private async summarizeOptimizationCandidates(items: MediaItem[]): Promise<OptimizationCandidateScanSummary> {
    const capabilities = await this.getCapabilities()
    await getQualityAnalyzer().loadThresholdsFromDatabase()
    const av1CodecCapabilities = capabilities.encodingMatrix.codecs.find(codec => codec.codec === 'av1')
    const av1HardwareEncodingAvailable = capabilities.encodingMatrix.devices.some((device, index) =>
      device.kind === 'hardware' && av1CodecCapabilities?.capabilities[index] === true)
    const qualityAnalyzer = getQualityAnalyzer()
    const subtitleLanguageWhitelist = await qualityAnalyzer.getSubtitleLanguageWhitelist()
    const reasonCounts: OptimizationCandidateScanSummary['reasonCounts'] = {}
    const candidates = (await Promise.all(items.map(async item => {
      const candidate = await this.optimizationCandidateService.discover(item, {
        av1HardwareEncodingAvailable,
        targetCodec: DEFAULT_OPTIMIZATION_VIDEO_CODEC,
        audioPruningEnabled: true,
        originalAudioLanguage: item.original_language ?? undefined,
        subtitleLanguageWhitelist,
      })
      if (candidate.reasons.length === 0) return []
      for (const reason of candidate.reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1
      return [candidate]
    }))).flat()
    const measuredSavings = candidates.map(candidate => candidate.estimatedSavingsBytes).filter((value): value is number => value !== null)
    return {
      candidateCount: candidates.length,
      estimatedSavingsBytes: measuredSavings.length === candidates.length
        ? measuredSavings.reduce((total, value) => total + value, 0)
        : null,
      candidatesWithoutEstimate: candidates.length - measuredSavings.length,
      reasonCounts,
    }
  }

  async preflightShowTranscode(request: ShowTranscodeRequest, operation?: {
    signal: AbortSignal
    beginCommit: () => void
    waitUntilRunning: () => Promise<void>
    update: (update: { phase?: string; progress?: { percentage?: number; current?: number; total?: number; currentItem?: string; optimStreamSealedEvidence?: import('./transcoding/OptimStreamVerificationProcess.mjs').OptimStreamSealedEvidence } }) => void
    preflightId?: string
    batchId?: string
    loadEpisodeCheckpoint?: (mediaItemId: number) => Promise<ShowTranscodeEpisodeCheckpoint | undefined>
    saveEpisodeCheckpoint?: (mediaItemId: number, checkpoint: ShowTranscodeEpisodeCheckpoint) => Promise<void>
  }): Promise<ShowTranscodePreflight> {
    assertOptimizationArtifactsAvailable()
    assertLiveOptimizationEncoderPolicy(request.options.encoderPolicy)
    assertOptimizationArtifactsAvailable()
    this.activePreflights++
    try {
    operation?.signal.throwIfAborted()
    // A crash after review publication but before queue completion must not
    // rerun discovery or replace an already published and potentially approved plan.
    if (operation?.preflightId) {
      const saved = await this.getShowPreflight(operation.preflightId)
      operation.signal.throwIfAborted()
      if (saved) {
        if (saved.result.batchId !== operation.batchId || JSON.stringify(saved.request) !== JSON.stringify(request)) {
          throw new Error('Saved optimization review does not match the recovering request')
        }
        operation.beginCommit()
        return saved.result
      }
    }
    validateOptimizationScope(request)
    const profileId = request.options.targetProfileId === undefined
      ? await getDatabase().getSetting(SETTING_KEYS.optimization_default_target_profile_id)
      : request.options.targetProfileId
    const targetProfile = profileId == null ? undefined : (await getDatabase().playbackTargetProfiles.get(profileId) ?? undefined)
    if (profileId != null && !targetProfile) throw new Error(`Playback target profile ${profileId} was not found`)
    if (!targetProfile && request.options.targetHdrFormat && request.options.optimizationMode !== 'remux_only') throw new Error('HDR format conversion requires a selected playback target.')
    const scopedItems: MediaItem[] = resolveOptimizationScope(getDatabase(), request)
    const selectedMediaItemIds = request.selectedMediaItemIds === undefined ? undefined : new Set(request.selectedMediaItemIds)
    const episodes = selectedMediaItemIds ? scopedItems.filter(item => item.id !== undefined && selectedMediaItemIds.has(item.id)) : scopedItems
    if (selectedMediaItemIds && episodes.length !== selectedMediaItemIds.size) throw new Error('One or more selected optimization candidates no longer belong to this scope. Discover candidates again.')
    if (episodes.length === 0) throw new Error(request.seasonNumber === undefined ? 'No local episodes were found for the selected show' : `No local episodes were found for season ${request.seasonNumber}`)
    const scope = request.mediaItemId === undefined ? request.seasonNumber === undefined ? 'series' : 'season' : episodes[0].type === 'movie' ? 'movie' : 'episode'
    getLoggingService().info('[TVOptimization]', `Preflight started: scope=${scope}, series=${request.seriesIdentityKey ?? 'n/a'}, season=${request.seasonNumber ?? 'all'}, mediaItem=${request.mediaItemId ?? 'all'}, source=${request.sourceId}, library=${request.libraryId ?? 'n/a'}, mode=${request.options.optimizationMode ?? 'unspecified'}, codec=${request.options.targetCodec ?? 'unspecified'}, qualityProfile=${request.options.qualityProfile ?? 'unspecified'}, encoderPolicy=${request.options.encoderPolicy ?? 'unspecified'}, container=${request.options.targetContainer ?? 'automatic'}, containerSelection=${request.options.targetContainerSelection ?? 'unspecified'}, gpu=${request.options.gpuId ?? 'selected'}`)
    const batchId = operation?.batchId ?? `batch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    const preflightId = operation?.preflightId ?? `${batchId}_preflight`
    const needsHardwareSnapshot = request.options.optimizationMode !== 'remux_only'
    const queuedMediaIds = new Set((await getTaskQueueService().getTasks()).filter(task => task.type === TaskType.Transcode && ['queued', 'running'].includes(task.status)).map(task => task.mediaItemId).filter((id): id is number => id !== undefined))
    const sourceHasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.maxConcurrentFileHashReads)
    // The hash is reused only inside this preflight, keyed by complete file identity.
    // Recheck identity on every reuse; queue/execute still require fresh verification.
    const hashSource = (filePath: string, expected: Stats) => sourceHasher.hashStable(filePath, fileIdentity(expected))

    let completedEpisodes = 0
    let completedInspections = 0
    const activeEpisodeSteps = new Map<number, string>()
    const getActiveEpisodeSummary = () => {
      const active = [...activeEpisodeSteps.values()]
      const currentItem = active.slice(0, 3).join(' · ')
      const additionalCount = active.length - 3
      return additionalCount > 0 ? `${currentItem} · +${additionalCount} more` : currentItem
    }
    const publishInspectionProgress = () => operation?.update({
      phase: `Inspecting ${completedInspections} of ${episodes.length} episodes`,
      progress: { current: completedInspections, total: episodes.length, currentItem: getActiveEpisodeSummary() },
    })
    const publishPreflightProgress = (episode: typeof episodes[number], phase: string, optimStreamSealedEvidence?: import('./transcoding/OptimStreamVerificationProcess.mjs').OptimStreamSealedEvidence) => {
      activeEpisodeSteps.set(episode.id ?? 0, `${formatMediaDisplayName(episode, request.seriesTitle)}: ${phase}`)
      operation?.update({
        phase: `Episode ${Math.min(completedEpisodes + 1, episodes.length)} of ${episodes.length}`,
        progress: {
        current: completedEpisodes,
        total: episodes.length,
          currentItem: getActiveEpisodeSummary(),
          ...(optimStreamSealedEvidence ? { optimStreamSealedEvidence } : {}),
        },
      })
    }

    type PreparedEpisode =
      | { episode: typeof episodes[number]; status: 'ready'; stat: Stats; analysis: FileAnalysisResult & { video: NonNullable<FileAnalysisResult['video']> } }
      | { episode: typeof episodes[number]; status: 'failed'; error: unknown }
    const inspectEpisode = async (episode: typeof episodes[number]): Promise<PreparedEpisode> => {
      activeEpisodeSteps.set(episode.id ?? 0, `${formatMediaDisplayName(episode, request.seriesTitle)}: Inspecting source and playback compatibility`)
      publishInspectionProgress()
      try {
        await operation?.waitUntilRunning()
        operation?.signal.throwIfAborted()
        if (!episode.id || !episode.file_path || !episode.source_id) throw new Error(`Episode "${formatMediaDisplayName(episode, request.seriesTitle)}" has no local source identity`)
        if (queuedMediaIds.has(episode.id)) throw new Error(`Episode "${formatMediaDisplayName(episode, request.seriesTitle)}" already has a queued or running transcode`)
        await this.assertAuthorizedItem(episode.id)
        const stat = await fs.stat(episode.file_path)
        const { analysis } = await getQualityAnalyzer().analyzeMediaItemFileEvidence(episode, operation?.signal)
        const video = analysis.video
        operation?.signal.throwIfAborted()
        if (await validatePersistedFileAnalysis(analysis, episode.file_path, stat) !== null || analysis.fileSizeBytes !== stat.size || !video ||
            !matchesFileIdentity(stat, await fs.stat(episode.file_path))) {
          throw new Error(`File analysis is incomplete or stale for "${formatMediaDisplayName(episode, request.seriesTitle)}"`)
        }
        this.analysisCache.set(episode.file_path, stat, analysis)
        return { episode, status: 'ready', stat, analysis: { ...analysis, video } }
      } catch (error) {
        if (operation?.signal?.aborted) throw error
        return { episode, status: 'failed', error }
      } finally {
        activeEpisodeSteps.delete(episode.id ?? 0)
        completedInspections++
        publishInspectionProgress()
      }
    }

    // Each physical optimization pipeline has its own decoder, filter and codec pools.
    // Run only one cohort at once instead of multiplying the workstation's CPU budget.
    const CONCURRENCY = 1
    const preparedEpisodes: PreparedEpisode[] = []
    for (let offset = 0; offset < episodes.length; offset += CONCURRENCY) {
      const chunk = episodes.slice(offset, offset + CONCURRENCY)
      const results = await Promise.allSettled(chunk.map(inspectEpisode))
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (rejected) throw rejected.reason
      for (const result of results) preparedEpisodes.push((result as PromiseFulfilledResult<PreparedEpisode>).value)
      operation?.signal?.throwIfAborted()
    }
    const capabilities = needsHardwareSnapshot && preparedEpisodes.some(prepared => prepared.status === 'ready')
      ? await this.getCapabilities({ verifyEnvironment: true })
      : undefined
    const capabilityFingerprint = capabilities ? this.capabilityService.getCapabilitySnapshotFingerprint(capabilities) : undefined
    const resolvedGpuId = request.options.gpuId ?? (request.options.encoderPolicy === 'hardware' ? capabilities?.selectedGpuId ?? undefined : undefined)
    const optionsFingerprint = createHash('sha256').update(JSON.stringify({ options: { ...request.options, gpuId: resolvedGpuId }, targetProfile, selectedMediaItemIds: request.selectedMediaItemIds })).digest('hex')

    const processEpisode = async (prepared: PreparedEpisode): Promise<ShowTranscodePreflight['episodes'][number]> => {
      const episode = prepared.episode
      const label = formatMediaDisplayName(episode, request.seriesTitle)
      const fallbackMediaItemId = episode.id || 0
      const mediaItemId = episode.id ?? fallbackMediaItemId
      let reviewedSourceSha256: string | undefined
      let audioPlan: PlannedAudioStream[] | undefined
      const toInsufficientPlan = (error: unknown): ShowTranscodePreflight['episodes'][number] => {
        if (operation?.signal?.aborted) throw error
        const errorMsg = getErrorMessage(error)
        getLoggingService().warn('[TVOptimization]', `Episode preflight outcome: preflight=${preflightId}, mediaItem=${mediaItemId}, label="${label}", outcome=insufficient_evidence, reason=${errorMsg}`)
        return {
          mediaItemId: fallbackMediaItemId, label, audioPlan, compatible: false, reason: errorMsg,
          hdrFormat: prepared.status === 'ready' ? prepared.analysis.video.hdrFormat || 'SDR' : 'Unknown',
          sourceSize: prepared.status === 'ready' ? prepared.stat.size : 0,
          sourceMtimeMs: prepared.status === 'ready' ? prepared.stat.mtimeMs : 0,
          sourceSha256: reviewedSourceSha256, targetProfile,
          sourceAnalysis: prepared.status === 'ready' ? prepared.analysis : undefined,
          operations: [], decisionStatus: 'insufficient_evidence', evidenceStatus: 'insufficient',
          confidence: 'none', savingsCoverage: 'insufficient', savingsBasis: 'insufficient_data',
        }
      }
      if (prepared.status === 'failed') return toInsufficientPlan(prepared.error)
      try {
        await operation?.waitUntilRunning()
        operation?.signal?.throwIfAborted()
        const { stat, analysis } = prepared
        publishPreflightProgress(episode, 'Planning streams and target compatibility')
        const advice = await getQualityAnalyzer().getOptimizationAdvice(episode, analysis, request.options.targetCodec)
        const sourcePlan = buildStreamSelectionPlan(analysis, request.options)
        audioPlan = getPlannedAudioStreams(analysis, sourcePlan)
        const removedAudioTracks = analysis.audioTracks.filter(track => !sourcePlan.audioStreamIndexes.includes(track.index))
        const removedSubtitleTracks = analysis.subtitleTracks.filter(track => !sourcePlan.subtitleStreamIndexes.includes(track.index))
        const audioStreamsChanged = removedAudioTracks.length > 0
        const subtitleStreamsChanged = removedSubtitleTracks.length > 0
        const streamsChanged = audioStreamsChanged || subtitleStreamsChanged
        const selectedAnalysis = { ...analysis, audioTracks: analysis.audioTracks.filter(track => sourcePlan.audioStreamIndexes.includes(track.index)), subtitleTracks: analysis.subtitleTracks.filter(track => sourcePlan.subtitleStreamIndexes.includes(track.index)) }
        if (request.options.targetAudioCodec && targetProfile && !targetProfile.definition.audio.codecs.some(codec => normalizeAudioCodec(codec) === normalizeAudioCodec(request.options.targetAudioCodec))) {
          throw new Error(`Audio codec ${request.options.targetAudioCodec} is not supported by ${targetProfile.name}`)
        }
        const plannedAudioConversions = buildAudioConversions(selectedAnalysis, request.options)
        audioPlan = getPlannedAudioStreams(analysis, sourcePlan, plannedAudioConversions)
        const compatibleAudioTracks = selectedAnalysis.audioTracks.map(track => {
          const conversion = plannedAudioConversions.find(item => item.sourceIndex === track.index)
          return conversion ? { ...track, codec: conversion.codec, bitrate: conversion.bitrateKbps } : track
        })
        const allowedTargetContainers = targetProfile ? getPlaybackTargetContainers(targetProfile, analysis.video) : undefined
        const sourceContainerNames = analysis.container?.split(',').map(container => container.trim().toLowerCase()) ?? []
        const requiresDolbyVisionMp4Remux = analysis.video.dolbyVisionProfile === 5 && !sourceContainerNames.some(container => ['mp4', 'm4v'].includes(container))
        const advisoryTargetProfile = request.options.targetProfileMode === 'advisory'
        const recommendedTargetContainer = targetProfile && (request.options.playbackPolicy !== 'allow-transcoding' || advisoryTargetProfile)
          ? recommendPlaybackTargetContainer(targetProfile, analysis.video, analysis.container)
          : undefined
        let plannedContainer: string | undefined
        if (requiresDolbyVisionMp4Remux) {
          plannedContainer = 'mp4'
        } else if (request.options.targetContainerSelection === 'automatic' && targetProfile && request.options.playbackPolicy !== 'allow-transcoding') {
          if (recommendedTargetContainer) plannedContainer = recommendedTargetContainer === 'mp4' ? 'mp4' : 'matroska'
          else if (!advisoryTargetProfile) throw new Error(`Playback target ${targetProfile.name} has no supported MKV or MP4 container for this episode's video format`)
          else plannedContainer = sourceContainerNames[0] === 'mp4' || sourceContainerNames[0] === 'm4v' ? 'mp4' : 'matroska'
        } else if (request.options.targetContainerSelection === 'automatic') {
          const sourceContainer = sourceContainerNames[0]
          plannedContainer = sourceContainer === 'mkv' || sourceContainer === 'matroska' ? 'matroska'
            : sourceContainer === 'mp4' || sourceContainer === 'm4v' ? 'mp4'
              : request.options.targetContainer === 'mp4' ? 'mp4' : 'matroska'
        } else {
          plannedContainer = request.options.targetContainer === 'mp4' ? 'mp4'
            : request.options.targetContainer === 'mkv' ? 'matroska'
              : analysis.container
          if (targetProfile && request.options.playbackPolicy !== 'allow-transcoding' && !advisoryTargetProfile && (!plannedContainer || !allowedTargetContainers?.some(container => container.toLowerCase() === plannedContainer!.toLowerCase()))) {
            throw new Error(`Container ${plannedContainer ?? 'unspecified'} is not allowed by ${targetProfile.name}'s matching video/container rule`)
          }
        }
        const containerChanged = !analysis.container?.split(',').includes(plannedContainer!)
        const sourceCompatibility = targetProfile
          ? evaluatePlaybackTarget(targetProfile, { ...selectedAnalysis, audioTracks: compatibleAudioTracks, container: plannedContainer })
          : undefined
        const playbackCompatible = isCompatibleWithPlaybackPolicy(request.options.playbackPolicy ?? 'allow-transcoding', sourceCompatibility)
        const preserveDynamicHdr = ['Dolby Vision', 'HDR10+'].includes(analysis.video.hdrFormat ?? '')
        const externalOptimizer = availableOptimStreamEntry()
        const needsTargetConversion = Boolean(targetProfile && request.options.playbackPolicy !== 'allow-transcoding' && request.options.targetProfileMode !== 'advisory')
        const protocol2Eligible = Boolean(request.options.targetCodec && normalizeVideoCodec(analysis.video.codec) &&
          (!streamsChanged || request.options.streamSelection !== undefined) && !needsTargetConversion && !request.options.customArgs?.trim())
        const useProtocol2 = Boolean(externalOptimizer && protocol2Eligible)
        const preserveSameCodec = normalizeVideoCodec(analysis.video.codec) === normalizeVideoCodec(request.options.targetCodec)
        const removeGrain = grainPolicy(request.options) === 'remove'
        if (removeGrain) {
          assertGrainPolicySource(request.options, analysis.video)
          if (preserveSameCodec) throw new Error('Grain removal requires a different target codec under the current recompression policy')
        }
        const shouldEncode = !preserveSameCodec && (removeGrain || request.options.optimizationMode === 'transcode' || (request.options.optimizationMode === 'smart' && !preserveDynamicHdr && (advice.action === 'video_transcode' || !playbackCompatible && request.options.playbackPolicy === 'direct-play')))
        const options: TranscodeOptions = { ...request.options, targetProfileId: targetProfile?.id, targetContainer: plannedContainer === 'mp4' ? 'mp4' : 'mkv', optimizationMode: shouldEncode ? 'transcode' : 'remux_only', audioConversions: shouldEncode && targetProfile ? undefined : plannedAudioConversions, encoderPolicy: request.options.encoderPolicy, useGpu: shouldEncode && request.options.encoderPolicy !== 'software', gpuId: shouldEncode && request.options.encoderPolicy !== 'software' ? resolvedGpuId : undefined }
        if (!shouldEncode && !streamsChanged && !containerChanged && plannedAudioConversions.length === 0) {
          const compatible = playbackCompatible
          return { mediaItemId, label, compatible, audioPlan, reason: compatible ? undefined : preserveSameCodec ? 'Same-codec video recompression is prohibited; select another codec or compatible playback target' : 'Retained streams do not satisfy the selected playback profile', hdrFormat: analysis.video.hdrFormat || 'SDR', sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs, operations: [], decisionStatus: compatible ? 'already_optimized' : 'incompatible', targetCompatibility: sourceCompatibility, sourceTier: advice.sourceTier, adviceReason: preserveSameCodec ? 'Existing video is preserved; same-codec recompression is prohibited.' : advice.reason }
        }
        if (shouldEncode) {
          if (!protocol2Eligible) throw new Error('OptimStream protocol 2 does not support this requested video transformation; combined stream, audio, target-profile or custom video transformations require explicit OptimStream support')
          if (!externalOptimizer) requireOptimStreamEntry()
          options.maxOutputBytes = stat.size
        }
        if (shouldEncode && useProtocol2 && externalOptimizer) {
          const sourcePath = PathUtils.sanitizeAbsolutePath(episode.file_path!)
          const identity = await resolveFilesystemIdentity(sourcePath, { signal: operation?.signal })
          const audioConversions = buildAudioConversions(selectedAnalysis, options)
          const directory = await createOptimStreamScratch({ candidateRoots: [app.getPath('userData'), path.dirname(sourcePath)] })
          let terminationUnconfirmed = false
          try {
            const receipt = await runOptimStreamDiscovery(externalOptimizer, boundedOptimStreamDiscoveryRequest({
              protocolVersion: 2, sourcePath, expectedSourceKey: identity.key,
              targetCodec: options.targetCodec, encoderPolicy: options.encoderPolicy, qualityProfile: options.qualityProfile,
              ...(options.streamSelection ? { streamSelection: options.streamSelection } : {}),
              ...(audioConversions.length > 0 ? { audioConversions } : {}),
              ...(options.encoderPolicy === 'hardware' && options.gpuId ? { gpuId: options.gpuId } : {}),
              grainPolicy: grainPolicy(options), outputContainer: plannedContainer === 'mp4' ? 'mp4' : 'mkv',
            }, APP_CONFIG.transcoding.optimStreamSearchTimeoutSeconds), directory, { ...optimStreamProcessOptions(), signal: operation?.signal, onProgress: event => { publishPreflightProgress(episode, event.phase, event.sealedEvidence) } })
            if (receipt.error) throw new Error(receipt.error.message)
            if (!receipt.report) throw new Error('OptimStream discovery returned no report')
            await resolveFilesystemIdentity(sourcePath, { expectedSourceKey: identity.key, signal: operation?.signal })
            return { mediaItemId, label, compatible: false, reason: 'OptimStream recommendations require receipt-based approval',
              hdrFormat: analysis.video.hdrFormat || 'SDR', sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs,
              sourceAnalysis: analysis, options, targetProfile, operations: [],
              decisionStatus: 'insufficient_evidence', optimStreamDiscovery: receipt.report }
          } catch (error) {
            terminationUnconfirmed = error instanceof OptimStreamProcessUnconfirmedError
            if (terminationUnconfirmed) throw new OptimStreamTerminationError(error)
            throw error
          } finally {
            if (!terminationUnconfirmed) await cleanOptimStreamScratch(directory)
          }
        }
        const audioConversions = options.targetConversion?.audio.flatMap(track => track.bitrateKbps === undefined ? [] : [{ sourceIndex: track.sourceIndex, codec: track.codec, bitrateKbps: track.bitrateKbps, channels: track.channels }]) ?? options.audioConversions ?? []
        audioPlan = getPlannedAudioStreams(analysis, sourcePlan, audioConversions)
        const audioConversionSavings = estimateAudioConversionSavings(analysis, audioConversions)
        const audioPruningSavings = sumMeasuredStreamBytes(analysis.streamBytes, removedAudioTracks.map(track => track.index))
        const subtitlePruningSavings = sumMeasuredStreamBytes(analysis.streamBytes, removedSubtitleTracks.map(track => track.index))
        await operation?.waitUntilRunning()
        const sourceSha256 = await hashSource(episode.file_path, stat)
        reviewedSourceSha256 = sourceSha256
        const params = await this.getTranscodeParameters(episode.file_path, options, analysis)
        if (!matchesFileIdentity(stat, await fs.stat(episode.file_path))) throw new Error('Source file changed during preflight; review it again')
        const plannedSavingsOperations: OptimizationSavingsOperation[] = [
          ...(audioStreamsChanged ? ['audio_pruning' as const] : []),
          ...(audioConversions.length > 0 ? ['audio_transcode' as const] : []),
        ]
        const savingsBreakdown = buildOptimizationSavingsBreakdown({
          totalBytes: stat.size,
          videoSavingsBytes: null,
          audioPruningBytes: audioPruningSavings,
          audioTranscodeBytes: audioConversionSavings,
          subtitlePruningBytes: subtitlePruningSavings,
          plannedOperations: plannedSavingsOperations,
        })
        const evidenceStatus = savingsBreakdown.coverage === 'insufficient'
          ? 'insufficient'
          : audioConversions.length > 0 ? 'estimated' : 'measured'
        const savingsBasis = plannedSavingsOperations.length === 0 ? 'insufficient_data'
          : audioConversions.length > 0 ? 'audio_transcode_model'
          : 'audio_stream_removal'
        getLoggingService().debug('[TVOptimization]', `Episode planned: mediaItem=${episode.id}, label="${label}", compatible=true, container=${plannedContainer}, containerSelection=${request.options.targetContainerSelection ?? 'explicit'}, dynamicHdrPreserved=${preserveDynamicHdr}, operations=${plannedSavingsOperations.join(',') || 'none'}, decision=actionable, savingsBytes=${savingsBreakdown.totalEstimatedSavingsBytes ?? 'unknown'}, coverage=${savingsBreakdown.coverage}, encoder=${params.encoder}`)
        return {
          mediaItemId, label, compatible: true, audioPlan, hdrFormat: analysis.video.hdrFormat || 'SDR', sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs, sourceSha256,
          operations: [
            ...(audioStreamsChanged ? ['stream_pruning' as const] : []),
            ...(subtitleStreamsChanged ? ['subtitle_pruning' as const] : []),
            ...(containerChanged ? ['container_change' as const] : []),
            ...(audioConversions.length > 0 ? ['audio_transcode' as const] : []),
          ],
          decisionStatus: 'actionable', evidenceStatus, savingsCoverage: savingsBreakdown.coverage,
          confidence: evidenceStatus === 'measured' ? 'high' : evidenceStatus === 'estimated' ? 'medium' : 'none',
          estimatedSavingsBytes: savingsBreakdown.totalEstimatedSavingsBytes, savingsBasis,
          sourceTier: advice.sourceTier,
          adviceReason: preserveDynamicHdr
            ? 'Dynamic HDR source video is preserved; only the container or selected streams are remuxed.'
            : preserveSameCodec ? 'Existing video is preserved; only selected stream or container changes are applied.' : advice.reason,
          targetCompatibility: sourceCompatibility, options, params, sourceAnalysis: analysis, targetProfile,
          changes: [...(options.targetConversion?.changes ?? []), ...audioConversions.map(track => `Convert audio stream ${track.sourceIndex} to ${track.codec.toUpperCase()} at ${track.bitrateKbps} kbps`), ...(removedSubtitleTracks.length ? [`Remove ${removedSubtitleTracks.length} subtitle stream${removedSubtitleTracks.length === 1 ? '' : 's'} excluded by the selected language policy`] : [])],
        }      } catch (error) {
        // Selection can legitimately reject every candidate for one quality profile.
        // Recheck the source identity before accepting the reviewed plan.
        if (prepared.status === 'ready' && reviewedSourceSha256) {
          try {
            if (!matchesFileIdentity(prepared.stat, await fs.stat(episode.file_path!))) throw new Error('Source file changed during preflight; review it again')
          } catch (identityError) {
            reviewedSourceSha256 = undefined
            return toInsufficientPlan(identityError)
          }
        }
        return toInsufficientPlan(error)
      }
    }

    const results: ShowTranscodePreflight['episodes'] = []
    for (const prepared of preparedEpisodes) {
      const episode = prepared.episode
      let plan: ShowTranscodePreflight['episodes'][number] | undefined
      if (prepared.status === 'ready' && episode.id && operation?.loadEpisodeCheckpoint) {
        const saved = await operation.loadEpisodeCheckpoint(episode.id)
        if (saved && saved.optionsFingerprint === optionsFingerprint && saved.capabilityFingerprint === capabilityFingerprint && saved.plan.sourceSha256 &&
            saved.plan.sourceSize === prepared.stat.size && saved.plan.sourceMtimeMs === prepared.stat.mtimeMs &&
            matchesFileIdentity(saved.plan.sourceAnalysis?.fileAnalysisFingerprint, prepared.stat) &&
            JSON.stringify(saved.plan.targetProfile) === JSON.stringify(targetProfile)) {
          const sourceHash = await hashSource(episode.file_path!, prepared.stat)
          if (sourceHash === saved.plan.sourceSha256) plan = saved.plan
          else getLoggingService().info('[TVOptimization]', `Preflight checkpoint no longer matches source: mediaItem=${episode.id}`)
        } else if (saved) getLoggingService().info('[TVOptimization]', `Preflight checkpoint invalidated by options, source, profile, or capability changes: mediaItem=${episode.id}`)
      }
      plan ??= await processEpisode(prepared)
      results.push(plan)
      completedEpisodes++
      if (episode.id && operation?.saveEpisodeCheckpoint) await operation.saveEpisodeCheckpoint(episode.id, { version: 1, optionsFingerprint, capabilityFingerprint, plan })
      activeEpisodeSteps.delete(episode.id ?? 0)
      operation?.update({ phase: `Reviewed ${completedEpisodes} of ${episodes.length} episodes`, progress: { current: completedEpisodes, total: episodes.length, currentItem: 'Episode checks complete' } })
      operation?.signal.throwIfAborted()
    }
    const planMetrics = aggregateShowOptimizationMetrics(results
      .filter(episode => episode.compatible && (episode.operations.length > 0 || episode.decisionStatus === 'actionable'))
      .map(episode => ({
        sizeBytes: episode.sourceSize,
        estimatedSavingsBytes: episode.estimatedSavingsBytes,
        savingsCoverage: episode.savingsCoverage,
      })))
    operation?.update({
      phase: 'Saving optimization review',
      progress: { percentage: 100, currentItem: 'Writing the optimization review' },
    })
    const result: ShowTranscodePreflight = {
      preflightId,
      batchId,
      createdAt: new Date().toISOString(),
      seriesTitle: request.seriesTitle || episodes[0]?.title || 'Selected media',
      episodeCount: episodes.length,
      compatible: results.some(episode => episode.compatible),
      capabilityFingerprint,
      userApproved: false,
      episodes: results,
      estimatedSavingsBytes: planMetrics.totalEstimatedSavingsBytes,
      savingsCoverage: planMetrics.coverage,
      savingsBasis: 'planned_operations',
    }
    if (capabilityFingerprint && capabilityFingerprint !== await this.getCurrentCapabilityFingerprint({ verifyEnvironment: true })) throw new Error('Transcoding capabilities changed during preflight; review it again')
    await operation?.waitUntilRunning()
      operation?.signal.throwIfAborted()
    operation?.beginCommit()
    const measuredResults = results.filter(plan => plan.sourceAnalysis)
    for (const plan of measuredResults) {
      const analysis = plan.sourceAnalysis!
      await getDatabase().media.updateDeepAnalysisByPath(analysis.filePath, analysis, new Date().toISOString())
      const item = episodes.find(item => item.id === plan.mediaItemId)!
      await getDatabase().media.upsertQualityScore(await getQualityAnalyzer().analyzeMediaItem(item, analysis))
    }
    if (measuredResults.length) getStatsCacheService().invalidate()
    await getDatabase().setSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`, JSON.stringify({ request, result }))
    getLoggingService().info('[TVOptimization]', `Preflight completed: preflight=${preflightId}, batch=${batchId}, series=${request.seriesIdentityKey ?? 'episode'}, episodes=${episodes.length}, insufficientEvidence=${results.filter(episode => episode.decisionStatus === 'insufficient_evidence').length}, compatible=${results.filter(episode => episode.compatible).length}, actionable=${results.filter(episode => episode.compatible && episode.operations.length > 0).length}, savingsBytes=${planMetrics.totalEstimatedSavingsBytes ?? 'unknown'}, coverage=${planMetrics.coverage}`)
    return result
    } finally {
       this.activePreflights--
    }
  }

  async preflightRemux(mediaItemId: number): Promise<ShowTranscodePreflight> {
    assertOptimizationArtifactsAvailable()
    this.activePreflights++
    try {
    const item = await this.assertAuthorizedItem(mediaItemId)
    if (!item.source_id || !item.library_id) throw new Error('Media item has no local source and library identity')
    const file = item.file_path
    if (!file) throw new Error('Media item has no local file path')
    const stat = await fs.stat(file)
    if (!item.deep_analysis) throw new Error('Persisted file analysis is missing; analyze the item before stream pruning')
    const analysis = JSON.parse(item.deep_analysis) as FileAnalysisResult
    if (await validatePersistedFileAnalysis(analysis, file, stat) !== null || analysis.fileSizeBytes !== stat.size || !analysis.audioTracks.length) throw new Error('Persisted file analysis is stale; analyze the item before stream pruning')
    const retained = analysis.audioTracks.filter(track => track.isDefault || track.isCommentary || track.isAudioDescription || track.isAccessibility || track.hasObjectAudio).map(track => track.index)
    if (retained.length === 0) throw new Error('No audio stream is safe to retain automatically; choose retained streams in the review plan.')
    if (retained.length === analysis.audioTracks.length) throw new Error('No safe stream pruning operation is available; every audio stream must be retained')
    const streamSelection: StreamSelectionPolicy = { audio: 'explicit', audioIndexes: retained, subtitle: 'all' }
    // The preflight stores the explicit retained stream indexes as reviewed evidence.
    const retainedAudioIndexes = retained
    const options: TranscodeOptions = { optimizationMode: 'remux_only', outputMode: 'quarantine-replace', useGpu: false, gpuId: '', encoder: 'copy', preset: '', customArgs: '', transcodingEngine: 'ffmpeg', targetSize: '', streamSelection }
    const id = `remux_${Date.now()}_${randomUUID()}`
    const fingerprint = await new OperationFileHasher(sha256File, APP_CONFIG.transcoding.maxConcurrentFileHashReads).hashStable(file, fileIdentity(stat))
    const result: ShowTranscodePreflight = {
      preflightId: id,
      batchId: id,
      createdAt: new Date().toISOString(),
      seriesTitle: item.title,
      episodeCount: 1,
      compatible: true,
      userApproved: false,
      episodes: [{ mediaItemId, label: item.title, compatible: true, hdrFormat: analysis.video?.hdrFormat || 'SDR', sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs, sourceSha256: fingerprint, operations: ['stream_pruning'], decisionStatus: 'actionable', evidenceStatus: 'measured', confidence: 'high', savingsBasis: `retained audio streams: ${retainedAudioIndexes.join(', ')}`, adviceReason: 'Review explicit retained audio streams before queueing.', options, sourceAnalysis: analysis, audioPlan: getPlannedAudioStreams(analysis, buildStreamSelectionPlan(analysis, options)) }],
    }
    const request: ShowTranscodeRequest = { mediaItemId, sourceId: item.source_id, libraryId: item.library_id, options }
    await getDatabase().setSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${id}`, JSON.stringify({ request, result }))
    return result
    } finally {
      this.activePreflights--
    }
  }

  async queueShowTranscode(preflightId: string): Promise<{ batchId: string; queuedMediaItemIds: number[]; queuedTaskIds: string[] }> {
    assertOptimizationArtifactsAvailable()
    const preflight = await this.requireSavedReview(preflightId)
    const retryableMediaItemIds = preflight.result.queuedAt
      ? (() => {
          const state = getTaskQueueService().getQueueState()
          const activeTasks = [state.currentTask, ...state.queue].filter((task): task is NonNullable<typeof task> => task !== null)
          const activeMediaItemIds = new Set(activeTasks.filter(task => task.batchId === preflight!.result.batchId).map(task => task.mediaItemId).filter((id): id is number => id !== undefined))
          // Old reviews can recover available outcomes from persisted history;
          // new admissions retain their own latest outcomes independently of retention.
          const legacyAttempts = new Map<number, string>()
          if ((preflight.result.queuedMediaItemIds ?? []).some(id => !preflight.result.queuedAttempts?.[id])) {
            for (const task of getDatabase().getTaskHistory(-1)) {
              if (task.batchId === preflight.result.batchId && task.mediaItemId != null && !legacyAttempts.has(task.mediaItemId)) legacyAttempts.set(task.mediaItemId, task.status)
            }
          }
          return new Set((preflight.result.queuedMediaItemIds ?? []).filter(mediaItemId =>
            !activeMediaItemIds.has(mediaItemId) && ['failed', 'cancelled'].includes(preflight.result.queuedAttempts?.[mediaItemId]?.status ?? legacyAttempts.get(mediaItemId) ?? '')
          ))
        })()
      : undefined
    if (retryableMediaItemIds?.size === 0) return { batchId: preflight.result.batchId, queuedMediaItemIds: [], queuedTaskIds: [] }
    if (preflight.result.capabilityFingerprint) {
      const currentFingerprint = await this.getCurrentCapabilityFingerprint({ verifyEnvironment: true })
      if (currentFingerprint !== preflight.result.capabilityFingerprint) throw new Error('Hardware capabilities changed after review; run preflight again')
    }
    const queueableEpisodes = preflight.result.episodes.filter(episode =>
      isOptimizationReviewQueueable(episode) && (preflight.result.userApproved === true || Boolean(episode.optimStreamSelection)) &&
      (retryableMediaItemIds === undefined || retryableMediaItemIds.has(episode.mediaItemId))
    )
    for (const episode of queueableEpisodes) this.assertOptimStreamVideoExecution(episode)
    if (queueableEpisodes.length === 0) {
      throw new Error('No episodes have sufficient evidence for a safe optimization action.')
    }
    if (preflight.result.userApproved && preflight.result.approvalFingerprint !== this.preflightFingerprint(preflight.result)) throw new Error('Approved show plan changed; run preflight again')
    const hasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.maxConcurrentFileHashReads)
    const occupied = new Set(getTaskQueueService().getTasks().filter(task => task.type === TaskType.Transcode).map(task => task.mediaItemId))
    for (const episode of queueableEpisodes) {
      if (occupied.has(episode.mediaItemId)) throw new Error(`An optimization is already queued for ${episode.label}`)
      if (!episode.optimStreamSelection && !episode.sourceSha256) throw new Error(`Reviewed plan for ${episode.label} has no source fingerprint; run preflight again`)
      const item = await this.assertAuthorizedItem(episode.mediaItemId)
      if (!matchesOptimizationScope(item, preflight.request)) throw new Error('Media item no longer belongs to the reviewed optimization scope')
      const stat = await fs.stat(item.file_path!)
      if (stat.size !== episode.sourceSize || Math.abs(stat.mtimeMs - episode.sourceMtimeMs) > 1000) {
        throw new Error(`Source file changed after reviewing ${episode.label}; run preflight again`)
      }
      if (episode.optimStreamSelection) {
        await resolveFilesystemIdentity(PathUtils.sanitizeAbsolutePath(item.file_path!), { expectedSourceKey: episode.optimStreamSelection.sourceKey })
      } else if (await hasher.hashStable(item.file_path!, fileIdentity(stat)) !== episode.sourceSha256) {
        throw new Error(`Source file contents changed after reviewing ${episode.label}; run preflight again`)
      }
      if (episode.targetProfile && JSON.stringify(await getDatabase().playbackTargetProfiles.get(episode.targetProfile.id)) !== JSON.stringify(episode.targetProfile)) throw new Error('Playback profile changed after review; run preflight again')
      if (episode.optimStreamSelection) {
        this.assertOptimStreamSelection(episode)
      }
    }
    const tasks = queueableEpisodes.map(episode => ({
      type: TaskType.Transcode,
      label: episode.label,
      mediaItemId: episode.mediaItemId,
      batchId: preflight.result.batchId,
      sourceId: preflight.request.sourceId,
      libraryId: preflight.request.libraryId,
      options: this.reviewedExecutionOptions(preflight.result, episode)
    }))
    getLoggingService().info('[TVOptimization]', `Queue requested: preflight=${preflightId}, batch=${preflight.result.batchId}, eligibleEpisodes=${queueableEpisodes.length}, userApproved=${preflight.result.userApproved}`)
    assertOptimizationArtifactsAvailable()
    const taskIds = getTaskQueueService().addTasks(tasks, {
      key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`,
      expected: JSON.stringify(preflight),
      buildValue: taskIds => JSON.stringify({ ...preflight, result: {
        ...preflight.result,
        queuedAt: new Date().toISOString(),
        queuedMediaItemIds: [...new Set([...(preflight.result.queuedMediaItemIds ?? []), ...queueableEpisodes.map(episode => episode.mediaItemId)])],
        queuedTaskIds: [...new Set([...(preflight.result.queuedTaskIds ?? []), ...taskIds])],
        queuedAttempts: { ...preflight.result.queuedAttempts, ...Object.fromEntries(queueableEpisodes.map((episode, index) => [episode.mediaItemId, { taskId: taskIds[index], status: 'queued' }])) },
      } }),
    })
    getLoggingService().info('[TVOptimization]', `Queue completed: preflight=${preflightId}, batch=${preflight.result.batchId}, queuedMediaItems=${queueableEpisodes.length}`)
    return { batchId: preflight.result.batchId, queuedMediaItemIds: queueableEpisodes.map(episode => episode.mediaItemId), queuedTaskIds: taskIds }
  }

  private reviewedExecutionOptions(result: ShowTranscodePreflight, episode: ShowTranscodePreflight['episodes'][number]): TranscodeOptions & { queuePayload: QueuedTranscodePayload } {
    assertLiveOptimizationEncoderPolicy(episode.options?.encoderPolicy)
    return { ...episode.options, queuePayload: { batchId: result.batchId, preflightId: result.preflightId, sourceSize: episode.sourceSize, sourceMtimeMs: episode.sourceMtimeMs, sourceSha256: episode.sourceSha256, ...(episode.optimStreamSelection ? { optimStreamSelection: episode.optimStreamSelection } : {}), params: episode.params, sourceAnalysis: episode.sourceAnalysis, targetProfile: episode.targetProfile, capabilityFingerprint: result.capabilityFingerprint } }
  }

  private async requireSavedReview(preflightId: string): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight }> {
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    if (!raw) throw new Error('Show transcode preflight was not found')
    const saved = this.parseSavedReview(raw, preflightId)
    assertOptimizationReviewAvailable(saved)
    assertLiveOptimizationEncoderPolicy(saved.request.options?.encoderPolicy)
    return saved
  }

  private parseSavedReview(raw: string, preflightId: string): { request: ShowTranscodeRequest; result: ShowTranscodePreflight; discardPending?: true } {
    const review = JSON.parse(raw) as { request: ShowTranscodeRequest; result: ShowTranscodePreflight; discardPending?: true }
    if (review.result.preflightId !== preflightId) throw new Error('Saved review identity does not match the requested preflight')
    isOptimizationReviewDiscardPending(review)
    return review
  }

  async getShowPreflight(preflightId: string): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight } | undefined> {
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    if (!raw) return undefined
    const preflight = this.parseSavedReview(raw, preflightId)
    assertOptimizationReviewAvailable(preflight)
    return preflight
  }

  private assertOptimStreamVideoExecution(episode: Partial<Pick<ShowTranscodePreflight['episodes'][number],
    'decisionStatus' | 'operations' | 'options' | 'params' | 'optimStreamSelection'>>): void {
    if (episode.optimStreamSelection) return
    if (episode.operations?.includes('video_transcode') ||
        episode.options?.optimizationMode === 'transcode' ||
        (episode.options?.encoder && !['copy', 'remux'].includes(episode.options.encoder)) ||
        (episode.params && episode.params.encoder !== 'copy')) {
      throw new Error('Video optimization requires a selected OptimStream recommendation; run a new optimization review')
    }
  }

  private assertOptimStreamSelection(episode: ShowTranscodePreflight['episodes'][number]): void {
    const report = episode.optimStreamDiscovery
    const selection = episode.optimStreamSelection
    const recommendation = report?.recommendations.find(row => row.candidateKey === selection?.candidateKey)
    const issued = recommendation?.selectionReceipt ?? report?.selectionReceipts?.find(row => row.candidateKey === selection?.candidateKey)
    if (!selection || !report || !recommendation || !issued ||
        selection.sourceKey !== report.sourceIdentity.key ||
        typeof selection.commandFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(selection.commandFingerprint) ||
        !sameOptimStreamReviewSelection(selection, issued) ||
        !(selection.streamSelection === undefined && episode.options?.streamSelection === undefined || sameOptimStreamReviewSelection(selection.streamSelection, episode.options?.streamSelection)) ||
        !sameOptimStreamReviewSelection(selection.audioConversions ?? [], episode.options?.audioConversions ?? []) ||
        !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(selection.qualification))
      throw new Error('Selected recommendation does not match the saved OptimStream evidence')
  }

  async findLatestShowPreflight(identity: Pick<ShowTranscodeRequest, 'sourceId' | 'libraryId' | 'seriesIdentityKey' | 'seriesTitle' | 'mediaItemId' | 'seasonNumber'>): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight } | undefined> {
    const savedPreflights = await getDatabase().getSettingsByPrefix(SHOW_PREFLIGHT_SETTING_PREFIX)
    const matches = Object.entries(savedPreflights)
      .flatMap(([key, raw]) => {
        try {
          const preflight = this.parseSavedReview(raw, key.slice(SHOW_PREFLIGHT_SETTING_PREFIX.length))
          if (isOptimizationReviewDiscardPending(preflight)) return []
          const request = preflight.request
          return request.sourceId === identity.sourceId && request.libraryId === identity.libraryId &&
            request.seriesIdentityKey === identity.seriesIdentityKey && request.mediaItemId === identity.mediaItemId &&
            request.seasonNumber === identity.seasonNumber
            ? [preflight]
            : []
        } catch (error) {
          getLoggingService().warn('[TVOptimization]', `Ignoring unreadable saved preflight ${key}: ${getErrorMessage(error)}`)
          return []
        }
      })
    if (matches.length === 0) return undefined
    const episodes: MediaItem[] = identity.mediaItemId === undefined
      ? getDatabase().getMediaItems({ type: 'episode', sourceId: identity.sourceId, libraryId: identity.libraryId })
        .filter(item => matchesOptimizationScope(item, identity))
      : [getDatabase().getMediaItem(identity.mediaItemId)].filter((item): item is MediaItem => item !== null && matchesOptimizationScope(item, identity))
    let capabilityFingerprint: string | undefined
    for (const preflight of matches.sort((left, right) => (right.result.createdAt ?? '').localeCompare(left.result.createdAt ?? ''))) {
      const expectedEpisodes = preflight.request.selectedMediaItemIds
        ? episodes.filter(episode => episode.id !== undefined && preflight.request.selectedMediaItemIds!.includes(episode.id))
        : episodes
      const savedMediaItemIds = preflight.result.episodes.map(plan => plan.mediaItemId).sort((left, right) => left - right)
      const expectedMediaItemIds = expectedEpisodes.map(episode => episode.id!).sort((left, right) => left - right)
      if (preflight.request.selectedMediaItemIds && expectedEpisodes.length !== preflight.request.selectedMediaItemIds.length ||
        preflight.result.episodeCount !== expectedEpisodes.length || preflight.result.episodes.length !== expectedEpisodes.length ||
        savedMediaItemIds.some((mediaItemId, index) => mediaItemId !== expectedMediaItemIds[index])) {
        getLoggingService().info('[TVOptimization]', `Saved preflight does not match current episode membership: preflight=${preflight.result.preflightId}`)
        continue
      }
      const savedProfile = preflight.result.episodes.find(plan => plan.targetProfile)?.targetProfile
      const currentProfile = savedProfile ? await getDatabase().playbackTargetProfiles.get(savedProfile.id) : undefined
      if (JSON.stringify(savedProfile) !== JSON.stringify(currentProfile)) {
        getLoggingService().info('[TVOptimization]', `Saved preflight does not match the current playback profile: preflight=${preflight.result.preflightId}`)
        continue
      }
      if (preflight.result.capabilityFingerprint) {
        capabilityFingerprint ??= await this.getCurrentCapabilityFingerprint({ verifyEnvironment: true })
        if (preflight.result.capabilityFingerprint !== capabilityFingerprint) {
          getLoggingService().info('[TVOptimization]', `Saved preflight does not match current encoder capabilities: preflight=${preflight.result.preflightId}`)
          continue
        }
      }
      const plans = new Map(preflight.result.episodes.map(plan => [plan.mediaItemId, plan]))
      let sameData = plans.size === expectedEpisodes.length
      for (const episode of expectedEpisodes) {
        if (!sameData) break
        if (episode.id === undefined) {
          sameData = false
          break
        }
        const plan = plans.get(episode.id)
        if (!plan || plan.sourceSize <= 0) {
          sameData = false
          break
        }
        const item = await this.assertAuthorizedItem(episode.id)
        const stat = await fs.stat(item.file_path!)
        sameData = matchesOptimizationScope(item, identity) && stat.size === plan.sourceSize && Math.abs(stat.mtimeMs - plan.sourceMtimeMs) <= 1000
      }
      if (sameData) return preflight
      getLoggingService().info('[TVOptimization]', `Saved preflight does not match current episode data: preflight=${preflight.result.preflightId}`)
    }
    return undefined
  }

  private assertAuthorizedItem(mediaItemId: number): Promise<MediaItem> {
    return MediaPathAuthorization.resolveAuthorizedMediaItem(getDatabase(), mediaItemId)
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initializedPromise) return this.initializedPromise
    this.initializedPromise = this.initializePaths().catch(error => {
      this.initializedPromise = null
      throw error
    })
    return this.initializedPromise
  }

  private async initializePaths() {
    const db = getDatabase()
    if (!db.isInitialized) {
      throw new Error('Database not initialized. Cannot load transcoding tool paths.')
    }

    getLoggingService().debug('[TranscodingService]', 'FFmpeg-only transcoding paths initialized')
    await this.publication.recoverActivationJournals()
  }

  /**
   * For testing: Override tool availability
   */
  /**
   * Check which tools are available on the system
   */
  async checkAvailability(): Promise<{ ffmpeg: boolean }> {
    await this.ensureInitialized()
    return this.capabilityService.checkAvailability()
  }

  async getCapabilities(options: { refresh?: boolean; verifyEnvironment?: boolean } = {}): Promise<TranscodingCapabilities> {
    await this.ensureInitialized()
    return this.capabilityService.getCapabilities(options)
  }

  async getCurrentCapabilityFingerprint(options: { verifyEnvironment?: boolean } = {}): Promise<string> {
    await this.ensureInitialized()
    return this.capabilityService.getCurrentCapabilityFingerprint(options)
  }

  async setSelectedGpu(gpuId: string | null): Promise<TranscodingCapabilities> {
    await this.ensureInitialized()
    return this.capabilityService.setSelectedGpu(gpuId)
  }

  /**
   * Build local parameters for remux, stream copy, and audio conversion.
   */
  private async getPlanningAnalysis(filePath: string, reviewed?: FileAnalysisResult): Promise<FileAnalysisResult> {
    if (reviewed && !PathUtils.arePathsEqual(reviewed.filePath, filePath)) {
      throw new Error('Reviewed source analysis belongs to a different path')
    }
    return this.analysisCache.get(filePath, () => getMediaFileAnalyzer().analyzeFile(filePath),
      reviewed ? { identity: reviewed.fileAnalysisFingerprint, value: reviewed } : undefined)
  }

  async getTranscodeParameters(filePath: string, options: TranscodeOptions = {}, reviewedAnalysis?: FileAnalysisResult, ): Promise<TranscodingParams> {
    assertLiveOptimizationEncoderPolicy(options.encoderPolicy)
    const explicitCopy = options.optimizationMode === 'remux_only' || (options.optimizationMode === undefined && (options.encoder === 'copy' || options.encoder === 'remux'))
    // The public parameter preview has no reviewed source/coordinate. Video
    // work belongs in the existing source-bound OptimStream review instead.
    if (!reviewedAnalysis && !explicitCopy) throw new Error('Video optimization parameters require an OptimStream recommendation; prepare an optimization review')
    const analysis = await this.getPlanningAnalysis(filePath, reviewedAnalysis)
    if (!analysis.success) throw new Error(`Failed to analyze file: ${analysis.error}`)
    const effectiveOptions: TranscodeOptions = { ...options }
    assertGrainPolicySource(effectiveOptions, analysis.video)
    if (grainPolicy(effectiveOptions) === 'remove' && effectiveOptions.optimizationMode === 'smart') effectiveOptions.optimizationMode = 'transcode'

    if (effectiveOptions.optimizationMode === 'smart') {
      let itemForAdvice: Partial<MediaItem> | null = null
      const db = getDatabase()
      if (db.isInitialized) {
        itemForAdvice = await db.media.getItemByPath(filePath)
      }
      const itemToAnalyze: Partial<MediaItem> = itemForAdvice || {
        file_path: filePath,
        file_size_bytes: analysis.fileSizeBytes,
        duration_ms: analysis.durationMs,
        video_codec: analysis.video?.codec,
        video_bitrate_kbps: analysis.video?.bitrateKbps,
        resolution: analysis.video ? `${analysis.video.width}x${analysis.video.height}` : undefined,
        height: analysis.video?.height
      }
      await getQualityAnalyzer().loadThresholdsFromDatabase()
      const advice = await getQualityAnalyzer().getOptimizationAdvice(itemToAnalyze as MediaItem, analysis, effectiveOptions.targetCodec)
      if (advice.action === 'stream_pruning') {
        effectiveOptions.optimizationMode = 'remux_only'
        if (!effectiveOptions.streamSelection) {
          const originalLanguage = itemToAnalyze.original_language
          if (!originalLanguage) throw new Error('Smart stream pruning requires verified original-language metadata')
          effectiveOptions.streamSelection = { audio: 'original-and-protected', originalLanguage, subtitle: 'all' }
        }
      }
    }

    if (effectiveOptions.optimizationMode === 'remux_only' || effectiveOptions.encoder === 'remux' || effectiveOptions.encoder === 'copy') {
      const plan = buildStreamSelectionPlan(analysis, effectiveOptions)
      effectiveOptions.audioConversions ??= buildAudioConversions(analysis, effectiveOptions)
      const ffmpegArgs = TranscodeCommandFactory.buildCommandTemplate(undefined, effectiveOptions, analysis, resolveOutputExtension(filePath, effectiveOptions))
      return {
        summary: effectiveOptions.audioConversions?.length
          ? `Lossless video remux with ${effectiveOptions.audioConversions.length} audio stream conversion${effectiveOptions.audioConversions.length === 1 ? '' : 's'}`
          : 'Lossless container stream remuxing (copy video)',
        ffmpegArgs,
        expectedSizeReduction: effectiveOptions.audioConversions?.length ? 'Estimated from measured audio bitrates' : 'Stream pruning only',
        warnings: [],
        encoder: 'copy',
        sourceHdrFormat: analysis.video?.hdrFormat,
        expectedAudioCount: plan.audioStreamIndexes.length,
        expectedSubtitleCount: plan.subtitleStreamIndexes.length,
        audioTracks: analysis.audioTracks,
        subtitleTracks: analysis.subtitleTracks
      }
    }

    throw new Error('Local FFmpeg execution supports remux, stream copy, and audio conversion only')
  }

  async transcode(
    mediaItemId: number,
    options: TranscodeOptions = {},
    onProgress?: (progress: TranscodeProgress) => void,
    beginCommit?: () => void
  ): Promise<boolean> {
    assertLiveOptimizationEncoderPolicy(options.encoderPolicy)
    const queuePayload = (options as TranscodeOptions & { queuePayload?: QueuedTranscodePayload }).queuePayload
    const selection = queuePayload?.optimStreamSelection
    this.assertOptimStreamVideoExecution({ options, params: queuePayload?.params, optimStreamSelection: selection })
    const db = getDatabase()
    const item = await this.assertAuthorizedItem(mediaItemId)

    const availability = await this.checkAvailability()
    const engine = options.transcodingEngine
    if (!engine) {
      throw new Error('Transcoding engine must be explicitly selected.')
    }
    if (engine === 'ffmpeg' && !availability.ffmpeg) {
      throw new Error('FFmpeg is not available on this system.')
    }

    if (await db.getSetting(publicationJournalKey(mediaItemId))) throw new Error('Previous activation must be recovered before starting another transcode')
    assertOptimizationArtifactsAvailable()
    if (this.activeJobs.has(mediaItemId)) throw new Error('A transcode is already active for this media item')
    const controller = new AbortController()
    const jobState = { controller, committing: false }
    this.activeJobs.set(mediaItemId, jobState)
    const commit = () => {
      controller.signal.throwIfAborted()
      beginCommit?.()
      jobState.committing = true
    }

    let tempPath: string | undefined
    let selectedExecutionDirectory: string | undefined
    let activated = false
    let preserveUnconfirmedOutput = false
    let optimizationJobId: number | null = null
    let activation: ActivationJournal | undefined
    let copyJournal: SiblingCopyJournal | undefined

    try {
      onProgress?.({ percent: 0, status: 'initializing' })

      const inputPath = PathUtils.sanitizeAbsolutePath(item.file_path)
      const sourceStat = await fs.stat(inputPath)
      if (selection) await resolveFilesystemIdentity(inputPath, { expectedSourceKey: selection.sourceKey, signal: controller.signal })
      // The activation journal requires a content digest for reversible file replacement.
      const sourceSha256 = await sha256File(inputPath)
      if (selection) await resolveFilesystemIdentity(inputPath, { expectedSourceKey: selection.sourceKey, signal: controller.signal })
      if (queuePayload) getLoggingService().info('[TVOptimization]', 'Episode execution started', {
        event: 'conversion.started',
        batchId: queuePayload.batchId,
        preflightId: queuePayload.preflightId,
        mediaItemId,

        sourcePath: inputPath,
        sourceBytes: sourceStat.size,
        encoder: queuePayload.params?.encoder ?? options.encoder ?? 'planned',
      })
      if (queuePayload && (sourceStat.size !== queuePayload.sourceSize || Math.abs(sourceStat.mtimeMs - queuePayload.sourceMtimeMs) > 1000)) {
        throw new Error('Source file changed after show preflight')
      }
      if (queuePayload?.sourceSha256 && sourceSha256 !== queuePayload.sourceSha256) throw new Error('Source file contents changed after show preflight')
      if (queuePayload?.targetProfile && JSON.stringify(await db.playbackTargetProfiles.get(queuePayload.targetProfile.id)) !== JSON.stringify(queuePayload.targetProfile)) throw new Error('Playback profile changed after approval')
      if (queuePayload?.capabilityFingerprint) {
        const currentFingerprint = await this.getCurrentCapabilityFingerprint({ verifyEnvironment: true })
        if (currentFingerprint !== queuePayload.capabilityFingerprint) throw new Error('Hardware capabilities changed after review; run preflight again')
      }
      if (queuePayload) {
        if (!queuePayload.preflightId) throw new Error('Optimization execution requires a saved review identity')
        const review = await this.requireSavedReview(queuePayload.preflightId)
        const episode = review.result.episodes.find(plan => plan.mediaItemId === mediaItemId)
        if (!matchesOptimizationScope(item, review.request) || !episode?.compatible || episode.decisionStatus !== 'actionable' || (!episode.optimStreamSelection && !episode.sourceSha256) || JSON.stringify(this.reviewedExecutionOptions(review.result, episode)) !== JSON.stringify(options)) throw new Error('Queued optimization no longer matches its saved reviewed plan')
        this.assertOptimStreamVideoExecution(episode)
        if (episode.optimStreamSelection && (review.result.userApproved !== true || review.result.approvalFingerprint !== this.preflightFingerprint(review.result))) throw new Error('OptimStream selection approval is stale; approve the reviewed recommendation again')
      } else if (options.optimizationMode === 'transcode' || options.optimizationMode === 'smart') throw new Error('Optimization execution requires a reviewed library preflight')
      if (selection) {
        requireOptimStreamEntry()
        if(!queuePayload?.preflightId) throw new Error('Selected execution requires a saved review')
      }
      const sourceAnalysis = queuePayload?.sourceAnalysis ?? await getMediaFileAnalyzer().analyzeCompleteFile(inputPath, { signal: controller.signal })
      // Publication metadata only: the engine receipt, not a local FFmpeg
      // command or measured candidate, determines selected execution.
      const params: TranscodingParams = selection ? {
        summary: 'OptimStream selected execution', encoder: 'optimstream', preset: 'selected',
        crf: 0, ffmpegArgs: [], warnings: [],
        expectedAudioCount: sourceAnalysis.audioTracks.length,
        expectedSubtitleCount: sourceAnalysis.subtitleTracks.length,
        audioTracks: sourceAnalysis.audioTracks, subtitleTracks: sourceAnalysis.subtitleTracks,
        sourceHdrFormat: sourceAnalysis.video?.hdrFormat,
      } : queuePayload?.params ?? await this.getTranscodeParameters(inputPath, options)
      if (!selection && params.encoder !== 'copy') throw new Error('Non-copy video encoding requires an OptimStream selection receipt')
      this.assertOptimStreamVideoExecution({ params, optimStreamSelection: selection })
      const hasTiming = (stream: { durationMs?: number; timestampPrecisionMs?: number } | undefined): boolean => Boolean(stream && Number.isFinite(stream.durationMs) && stream.durationMs! > 0 && Number.isFinite(stream.timestampPrecisionMs) && stream.timestampPrecisionMs! > 0)
      // Refresh legacy file analysis if it lacks stream timing; keep the
      // approved plan unchanged and verify source identity before publication.
      const needsTiming = !hasTiming(sourceAnalysis.video) || sourceAnalysis.audioTracks.some(track => !hasTiming(track))
      const currentAnalysis = queuePayload?.sourceAnalysis
        ? needsTiming
          ? await getMediaFileAnalyzer().analyzeCompleteFile(inputPath, { signal: controller.signal })
          : await getMediaFileAnalyzer().analyzeFile(inputPath, controller.signal)
        : sourceAnalysis
      const timingAnalysis = needsTiming ? currentAnalysis : sourceAnalysis
      if (!currentAnalysis.success || !currentAnalysis.video || !sourceAnalysis.success || !sourceAnalysis.video ||
          normalizeVideoCodec(currentAnalysis.video.codec) !== normalizeVideoCodec(sourceAnalysis.video.codec)) throw new Error('Current source video codec does not match reviewed evidence')
      if (currentAnalysis.video.hdrFormat === 'Dolby Vision' &&
          (sourceAnalysis.video.hdrFormat !== 'Dolby Vision' || sourceAnalysis.video.dolbyVisionProfile !== currentAnalysis.video.dolbyVisionProfile)) {
        throw new Error('Dolby Vision metadata changed since review; refresh source analysis and run preflight again')
      }
      if (!selection && params.encoder === 'copy') {
        const copyOptions: TranscodeOptions = { ...options, encoder: 'copy', audioConversions: options.audioConversions ?? buildAudioConversions(sourceAnalysis, options) }
        const expected = TranscodeCommandFactory.buildCommandTemplate(undefined, copyOptions, sourceAnalysis, resolveOutputExtension(inputPath, copyOptions))
        if (JSON.stringify(params.ffmpegArgs) !== JSON.stringify(expected)) throw new Error('Reviewed remux command no longer matches the stream-copy policy; run preflight again')
      }
      const encoderProfile = `${params.encoder}:${params.preset}:${params.crf}`
      optimizationJobId = await db.mediaRemuxJobs.create({
        mediaItemId,
        operationKind: 'transcode',
        status: 'planned',
        sourcePath: inputPath,
        sourceSize: sourceStat.size,
        sourceMtimeMs: Math.trunc(sourceStat.mtimeMs),
        sourceSha256,
        decisionSnapshot: JSON.stringify({ options, params }),
        streamSignatures: JSON.stringify({ audio: params.audioTracks, subtitles: params.subtitleTracks }),
        quarantinePath: null,
        error: null,
        predictedOutputBytes: null,
        actualOutputBytes: null,
        bytesSaved: null,
        sourceDurationMs: item.duration_ms ?? null,
        outputDurationMs: null,
        encoderProfile,
        sourceAnalysis: JSON.stringify({ durationMs: item.duration_ms, fileSizeBytes: sourceStat.size }),
        outputAnalysis: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      await db.mediaRemuxJobs.update(optimizationJobId, { status: 'running' })

      const outputExt = resolveOutputExtension(inputPath, options)
      let tempBaseDir = path.dirname(inputPath)
      const configuredTempDir = options.tempDirectory || (await db.getSetting(SETTING_KEYS.transcoding_temp_directory))
      if (configuredTempDir && typeof configuredTempDir === 'string' && configuredTempDir.trim() !== '') {
        const sanitizedTemp = PathUtils.sanitizeAbsolutePath(configuredTempDir.trim())
        if (!existsSync(sanitizedTemp)) throw new Error(`Configured transcoding temporary directory does not exist: ${sanitizedTemp}`)
        const tempDirectoryStat = await fs.stat(sanitizedTemp)
        if (!tempDirectoryStat.isDirectory()) throw new Error(`Configured transcoding temporary path is not a directory: ${sanitizedTemp}`)
        tempBaseDir = sanitizedTemp
      }
      const configuredDefaultOutputMode = (await db.getSetting(SETTING_KEYS.transcoding_default_output_mode)) as 'copy' | 'quarantine-replace' | 'replace' | null
      const requestedOutputMode = options.outputMode || configuredDefaultOutputMode
      const effectiveOutputMode = TranscodeCommandFactory.resolveOutputMode(
        requestedOutputMode,
        params.encoder,
        Boolean(options.customArgs?.trim())
      )
      if (effectiveOutputMode === 'quarantine-replace' || effectiveOutputMode === 'replace') {
        const sourceVolume = (await fs.stat(inputPath)).dev
        const tempVolume = (await fs.stat(tempBaseDir)).dev
        if (sourceVolume !== tempVolume) throw new Error('Replacement transcoding requires the temporary directory to be on the same volume as the source file.')
      }
      const maximumOutputBytes = options.maxOutputBytes ?? sourceStat.size
      const available = await fs.statfs(tempBaseDir)
      const availableBytes = Number(available.bavail) * Number(available.bsize)
      const sameVolumeCopy = effectiveOutputMode === 'copy' && (await fs.stat(tempBaseDir)).dev === sourceStat.dev
      const requiredBytes = maximumOutputBytes * (sameVolumeCopy ? 2 : 1)
      if (availableBytes < requiredBytes) throw new Error(`Insufficient free space for the output ceiling and activation: ${requiredBytes} bytes required, ${availableBytes} bytes available.`)
      if (effectiveOutputMode === 'copy' && !sameVolumeCopy) {
        const destination = await fs.statfs(path.dirname(inputPath))
        if (Number(destination.bavail) * Number(destination.bsize) < maximumOutputBytes) throw new Error('Insufficient destination space for the sibling copy')
      }
      options = { ...options, maxOutputBytes: maximumOutputBytes }
      controller.signal.throwIfAborted()
      // Assign only after exclusive reservation succeeds, so cleanup never removes a collision.
      if (selection) {
        selectedExecutionDirectory = await fs.mkdtemp(path.join(tempBaseDir, '.totality_selection_'))
        tempPath = path.join(selectedExecutionDirectory, `output${outputExt}`)
      } else tempPath = await reserveTranscodeOutput(tempBaseDir, outputExt)

      getLoggingService().info('[TranscodingService]', `Starting FFmpeg transcode: ${inputPath} -> ${tempPath}`)
      let selectedExecutionReport: OptimStreamSelectedExecutionReport | undefined
      let success: boolean
      if (selection) {
        try {
          const receipt = await runOptimStreamSelectedExecution(requireOptimStreamEntry(), {
            protocolVersion: 2, operation: 'encode-selection', sourcePath: inputPath, outputPath: tempPath,
            expectedSourceKey: selection.sourceKey, selection,
          }, selectedExecutionDirectory!, { ...optimStreamProcessOptions(), signal: controller.signal, onProgress: event => onProgress?.({ percent: 0, status: 'encoding', phase: event.phase }) })
          if (receipt.error) throw new Error(receipt.error.message)
          if (receipt.report?.encoding?.status !== 'verified-output') throw new Error('OptimStream did not qualify the selected output')
          selectedExecutionReport = receipt.report
          success = true
        } catch (error) {
          if (error instanceof OptimStreamProcessUnconfirmedError) throw new OptimStreamTerminationError(error)
          throw error
        }
      } else {
        if (params.encoder !== 'copy') throw new Error('Non-copy video encoding requires an OptimStream selection receipt')
        success = await this.fullFileEncoder.encode({ binary: getMediaFileAnalyzer().getFFmpegPath()!,
          inputPath, outputPath: tempPath, template: params.ffmpegArgs ?? [], outputMode: 'reserved',
          maxOutputBytes: options.maxOutputBytes, signal: controller.signal, durationMs: timingAnalysis.durationMs, onProgress: p => {
            onProgress?.({ percent: p.percent, fps: p.fps, speed: p.speed, eta: p.eta, status: 'encoding' })
          } })
      }

      if (!success) {
        if (controller.signal.aborted) {
          onProgress?.({ percent: 0, status: 'cancelled' })
          return false
        }
        throw new Error('FFmpeg encoding failed')
      }

      onProgress?.({ percent: 100, status: 'verifying' })

      // Verify the output file exists and is not empty
      const stats = await fs.stat(tempPath)
      if (stats.size === 0) {
        throw new Error('Transcoded file is empty')
      }
      if (options.maxOutputBytes !== undefined && stats.size > options.maxOutputBytes) {
        throw new Error(`Transcoded output exceeded the configured output ceiling (${stats.size} > ${options.maxOutputBytes} bytes).`)
      }

      if (selection && stats.size >= sourceStat.size) throw new Error('Verified selection must produce an output smaller than the source')

      const outputAnalysis = await getMediaFileAnalyzer().analyzeCompleteFile(tempPath, { scanBitrate: true, detectVolume: false, signal: controller.signal })
      if (!outputAnalysis.success || !outputAnalysis.video) {
        throw new Error(`Transcoded output verification failed: ${outputAnalysis.error || 'video stream not detected'}`)
      }
      outputAnalysis.sourceFingerprint = { size: stats.size, mtimeMs: stats.mtimeMs, sha256: await sha256File(tempPath) }
      if (selection) assertSelectedExecutionOutputFingerprint(selectedExecutionReport?.encoding, outputAnalysis.sourceFingerprint)
      const playbackVerification = queuePayload?.targetProfile ? evaluatePlaybackTarget(queuePayload.targetProfile, outputAnalysis) : undefined
      if (playbackVerification && !isCompatibleWithPlaybackPolicy(options.playbackPolicy ?? 'direct-play', playbackVerification)) throw new Error('Verified output is incompatible with the approved playback policy')
      controller.signal.throwIfAborted()
      const outputStreamPolicy = { sourceAnalysis, timingAnalysis, outputAnalysis, options, params }
      if (selection) {
        // The validated engine receipt already covers strict decoding of this staged output.
        verifyCompletedOutputMetadata({ ...outputStreamPolicy, codecDecision: 'optimstream-receipt' })
      } else {
        await verifyCompletedOutputStreams({
          ...outputStreamPolicy, runner: { run: async (binary, args, signal, cwd) => { const result = await runOptimStreamMediaProcess(PathUtils.resolveExecutablePath(binary), withOptimStreamCpuBudget(args), signal, cwd); return result.stdout + result.stderr } } satisfies MeasurementProcessRunner,
          binary: getMediaFileAnalyzer().getFFmpegPath()!, outputPath: tempPath, signal: controller.signal,
        })
      }

      // Guard against size inflation for replacement modes: if transcoded result is larger than source, abort replacement
      if ((effectiveOutputMode === 'quarantine-replace' || effectiveOutputMode === 'replace') && stats.size > sourceStat.size) {
        throw new Error(`Transcoded output (${Math.round(stats.size / (1024 * 1024))} MB) is larger than original source (${Math.round(sourceStat.size / (1024 * 1024))} MB). Aborting replacement to protect storage.`)
      }
      await db.mediaRemuxJobs.update(optimizationJobId!, { status: 'verified', actualOutputBytes: stats.size, outputDurationMs: outputAnalysis.durationMs, outputAnalysis: JSON.stringify({ ...outputAnalysis, selectedExecutionReport, playbackVerification }) })

      const origExt = path.extname(inputPath)
      const origBase = path.basename(inputPath, origExt)
      const targetSamePath = path.join(path.dirname(inputPath), origBase + outputExt)

      if (effectiveOutputMode === 'replace' || effectiveOutputMode === 'quarantine-replace') {
        controller.signal.throwIfAborted()
        if (path.resolve(inputPath) !== path.resolve(targetSamePath) && existsSync(targetSamePath)) throw new Error('Activation destination already exists')
        await this.publication.verifyActivationOutput(tempPath, outputAnalysis)
        if (await sha256File(inputPath) !== sourceSha256) throw new Error('Source file changed before activation')
        commit()
        const quarantinePath = path.join(path.dirname(inputPath), `${origBase}.${effectiveOutputMode === 'replace' ? 'activation' : 'quarantine'}-${Date.now()}-${randomUUID()}${origExt}`)
        const outputStats = { ...outputAnalysis, filePath: targetSamePath }
        const journal = { mediaItemId, jobId: optimizationJobId!, inputPath, tempPath, targetPath: targetSamePath, quarantinePath, outputStats, mode: effectiveOutputMode }
        activation = { ...journal, phase: 'prepared' }
        await this.publication.writeActivationJournal(activation)
        await db.mediaRemuxJobs.update(optimizationJobId!, { quarantinePath })
        await fs.rename(inputPath, quarantinePath)
        await this.publication.writeActivationJournal({ ...journal, phase: 'source_quarantined' })
        if (await sha256File(quarantinePath) !== sourceSha256) throw new Error('Quarantined source differs from its recorded fingerprint')
        await this.publication.publishActivationOutput(tempPath, targetSamePath)
        activated = true
        const published = { ...journal, phase: 'output_activated' as const }
        const job = resolveActivationJob(published, await db.mediaRemuxJobs.getActivationCandidates(mediaItemId, inputPath, optimizationJobId!))
        await this.publication.finishForwardActivation(published, job)
      } else {
        const copyPath = path.join(path.dirname(inputPath), `${origBase} - Transcoded${outputExt}`)
        if (existsSync(copyPath)) throw new Error('Sibling-copy destination already exists')
        await this.publication.verifyActivationOutput(tempPath, outputAnalysis)
        controller.signal.throwIfAborted()
        if (await sha256File(inputPath) !== sourceSha256) throw new Error('Source file changed before activation')
        commit()
        const prepared: SiblingCopyJournal = { mediaItemId, jobId: optimizationJobId!, phase: 'prepared', inputPath, tempPath,
          stagingPath: path.join(path.dirname(inputPath), `.totality_copy_${randomUUID()}`),
          targetPath: copyPath, quarantinePath: null, mode: 'copy', outputStats: { ...outputAnalysis, filePath: copyPath } }
        await this.publication.writeActivationJournal(prepared)
        copyJournal = prepared
        const job = resolveActivationJob(prepared, await db.mediaRemuxJobs.getActivationCandidates(mediaItemId, inputPath, optimizationJobId!))
        await this.publication.finishSiblingCopy(prepared, job)
        activated = true
      }

      onProgress?.({ percent: 100, status: 'complete' })
      if (queuePayload) getLoggingService().info('[TVOptimization]', 'Episode execution completed', {
        event: 'conversion.completed',
        batchId: queuePayload.batchId,
        preflightId: queuePayload.preflightId,
        mediaItemId,

        sourceBytes: sourceStat.size,
        outputBytes: stats.size,
        encodedReductionBytes: sourceStat.size - stats.size,
      })
      return true

    } catch (error) {
      preserveUnconfirmedOutput = error instanceof OptimStreamTerminationError
      if (activation && !activated) {
        try {
          if (existsSync(activation.quarantinePath)) {
            // Once output publication may have occurred, preserve the journal for
            // fingerprint-verified forward recovery rather than moving an unknown target.
            if (!existsSync(activation.tempPath)) throw new Error('Published output requires activation recovery')
            if (existsSync(activation.targetPath)) {
              const [temp, target] = await Promise.all([fs.stat(activation.tempPath), fs.lstat(activation.targetPath)])
              if (temp.dev === target.dev && temp.ino === target.ino) throw new Error('Published output requires activation recovery')
            }
          }
          const rollback = { ...activation, phase: 'rolling_back' as const }
          const job = resolveActivationJob(rollback, await db.mediaRemuxJobs.getActivationCandidates(mediaItemId, activation.inputPath, activation.jobId, true))
          await this.publication.finishActivationRollback(rollback, job, getErrorMessage(error))
        } catch (rollbackError) {
          throw new Error(`Activation failed (${getErrorMessage(error)}) and could not restore the original (${getErrorMessage(rollbackError)}); the recorded journal requires recovery`)
        }
      }
      const msg = error instanceof TranscodeError && error.stderr
        ? `${error.message}: ${error.stderr.slice(-4000).trim()}`
        : error instanceof Error ? error.message : String(error)
      getLoggingService().error('[TranscodingService]', `Transcode failed for item ${mediaItemId}:`, msg)
      const failedQueuePayload = (options as TranscodeOptions & { queuePayload?: QueuedTranscodePayload }).queuePayload
      if (failedQueuePayload) getLoggingService().error('[TVOptimization]', 'Episode execution failed', {
        event: 'conversion.failed',
        batchId: failedQueuePayload.batchId,
        preflightId: failedQueuePayload.preflightId,
        mediaItemId,

        reason: msg,
      })
      if (optimizationJobId !== null && !activated && !activation && !copyJournal) await db.mediaRemuxJobs.update(optimizationJobId, { status: 'failed', error: msg })

      onProgress?.({ percent: 0, status: 'failed', error: msg })
      if (controller.signal.aborted && !preserveUnconfirmedOutput) return false
      throw error
    } finally {
      try {
        if (tempPath && !activated && !preserveUnconfirmedOutput && !await db.getSetting(publicationJournalKey(mediaItemId))) await fs.rm(tempPath, { force: true })
        if (selectedExecutionDirectory && !preserveUnconfirmedOutput && !await db.getSetting(publicationJournalKey(mediaItemId))) await fs.rm(selectedExecutionDirectory, { recursive: true, force: true })
      } finally {
        this.activeJobs.delete(mediaItemId)
      }
    }
  }

  private assertReviewDiscardable(preflightId: string): void {
    assertOptimizationArtifactsAvailable()
    if (this.activePreflights > 0) throw new Error('Cannot discard a review while preflight is running')
    if (getTaskQueueService().getTasks().some(task => {
      const options = task.options as { preflightId?: string; queuePayload?: QueuedTranscodePayload } | undefined
      return options?.preflightId === preflightId || options?.queuePayload?.preflightId === preflightId
    })) throw new Error('Cannot discard a review with queued or running optimization jobs')
  }

  async discardShowPreflight(preflightId: string): Promise<void> {
    this.assertReviewDiscardable(preflightId)
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    this.assertReviewDiscardable(preflightId)
    if (!raw) return
    this.parseSavedReview(raw, preflightId)
    await getDatabase().deleteSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    getLoggingService().info('[TVOptimization]', `Preflight discarded: preflight=${preflightId}`)
  }

  /** Startup recovery runs after the task queue is restored and before
   * background preflights or external endpoints can admit new work. */
  private preflightFingerprint(result: ShowTranscodePreflight): string {
    return createHash('sha256').update(JSON.stringify(result.episodes)).digest('hex')
  }

  /** Select only a recommendation issued for this exact episode by OptimStream.
   * Changing a selection invalidates any previous batch approval. */
  /** Render one explicitly requested comparable audit-window example. This
   * never changes the selected recommendation or a review's approval. */
  async openOptimStreamPreview(preflightId: string, mediaItemId: number, candidateKey: string, sampleIndex: number): Promise<void> {
    assertOptimizationArtifactsAvailable()
    if (this.activePreflights > 0 || this.activeJobs.size > 0)
      throw new Error('Wait for current media optimization before rendering a preview')
    this.activePreflights++
    try {
      const saved = await this.requireSavedReview(preflightId)
      const report = saved.result.episodes.find(episode => episode.mediaItemId === mediaItemId)?.optimStreamDiscovery
      if (!report) throw new Error('Saved OptimStream review no longer exists')
      const { selection } = resolveOptimStreamPreviewSelection(report,candidateKey,sampleIndex)
      const item = await this.assertAuthorizedItem(mediaItemId)
      if (!matchesOptimizationScope(item,saved.request)) throw new Error('Media item no longer belongs to the reviewed optimization scope')
      const sourcePath = PathUtils.sanitizeAbsolutePath(item.file_path!)
      await resolveFilesystemIdentity(sourcePath,{expectedSourceKey:selection.sourceKey})
        const directory = path.join(optimStreamDataDirectory(app.getPath('userData')), 'reviews', preflightId, 'previews')
      const root = path.dirname(directory)
      await fs.mkdir(root,{recursive:true})
      if (!(await fs.lstat(root)).isDirectory()) throw new Error('Preview root is not an ordinary directory')
      await fs.mkdir(directory,{recursive:true})
      if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('Review preview root cannot be a symbolic link')
      const artifactKey = createHash('sha256').update(JSON.stringify([selection,sampleIndex])).digest('hex')
      const outputPath = path.join(directory,`preview-${artifactKey}.${selection.outputContainer}`)
      const receiptPath = path.join(directory,`preview-${artifactKey}.json`)
      const timeoutSeconds = APP_CONFIG.transcoding.optimStreamSearchTimeoutSeconds
      const request: OptimStreamSelectedPreviewRequest = {
        protocolVersion:2,operation:'preview-selection',sourcePath,outputPath,expectedSourceKey:selection.sourceKey,
        selection,sampleIndex,timeoutSeconds,
      }
      // The artifact's own receipt is not measured or executable evidence.
      // Repeat openings reuse only exact verified bytes; never overwrite or
      // silently regenerate a changed/incomplete artifact.
      const statOrAbsent = (file: string) => fs.lstat(file).catch(error => {
        if (error?.code==='ENOENT') return undefined
        throw error
      })
      const [outputStat,receiptStat] = await Promise.all([statOrAbsent(outputPath),statOrAbsent(receiptPath)])
      let previewReport: unknown
      if (outputStat || receiptStat) {
        if (!outputStat?.isFile() || !receiptStat?.isFile()) throw new Error('Incomplete or invalid preview artifact; discard the review to clear it')
        previewReport=JSON.parse(await fs.readFile(receiptPath,'utf8'))
      } else {
        const executable=requireOptimStreamEntry()
        const scratch=await createOptimStreamScratch({candidateRoots:[app.getPath('userData'),directory]})
        let terminationUnconfirmed=false
        try {
          const result=await this.optimizationDeviceScheduler.run(undefined,undefined,
            ()=>runOptimStreamSelectedPreview(executable,request,scratch,optimStreamProcessOptions()))
          if(result.error) throw new Error(result.error.message)
          previewReport=result.report
        } catch(error) {
          terminationUnconfirmed=error instanceof OptimStreamProcessUnconfirmedError
          if(terminationUnconfirmed) throw new OptimStreamTerminationError(error)
          throw error
        } finally {
          if(!terminationUnconfirmed) await cleanOptimStreamScratch(scratch)
        }
      }
      if(!validOptimStreamPreviewReport(previewReport,request))
        throw new Error('Preview receipt differs from the saved recommendation or audit window')
      const actual=await fs.lstat(outputPath)
      const hasher=new OperationFileHasher(sha256File,APP_CONFIG.transcoding.maxConcurrentFileHashReads)
      if(!actual.isFile()||actual.size!==previewReport.preview.outputBytes||
          await hasher.hashStable(outputPath,fileIdentity(actual))!==previewReport.preview.sha256)
        throw new Error('Preview bytes differ from the confirmed receipt')
      await resolveFilesystemIdentity(sourcePath,{expectedSourceKey:selection.sourceKey})
      if(!receiptStat) await fs.writeFile(receiptPath,JSON.stringify(previewReport),{flag:'wx',mode:0o600})
      getLoggingService().info('[TVOptimization]',`Preview audit window ${sampleIndex+1}: ${previewReport.preview.encodingDurationMs} ms encoding; presentation only`)
      const error=await shell.openPath(outputPath)
      if(error) throw new Error(error)
    } finally {
      this.activePreflights--
    }
  }

  async selectOptimStreamRecommendation(preflightId: string, mediaItemId: number, candidateKey: string): Promise<ShowTranscodePreflight> {
    const saved = await this.requireSavedReview(preflightId)
    if (saved.result.queuedAt) throw new Error('A queued review cannot be modified')
    const episode = saved.result.episodes.find(plan => plan.mediaItemId === mediaItemId)
    const report = episode?.optimStreamDiscovery
    const recommendation = report?.recommendations.find(row => row.candidateKey === candidateKey)
    const selection = recommendation?.selectionReceipt ?? report?.selectionReceipts?.find(row => row.candidateKey === candidateKey)
    if (!episode || !report || !recommendation || !selection ||
        selection.sourceKey !== report.sourceIdentity.key || selection.candidateKey !== candidateKey ||
        typeof selection.commandFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(selection.commandFingerprint) ||
        !(selection.streamSelection === undefined && episode.options?.streamSelection === undefined || sameOptimStreamReviewSelection(selection.streamSelection, episode.options?.streamSelection)) ||
        !sameOptimStreamReviewSelection(selection.audioConversions ?? [], episode.options?.audioConversions ?? []) ||
        !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(selection.qualification))
      throw new Error('Select a qualified recommendation from the saved source review')
    const item = await this.assertAuthorizedItem(mediaItemId)
    if (!matchesOptimizationScope(item, saved.request))
      throw new Error('Media item no longer belongs to the reviewed optimization scope')
    await resolveFilesystemIdentity(PathUtils.sanitizeAbsolutePath(item.file_path!), { expectedSourceKey: selection.sourceKey })
    const result=applyOptimStreamReviewSelection(saved.result,mediaItemId,selection)
    if (result === saved.result) return result
    getDatabase().compareAndSetOptimizationReview({ key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`,
      expected: JSON.stringify(saved), value: JSON.stringify({ ...saved, result }) })
    return result
  }

  async approveShowTranscode(preflightId: string): Promise<ShowTranscodePreflight> {
    assertOptimizationArtifactsAvailable()
    let preflight = await this.requireSavedReview(preflightId)
    assertOptimizationArtifactsAvailable()
    const expected = JSON.stringify(preflight)
    const approved = { ...preflight.result, userApproved: true, approvedAt: new Date().toISOString(), approvalFingerprint: this.preflightFingerprint(preflight.result) }
    getLoggingService().info('[TVOptimization]', `Preflight approved: preflight=${preflightId}, batch=${approved.batchId}`)
    getDatabase().compareAndSetOptimizationReview({ key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`, expected, value: JSON.stringify({ ...preflight, result: approved }) })
    return approved
  }

  async listShowQuarantine(seriesTitle: string, sourceId: string, seriesIdentityKey: string, libraryId: string): Promise<QuarantinedShowFile[]> {
    const episodes = await getDatabase().tvShows.getEpisodes(seriesTitle, sourceId, seriesIdentityKey, libraryId)
    const files: QuarantinedShowFile[] = []
    const jobs = await getDatabase().mediaRemuxJobs.getQuarantines(episodes.map(episode => episode.id).filter((id): id is number => id !== undefined))
    const directoryCache = new Map<string, import('fs').Dirent[]>()
    for (const episode of episodes) {
      if (!episode.id || !episode.file_path) continue
      const extension = path.extname(episode.file_path)
      const base = path.basename(episode.file_path, extension)
      const directory = path.dirname(episode.file_path)
      let entries = directoryCache.get(directory)
      if (!entries) {
        try {
          entries = await fs.readdir(directory, { withFileTypes: true })
          directoryCache.set(directory, entries)
        } catch (error) {
          throw new Error(`Cannot inspect quarantine directory ${directory}: ${getErrorMessage(error)}`)
        }
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.startsWith(`${base}.quarantine-`) || !/\.quarantine-\d+(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.[^.]+$/i.test(entry.name)) continue
        const quarantinePath = path.join(directory, entry.name)
        const stat = await fs.lstat(quarantinePath)
        if (!stat.isFile()) throw new Error(`Quarantine path is not an ordinary file: ${quarantinePath}`)
        const owners = jobs.filter(job => job.quarantinePath && path.relative(job.quarantinePath, quarantinePath) === '')
        const owned = owners.length === 1 && owners[0].mediaItemId === episode.id && owners[0].status === 'promoted'
        files.push({ mediaItemId: episode.id, label: formatMediaDisplayName(episode, seriesTitle), path: quarantinePath, size: stat.size, modifiedAt: new Date(stat.mtimeMs).toISOString(), owned })
      }
    }
    return files
  }

  async purgeShowQuarantine(seriesTitle: string, sourceId: string, seriesIdentityKey: string, libraryId: string, confirmed: QuarantinePurgeSelection[]): Promise<{ purged: number }> {
    return getSourceManager().withExclusiveSourceOperation(sourceId, async () => {
      assertOptimizationArtifactsAvailable()
      if (this.activeJobs.size > 0 || this.activePreflights > 0 || getTaskQueueService().getTasks().some(task =>
        task.type === TaskType.Transcode || task.type === 'optimization-preflight')) {
        throw new Error('Finish or cancel active optimization work before deleting original backups')
      }
      const releaseCleanup = beginOptimizationArtifactCleanup()
      try {
        const db = getDatabase()
        const files = await this.listShowQuarantine(seriesTitle, sourceId, seriesIdentityKey, libraryId)
        const selectionKey = (file: QuarantinePurgeSelection) => JSON.stringify([file.mediaItemId, file.path, file.size, file.modifiedAt])
        const expected = confirmed.map(selectionKey).sort()
        const actual = files.map(selectionKey).sort()
        if (expected.length === 0 || expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
          throw new Error('Original backup selection changed; refresh and confirm the current backups before deletion')
        }
        const journals = Object.entries(await db.getSettingsByPrefix(PUBLICATION_JOURNAL_PREFIX))
          .map(([key, value]) => parsePublicationJournal(key, value as string))
        const jobs = await db.mediaRemuxJobs.getQuarantines([...new Set(files.map(file => file.mediaItemId))])
        const hasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.maxConcurrentFileHashReads)
        const verified: Array<{ file: QuarantinedShowFile; backup: Stats; currentPath: string; current: Stats }> = []
        // Verify the entire batch before deleting any original. A historical
        // backup may belong to an older promoted job; the current replacement
        // must still match a promoted output for the same media item.
        for (const file of files) {
          const owners = jobs.filter(job => job.quarantinePath && path.relative(job.quarantinePath, file.path) === '')
          const owner = owners[0]
          if (!file.owned || owners.length !== 1 || owner.mediaItemId !== file.mediaItemId || owner.status !== 'promoted') {
            throw new Error(`Cannot purge ${file.path}; no unique promoted optimization job owns this backup. Review it separately.`)
          }
          if (journals.some(journal => journal.mediaItemId === file.mediaItemId || (journal.quarantinePath !== null && path.relative(journal.quarantinePath, file.path) === ''))) {
            throw new Error(`Cannot purge ${file.path}; an unresolved activation journal protects this media item`)
          }
          if (verified.some(entry => path.relative(entry.file.path, file.path) === '')) throw new Error(`Ambiguous quarantine file identity: ${file.path}`)
          const item = await this.assertAuthorizedItem(file.mediaItemId)
          if (item.source_id !== sourceId || item.library_id !== libraryId || item.series_identity_key !== seriesIdentityKey || !item.file_path ||
              path.relative(path.dirname(item.file_path), path.dirname(file.path)) !== '' || path.relative(item.file_path, file.path) === '') {
            throw new Error(`Cannot purge ${file.path}; media item no longer matches the requested show and backup location`)
          }
          const backup = await fs.lstat(file.path)
          if (!backup.isFile() || backup.size !== owner.sourceSize || await hasher.hashStable(file.path, fileIdentity(backup)) !== owner.sourceSha256) {
            throw new Error(`Cannot purge ${file.path}; backup differs from its recorded source fingerprint`)
          }
          const current = await fs.lstat(item.file_path)
          if (!current.isFile()) throw new Error(`Current replacement is not an ordinary file: ${item.file_path}`)
          const currentHash = await hasher.hashStable(item.file_path, fileIdentity(current))
          const currentVerified = jobs.some(job => {
            if (job.mediaItemId !== file.mediaItemId || job.status !== 'promoted' || !job.outputAnalysis) return false
            const output = JSON.parse(job.outputAnalysis) as FileAnalysisResult
            return output.success && path.relative(output.filePath, item.file_path!) === '' &&
              output.sourceFingerprint?.size === current.size && output.sourceFingerprint.sha256 === currentHash
          })
          if (!currentVerified) throw new Error(`Cannot purge ${file.path}; current replacement differs from verified optimization output`)
          verified.push({ file, backup, currentPath: item.file_path, current })
        }
        let purged = 0
        for (const { file, backup, currentPath, current } of verified) {
          const [backupNow, currentNow] = await Promise.all([fs.lstat(file.path), fs.lstat(currentPath)])
          if (!backupNow.isFile() || !currentNow.isFile() || !matchesFileIdentity(backup, backupNow) || !matchesFileIdentity(current, currentNow)) {
            throw new Error(`Original or replacement changed during purge; ${purged} backup(s) already deleted`)
          }
          await fs.unlink(file.path)
          purged++
        }
        return { purged }
      } finally {
        releaseCleanup()
      }
    })
  }


}

let transcodingInstance: TranscodingService | null = null
export function getTranscodingService(): TranscodingService {
  if (!transcodingInstance) {
    transcodingInstance = new TranscodingService(getEncoderCapabilityService())
  }
  return transcodingInstance
}

export function resetTranscodingServiceForTesting(): void {
  getEncoderCapabilityService().invalidate()
  transcodingInstance = null
}
