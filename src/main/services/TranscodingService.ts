import { assertOptimizationArtifactsAvailable, beginOptimizationArtifactCleanup, isOptimizationArtifactCleanupInProgress } from './transcoding/OptimizationArtifactGate'

import { OptimStreamTerminationError } from './transcoding/OptimStreamMediaProcess'
import { runOptimStreamVerification, runOptimStreamReview, runOptimStreamDiscovery, runOptimStreamSelectedExecution, OptimStreamProcessUnconfirmedError } from './transcoding/OptimStreamVerificationProcess.mjs'
import { FfmpegFullFileEncoder, TranscodeError, type FullFileEncoder } from './transcoding/FullFileEncoder'
export { TranscodeError } from './transcoding/FullFileEncoder'
import { assessOptimizationMetricBasis } from './OptimizationMetricBasis'
import { ensureOptimStreamWindowsAffinity } from './transcoding/FfmpegCpuBudget'
import * as fs from 'fs/promises'
import { existsSync } from 'fs'
import { app } from 'electron'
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
import { assertGrainPolicySource, grainPolicy, grainReferenceFilter, supportsGrainPolicyEncoder } from './transcoding/GrainPolicy'
import type { TranscodeOptions } from './transcoding/types'
import { validateHdrTranscode } from './transcoding/HdrTranscodingPolicy'
import { verifyCompletedOutputMetadata, verifyCompletedOutputStreams, verifyPlannedVideo } from './transcoding/VerifyPlannedStreams'
import { ENCODER_PROBES, getHardwareEncoder, type TranscodingCapabilities } from './TranscodingCapabilities'
import type { FileAnalysisResult } from './MediaFileAnalyzer'
import type { StreamSelectionPolicy } from './transcoding/StreamSelectionPlan'
import { buildStreamSelectionPlan, getPlannedAudioStreams, type PlannedAudioStream } from './transcoding/StreamSelectionPlan'
import { MediaPathAuthorization } from './MediaPathAuthorization'
import { TaskType, MediaItem } from '@main/types/database'
import type { QueuedTask } from '@main/types/taskQueue'
import { getStatsCacheService } from './StatsCacheService'
import { getQualityAnalyzer } from './QualityAnalyzer'
import { OptimizationCandidateService, type OptimizationCandidateReason } from './OptimizationCandidateService'
import { assertLiveOptimizationEncoderPolicy } from '../../shared/optimizationEncoderPolicies'
import { matchesOptimizationScope, resolveOptimizationScope, validateOptimizationScope } from './transcoding/OptimizationMediaScope'
import type { MediaSourceTier } from './transcoding/TrashSourceClassifier'
import { buildCandidateLadder, buildJointComparisonLadder, buildMeasuredSearchCatalogue, isOptimStreamCatalogueCoordinate, buildOptimStreamControlCatalogue, createOptimStreamControlVerification, countResolvedOptimizationCoordinates, candidateDeviceKey, candidateEncodingKey, summarizeMeasuredOptimizationQualityChoices, selectMeasuredCandidate, rankAlternativeMeasuredFinalists, configuredOptimStreamComputeValue, optimStreamEconomicSearch, optimStreamGrainRankingBasis, MeasuredQualityError, MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION, SHOW_PREFLIGHT_SETTING_PREFIX, MEASUREMENT_SETTING_PREFIX, scopedCalibrationEntries, eligibleCalibrationSeeds, inBudgetOptimStreamChoices, type CalibrationPriorApplicability, type CachedMeasurement, type CandidateEncodingParameters, type OptimizationQualityProfile, type OptimizationCalibrationEntry, type EncoderRateLimits } from './MeasuredOptimizationPolicy'
import { mergeOptimizationCalibrationProfile, readOptimizationCalibrationProfile, writeOptimizationCalibrationProfile } from './OptimizationCalibrationProfile'
import { buildTargetTranscodePlan } from './transcoding/TargetTranscodePlan'
import type { OptimStreamSizeLowerBound } from './OptimStreamObjective'
import type { MeasuredCandidate, MeasuredCandidateSample, OptimizationQualityChoice } from './MeasuredOptimizationPolicy'
import { isOptimizationSearchComplete, MeasuredSearchIncompleteError } from './OptimizationStoppingDecision'
import { CandidateMeasurementError, isSampledSavingsImpossible, planMeasuredSampleWindows, ChildProcessMeasurementRunner, MeasuredOptimizationService, createMeasurementReferenceCache, FullOutputQualityRegressionError, type MeasurementSourcePreparation, type OutputQualityVerificationRequest } from './MeasuredOptimizationService'
import { getErrorMessage } from '@main/services/utils/errorUtils'
import { evaluatePlaybackTarget, getPlaybackTargetContainers, recommendPlaybackTargetContainer, type PlaybackTargetEvaluation, type PlaybackTargetProfile } from '@main/types/playbackTarget'
import { getTaskQueueService } from './TaskQueueService'
import { getSourceManager } from './SourceManager'
import { buildOptimizationSavingsBreakdown, calculateBitrateSavingsBytes, projectMeasuredOutputBytes, projectMeasuredSavingsBytes, sumMeasuredStreamBytes, type OptimizationSavingsCoverage, type OptimizationSavingsOperation } from './OptimizationSavingsService'
import { normalizeAudioCodec, normalizeVideoCodec } from './MediaNormalizer'
import { DEFAULT_OPTIMIZATION_VIDEO_CODEC, getOptimizationVideoCodec, isSameVideoCodec, assertVideoCodecConversion, type OptimizationVideoCodec } from './transcoding/OptimizationCodecPolicy'
import { optimStreamDataDirectory } from './transcoding/OptimStreamDataDirectory.mjs'
import { createOptimStreamScratch, cleanOptimStreamScratch } from './transcoding/OptimStreamScratch.mjs'
import { createCanonicalOptimStreamObservationStore, optimStreamWarmSource } from './transcoding/OptimStreamObservationStore'
import { resolveFilesystemIdentity } from './utils/FilesystemIdentity.mjs'
import { hashOptimStreamSourceIdentity, sameOptimStreamSourceStat, optimStreamMeasurementScope, optimStreamCommandFingerprint } from './transcoding/OptimStreamSourceIdentity.mjs'
import { sha256File } from './utils/FileHash.mjs'
import { isMeasuredSoftwareEncoder, measuredOptimizationEncoderSpec, verifiedOptimizationDevices, getSoftwareSourceRateLimitKbps } from './transcoding/OptimizationEncoderPolicy'
import { ValidatedFileAnalysisCache } from './transcoding/ValidatedFileAnalysisCache'
import { OperationFileHasher } from './transcoding/OperationFileHasher'
import { assertCurrentMeasurementCacheEvidence, hasQualifiedCachedCandidate } from './transcoding/MeasuredCacheEvidence'
import { fileIdentity, matchesFileIdentity } from './utils/FileIdentity'
import { validatePersistedFileAnalysis } from './utils/PersistedFileAnalysis'
import { collectProtectedSampleKeys, pruneAbandonedCalibrationSamples, pruneMeasuredSampleCache } from './transcoding/MeasuredSampleCacheRetention'
import { aggregateShowOptimizationMetrics } from './ShowOptimizationMetricsService'
import { SETTING_KEYS, BACKGROUND_PREFLIGHT_SETTING_PREFIX, PREFLIGHT_CHECKPOINT_SETTING_PREFIX, CALIBRATION_CHECKPOINT_SETTING_PREFIX } from '@shared/settingKeys'
import { resolveActivationJob, parsePublicationJournal, PUBLICATION_JOURNAL_PREFIX, publicationJournalKey, type ActivationJournal, type SiblingCopyJournal } from './transcoding/ActivationJournal'
import { MediaPublicationService } from './transcoding/MediaPublicationService'
import { reserveTranscodeOutput } from './transcoding/reserveTranscodeOutput'
import { createCandidatePacketCollisionObserver } from './CandidatePacketCollisionObserver'
import { createOptimizationEngine, createOptimizationDeviceScheduler } from './OptimizationEngine'
import { independentValidationPlan, isAbortFrom, createOptimizationTimeBudget, FINALIST_VALIDATION_POSITIONS, FINALIST_VALIDATION_WINDOW_SECONDS, createIndependentFinalistPanel } from './OptimizationFinalistValidation.mjs'
import { isOptimizationReviewQueueable } from '@shared/optimizationReviewEligibility'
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
  samplePaths?: string[]
  sampleRepresentativeMediaItemId?: number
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
  measuredCandidate?: MeasuredCandidate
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
  remeasure?: boolean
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

function getPreflightSamplingProfileKey(episode: MediaItem, options: TranscodeOptions, analysis?: FileAnalysisResult): string | undefined {
  // Grain content varies within technical cohorts. Qualify each transformed source.
  if (grainPolicy(options) === 'remove') return undefined
  const video = analysis?.video
  const seasonNumber = episode.season_number
  const codec = video?.codec ?? episode.video_codec
  const width = video?.width ?? episode.width
  const height = video?.height ?? episode.height
  const bitDepth = video?.bitDepth ?? episode.color_bit_depth
  const frameRate = video?.frameRate ?? episode.video_frame_rate
  const colorSpace = video?.colorSpace ?? episode.color_space
  const rawHdrFormat = video?.hdrFormat ?? episode.hdr_format
  const normalizedHdrFormat = rawHdrFormat?.trim().toLowerCase()
  const knownSdrTransfer = ['bt709', 'smpte170m', 'gamma22', 'gamma28'].includes(video?.colorTransfer?.toLowerCase() ?? '')
  const hdrFormat = normalizedHdrFormat && ['none', 'sdr'].includes(normalizedHdrFormat)
    ? 'sdr'
    : normalizedHdrFormat ?? (colorSpace?.toLowerCase().includes('bt709') || knownSdrTransfer ? 'sdr' : undefined)
  const container = analysis?.container ?? episode.container
  if (!Number.isInteger(seasonNumber) || !codec?.trim() || !width || width <= 0 || !height || height <= 0 || !bitDepth || bitDepth <= 0 || !frameRate || frameRate <= 0 || !hdrFormat || !container?.trim()) return undefined

  const normalizedContainer = container.split(',')[0].trim().toLowerCase()
  const containerFamily = normalizedContainer === 'mkv' || normalizedContainer === 'matroska' ? 'matroska'
    : normalizedContainer === 'm4v' || normalizedContainer === 'mov' || normalizedContainer === 'mp4' ? 'mp4'
      : normalizedContainer
  return JSON.stringify([
    seasonNumber,
    normalizeVideoCodec(codec),
    (video?.profile ?? episode.video_profile ?? '').toLowerCase(),
    video?.level ?? episode.video_level ?? null,
    width,
    height,
    bitDepth,
    Math.round(frameRate * 100) / 100,
    hdrFormat,
    (colorSpace ?? '').toLowerCase(),
    containerFamily,
    options.targetCodec,
    options.encoderPolicy,
    options.gpuId ?? null,
    options.targetConversion && {
      width: options.targetConversion.width,
      height: options.targetConversion.height,
      bitDepth: options.targetConversion.bitDepth,
      hdrFormat: options.targetConversion.hdrFormat,
      videoFilter: options.targetConversion.videoFilter,
    },
  ])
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

function buildAudioConversions(analysis: FileAnalysisResult, options: TranscodeOptions): NonNullable<TranscodeOptions['audioConversions']> {
  if (!options.targetAudioCodec) return []
  const codec = options.targetAudioCodec
  const selected = new Set(buildStreamSelectionPlan(analysis, options).audioStreamIndexes)
  return analysis.audioTracks.flatMap(track => {
    const protectedTrack = track.hasObjectAudio || track.isCommentary || track.isAudioDescription || track.isAccessibility
    if (!selected.has(track.index) || protectedTrack || normalizeAudioCodec(track.codec, track.profile) === normalizeAudioCodec(codec)) return []
    const bitrateKbps = track.channels >= 6 ? APP_CONFIG.transcoding.audioSurroundTargetBitrateKbps : APP_CONFIG.transcoding.audioStereoTargetBitrateKbps
    return [{ sourceIndex: track.index, codec, bitrateKbps }]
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

export type { OptimizationQualityChoice } from './MeasuredOptimizationPolicy'

function getVideoTransformation(options: TranscodeOptions) {
  if (grainPolicy(options) === 'remove') return { grainPolicy: 'remove', videoFilter: grainReferenceFilter(options) }
  const plan = options.targetConversion
  return plan && {
    width: plan.width,
    height: plan.height,
    bitDepth: plan.bitDepth,
    profile: plan.profile,
    level: plan.level,
    hdrFormat: plan.hdrFormat,
    videoFilter: plan.videoFilter,
    inputArgs: plan.inputArgs,
    maximumVideoBitrate: plan.maximumVideoBitrate,
  }
}

function plannedNonVideoBytesPerSecond(analysis: FileAnalysisResult, options: TranscodeOptions): number {
  const plan = buildStreamSelectionPlan(analysis, options)
  const conversions = options.targetConversion?.audio ?? options.audioConversions ?? []
  const durationSeconds = analysis.durationMs! / 1000
  const totalBytes = [...plan.audioStreamIndexes, ...plan.subtitleStreamIndexes].reduce((total, index) => {
    const conversion = conversions.find(track => track.sourceIndex === index)
    const bytes = conversion?.bitrateKbps !== undefined
      ? conversion.bitrateKbps * 1000 * durationSeconds / 8
      : analysis.streamBytes?.[index]
    if (bytes === undefined) throw new Error(`Measured stream byte accounting is required for retained stream ${index}`)
    return total + bytes
  }, 0)
  return totalBytes / durationSeconds
}

export function getOptimizationQualityChoices(
  sourceSize: number,
  sourceDurationSeconds: number,
  nonVideoBytesPerSecond: number,
  cachedMeasurement?: CachedMeasurement,
  searchedProfile?: OptimizationQualityProfile,
): OptimizationQualityChoice[] {
  if (!cachedMeasurement) return []
  return summarizeMeasuredOptimizationQualityChoices({
    candidates: cachedMeasurement.candidates,
    complete: cachedMeasurement.complete && searchedProfile !== undefined,
    sourceSize, sourceDurationSeconds, nonVideoBytesPerSecond, searchedProfile,
  })
}

export interface ShowTranscodePreflight {
  measurementVersion?: number
  searchVersion?: number
  /** Read historical reports; new aggregate reviews do not assert one model across episodes. */
  measurementModel?: string
  preflightId: string
  batchId: string
  createdAt?: string
  seriesTitle: string
  episodeCount: number
  compatible: boolean
  capabilityFingerprint?: string
  /** Identifies the calibration snapshot consumed by this preflight. */
  calibrationFingerprint?: string
  userApproved?: boolean
  approvedAt?: string
  approvalFingerprint?: string
  sampleGroupApprovalFingerprints?: Record<string, string>
  approvedSampleGroupIds?: string[]
  episodes: Array<{
    mediaItemId: number
    label: string
    compatible: boolean
    reason?: string
    hdrFormat: string
    sourceSize: number
    sourceMtimeMs: number
    operations: PlannedOptimizationOperation[]
    decisionStatus?: 'actionable' | 'already_optimized' | 'sample_required' | 'insufficient_evidence' | 'incompatible' | 'quality_threshold_unmet' | 'no_positive_savings' | 'no_savings' | 'measurement_failed'
    evidenceStatus?: 'measured' | 'estimated' | 'insufficient'
    savingsCoverage?: OptimizationSavingsCoverage
    confidence?: 'high' | 'medium' | 'low' | 'none'
    estimatedSavingsBytes?: number | null
    qualityChoices?: OptimizationQualityChoice[]
    savingsBasis?: string
    sourceTier?: MediaSourceTier
    adviceReason?: string
    targetCompatibility?: PlaybackTargetEvaluation
    measuredParameters?: Pick<TranscodingParams, 'encoder' | 'crf' | 'preset'> & Pick<TranscodeOptions, 'gpuId' | 'measuredRateControlMode' | 'measuredBitDepth' | 'measuredEncoderControl'>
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
    samplingRole?: 'measured' | 'projected'
    samplingGroupKey?: string
    sampleRepresentativeMediaItemId?: number
    sampleRepresentativeLabel?: string
    samplePaths?: string[]
    sampleHashes?: string[]
    changes?: string[]
  }>
  estimatedSavingsBytes?: number | null
  savingsCoverage?: OptimizationSavingsCoverage
  savingsBasis?: 'sample_based_projection' | 'mixed_sample_projection' | 'representative_sample_projection' | 'mixed_representative_sample_projection' | 'planned_operations'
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
  private measuredOptimizationService = new MeasuredOptimizationService({
    async getFFmpegPath() {
      const analyzer = getMediaFileAnalyzer()
      if (!await analyzer.isFFmpegAvailable()) throw new Error('FFmpeg is unavailable for measured optimization')
      return analyzer.getFFmpegPath()
    },
    log: {
      debug: (...args) => getLoggingService().debug(...args),
      info: (...args) => getLoggingService().info(...args),
      error: (...args) => getLoggingService().error(...args),
    },
  })
  private readonly optimizationDeviceScheduler = createOptimizationDeviceScheduler()
  private optimizationCandidateService = new OptimizationCandidateService()
  private activePreflights = 0
  private sampleCacheLastPrunedAt = 0
  private sampleCachePrunePromise: Promise<void> | null = null
  private readonly sampleCacheUsers = new Map<string, number>()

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
      const technicalProfile = item.type === 'movie' || !hasBitrate ? undefined : getPreflightSamplingProfileKey(item, { ...request.options, targetCodec })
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
      const hasBitrate = Number.isFinite(first.video_bitrate_kbps) && first.video_bitrate_kbps! > 0
      const technicalProfileKey = first.type === 'movie' || !hasBitrate
        ? undefined
        : getPreflightSamplingProfileKey(first, { ...request.options, targetCodec: targetCodec ?? request.options.targetCodec ?? 'hevc' })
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

  /** At most once per day, prune old completed or orphaned sample artifacts.
   * Cached files referenced by reviews or active work must remain available.
   */
  async pruneMeasuredSamples(failOnError = false): Promise<void> {
    const isBusy = () => isOptimizationArtifactCleanupInProgress() || this.activePreflights > 0 || this.activeJobs.size > 0 ||
      getTaskQueueService().getTasks().some(task => task.type === 'optimization-calibration' || task.type === 'optimization-preflight' || task.type === TaskType.Transcode)
    if (isBusy()) return
    if (Date.now() - this.sampleCacheLastPrunedAt < APP_CONFIG.transcoding.measuredSampleCache.pruneIntervalMs) return
    if (this.sampleCachePrunePromise) return this.sampleCachePrunePromise
    const prune = (async () => {
      const db = getDatabase()
      const root = path.join(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples', 'cache')
      const [records, reviews, checkpoints] = await Promise.all([
        db.getSettingsByPrefix(MEASUREMENT_SETTING_PREFIX),
        db.getSettingsByPrefix(SHOW_PREFLIGHT_SETTING_PREFIX),
        db.getSettingsByPrefix(PREFLIGHT_CHECKPOINT_SETTING_PREFIX),
      ])
      const queuedSamples = getTaskQueueService().getTasks().flatMap(task =>
        (task.options as TranscodeOptions & { queuePayload?: QueuedTranscodePayload } | undefined)?.queuePayload?.samplePaths ?? [])
      const protectedKeys = collectProtectedSampleKeys(root, reviews, checkpoints, queuedSamples)
      const removed = await pruneMeasuredSampleCache({
        root, records, protectedKeys,
        settingPrefix: MEASUREMENT_SETTING_PREFIX,
        deleteRecord: async key => { await db.deleteSetting(key) },
        isActive: key => isBusy() || (this.sampleCacheUsers.get(key) ?? 0) > 0,
      })
      const abandoned = await pruneAbandonedCalibrationSamples(path.dirname(root), isBusy)
      if (abandoned.removed) getLoggingService().info('[TVOptimization]', `Pruned ${abandoned.removed} abandoned calibration directories (${abandoned.reclaimedBytes} bytes)`)
      if (!isBusy()) this.sampleCacheLastPrunedAt = Date.now()
      if (removed.removed) getLoggingService().info('[TVOptimization]', `Pruned ${removed.removed} unused sample-cache entries (${removed.reclaimedBytes} bytes)`)
    })().catch(error => {
      getLoggingService().warn('[TVOptimization]', `Sample-cache retention deferred: ${getErrorMessage(error)}`)
      if (failOnError) throw error
    }).finally(() => {
      this.sampleCachePrunePromise = null
    })
    this.sampleCachePrunePromise = prune
    return this.sampleCachePrunePromise
  }

  private transientSampleDirectory(preflightId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(preflightId) || preflightId.toLowerCase() === 'cache') throw new Error('Invalid preflight sample directory')
    return path.resolve(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples', preflightId)
  }

  async cleanupMeasuredSamples(): Promise<void> {
    assertOptimizationArtifactsAvailable()
    if (this.activePreflights > 0 || this.activeJobs.size > 0) throw new Error('Optimization artifacts cannot be cleaned while an optimization review or execution is running')
    const activeOptimizationTask = getTaskQueueService().getTasks().find(task => task.type === 'optimization-preflight' || task.type === 'optimization-calibration' || task.type === TaskType.Transcode)
    if (activeOptimizationTask) throw new Error(`Optimization artifacts cannot be cleaned while ${activeOptimizationTask.label.toLowerCase()} is running`)
    const releaseCleanup = beginOptimizationArtifactCleanup()
    try {
    if (this.sampleCachePrunePromise) await this.sampleCachePrunePromise
    const db = getDatabase()
    const root = path.resolve(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples')
    const cacheRoot = path.join(root, 'cache')
    const records = await db.getSettingsByPrefix(MEASUREMENT_SETTING_PREFIX)
    const removedCache = await pruneMeasuredSampleCache({
      root: cacheRoot,
      records,
      protectedKeys: new Set(),
      settingPrefix: MEASUREMENT_SETTING_PREFIX,
      deleteRecord: async key => { await db.deleteSetting(key) },
      isActive: key => (this.sampleCacheUsers.get(key) ?? 0) > 0,
      force: true,
    })
    let removedTransientEntries = 0
    try {
      const entries = await fs.readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        await fs.rm(path.join(root, entry.name), { recursive: true, force: true })
        removedTransientEntries += 1
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const settings = await db.getAllSettings()
    const artifactSettingPrefixes = [
      MEASUREMENT_SETTING_PREFIX,
      SHOW_PREFLIGHT_SETTING_PREFIX,
      CALIBRATION_CHECKPOINT_SETTING_PREFIX,
      BACKGROUND_PREFLIGHT_SETTING_PREFIX,
      PREFLIGHT_CHECKPOINT_SETTING_PREFIX,
    ]
    const artifactSettings = Object.keys(settings).filter(key => artifactSettingPrefixes.some(prefix => key.startsWith(prefix)))
    for (const key of artifactSettings) await db.deleteSetting(key)
    await writeOptimizationCalibrationProfile(path.join(optimStreamDataDirectory(app.getPath('userData')), 'optimization-profile.json'), [])
    this.sampleCacheUsers.clear()
    this.sampleCacheLastPrunedAt = 0
    getLoggingService().info('[TVOptimization]', 'Optimization artifacts cleaned', {
      cacheEntries: removedCache.removed,
      reclaimedBytes: removedCache.reclaimedBytes,
      transientEntries: removedTransientEntries,
      settings: artifactSettings.length,
    })
    } finally {
      releaseCleanup()
    }
  }

  async mergeOptimizationCalibration(entries: OptimizationCalibrationEntry[]): Promise<void> {
    await mergeOptimizationCalibrationProfile(path.join(optimStreamDataDirectory(app.getPath('userData')), 'optimization-profile.json'), entries)
  }

  private async loadOptimizationCalibration(): Promise<OptimizationCalibrationEntry[]> {
    return readOptimizationCalibrationProfile(path.join(optimStreamDataDirectory(app.getPath('userData')), 'optimization-profile.json'))
  }

  async preflightShowTranscode(request: ShowTranscodeRequest, operation?: {
    signal: AbortSignal
    beginCommit: () => void
    waitUntilRunning: () => Promise<void>
    update: (update: { phase?: string; progress?: { percentage?: number; current?: number; total?: number; currentItem?: string } }) => void
    preflightId?: string
    batchId?: string
    loadEpisodeCheckpoint?: (mediaItemId: number) => Promise<ShowTranscodeEpisodeCheckpoint | undefined>
    saveEpisodeCheckpoint?: (mediaItemId: number, checkpoint: ShowTranscodeEpisodeCheckpoint) => Promise<void>
    calibration?: boolean
    parameterPreview?: boolean
    onMeasuredCandidates?: (candidates: MeasuredCandidate[], complete: boolean, calibrationScopeKey?: string, maximumRate?: number, rateLimits?: EncoderRateLimits,
      deviceFingerprints?: Readonly<Record<string, string>>) => Promise<void>
  }): Promise<ShowTranscodePreflight> {
    assertOptimizationArtifactsAvailable()
    assertLiveOptimizationEncoderPolicy(request.options.encoderPolicy)
    if (operation?.preflightId !== undefined) this.transientSampleDirectory(operation.preflightId)
    // Run cache maintenance after preflight, never on the critical response path.
    // If a prior maintenance sweep is deleting entries, wait for it before reading.
    if (this.sampleCachePrunePromise) await this.sampleCachePrunePromise
    assertOptimizationArtifactsAvailable()
    this.activePreflights++
    try {
    operation?.signal.throwIfAborted()
    // A crash after review publication but before queue completion must not
    // remeasure or replace an already published and potentially approved plan.
    if (operation?.preflightId && !operation.calibration && !operation.parameterPreview) {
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
    const activeCalibration = operation?.calibration || request.options.optimizationMode === 'remux_only' ? [] : await this.loadOptimizationCalibration()
    const calibrationFingerprint = createHash('sha256').update(JSON.stringify(activeCalibration)).digest('hex')
    const queuedMediaIds = new Set((await getTaskQueueService().getTasks()).filter(task => task.type === TaskType.Transcode && ['queued', 'running'].includes(task.status)).map(task => task.mediaItemId).filter((id): id is number => id !== undefined))
    const sourceHasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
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
    const publishPreflightProgress = (episode: typeof episodes[number], phase: string) => {
      activeEpisodeSteps.set(episode.id ?? 0, `${formatMediaDisplayName(episode, request.seriesTitle)}: ${phase}`)
      operation?.update({
        phase: `Episode ${Math.min(completedEpisodes + 1, episodes.length)} of ${episodes.length}`,
        progress: {
        current: completedEpisodes,
        total: episodes.length,
          currentItem: getActiveEpisodeSummary(),
        },
      })
    }

    type PreparedEpisode =
      | { episode: typeof episodes[number]; status: 'ready'; stat: Stats; analysis: FileAnalysisResult & { video: NonNullable<FileAnalysisResult['video']> } }
      | { episode: typeof episodes[number]; status: 'failed'; error: unknown }
    type SamplingGroupState = {
      attemptedMediaItemIds: Set<number>
      sampleAttemptedEpisodeLabel?: string
      sampleAttemptedPlan?: ShowTranscodePreflight['episodes'][number]
      representative?: { plan: ShowTranscodePreflight['episodes'][number]; profileKey?: string }
      representativeMeasurement?: CachedMeasurement
    }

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
        const { analysis } = await getQualityAnalyzer().analyzeMediaItemFileEvidence(episode, operation?.signal, operation?.calibration || operation?.parameterPreview ? { persist: false } : {})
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
    // Keep the original probe and reserve one extra for a conclusive hardware miss.
    const primaryCohortProbeBudget = 1
    const hardwareMissContinuationBudget = 1
    const optionsFingerprint = createHash('sha256').update(JSON.stringify({ measurementVersion: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION, calibrationFingerprint, primaryCohortProbeBudget, hardwareMissContinuationBudget, qualityGates: APP_CONFIG.transcoding.qualityGates, sampleQualityDomains: APP_CONFIG.transcoding.sampleQualityDomains, samplePositions: APP_CONFIG.transcoding.samplePositions, sampleDurationSeconds: APP_CONFIG.transcoding.searchSampleDurationSeconds, options: { ...request.options, gpuId: resolvedGpuId }, representativeMediaItemId: request.representativeMediaItemId, representativeMediaItemIds: request.representativeMediaItemIds, selectedMediaItemIds: request.selectedMediaItemIds })).digest('hex')

    const samplingGroups = new Map<string, PreparedEpisode[]>()
    let unclassifiedSamplingProfiles = 0
    for (const prepared of preparedEpisodes) {
      const profileKey = prepared.status === 'ready' ? getPreflightSamplingProfileKey(prepared.episode, request.options, prepared.analysis) : undefined
      if (!profileKey) unclassifiedSamplingProfiles++
      const key = profileKey ?? `unclassified:${prepared.episode.id ?? prepared.episode.file_path}`
      samplingGroups.set(key, [...(samplingGroups.get(key) ?? []), prepared])
    }
    getLoggingService().info('[TVOptimization]', 'Sampling groups selected', {
      preflightId,
      candidateCount: episodes.length,
      samplingGroups: [...samplingGroups].map(([profileKey, group]) => ({
        profileKey,
        mediaItemIds: group.map(prepared => prepared.episode.id),
        selectedRepresentativeMediaItemId: request.representativeMediaItemIds?.[profileKey] ?? (group.some(prepared => prepared.episode.id === request.representativeMediaItemId) ? request.representativeMediaItemId : undefined),
        policy: 'one-per-season-and-technical-profile',
      })),
      unclassifiedProfiles: unclassifiedSamplingProfiles,
    })

    const processEpisode = async (prepared: PreparedEpisode, samplingState: SamplingGroupState): Promise<ShowTranscodePreflight['episodes'][number]> => {
      const episode = prepared.episode
      const label = formatMediaDisplayName(episode, request.seriesTitle)
      const fallbackMediaItemId = episode.id || 0
      const mediaItemId = episode.id ?? fallbackMediaItemId
      const samplingGroupKey = prepared.status === 'ready'
        ? getPreflightSamplingProfileKey(episode, request.options, prepared.analysis) ?? `unclassified:${mediaItemId}`
        : `unclassified:${mediaItemId}`
      let cachedMeasurement: CachedMeasurement | undefined
      let reviewedSourceSha256: string | undefined
      let audioPlan: PlannedAudioStream[] | undefined
      const toInsufficientPlan = (error: unknown): ShowTranscodePreflight['episodes'][number] => {
        if (operation?.signal?.aborted) throw error
        const errorMsg = getErrorMessage(error)
        const decisionStatus = error instanceof MeasuredSearchIncompleteError ? 'insufficient_evidence' : error instanceof MeasuredQualityError ? error.decisionStatus : 'measurement_failed'
        const measuredOutcome = error instanceof MeasuredQualityError
        getLoggingService().warn('[TVOptimization]', `Episode preflight outcome: preflight=${preflightId}, mediaItem=${mediaItemId}, label="${label}", outcome=${decisionStatus}, reason=${errorMsg}`)
        return {
          mediaItemId: fallbackMediaItemId,
          label,
          samplingGroupKey,
          audioPlan,
          compatible: measuredOutcome && decisionStatus !== 'incompatible',
          reason: errorMsg,
          hdrFormat: 'Unknown',
          sourceSize: prepared.status === 'ready' ? prepared.stat.size : 0,
          sourceMtimeMs: prepared.status === 'ready' ? prepared.stat.mtimeMs : 0,
          sourceSha256: reviewedSourceSha256, targetProfile,
          sourceAnalysis: prepared.status === 'ready' ? prepared.analysis : undefined,
          operations: [],
          decisionStatus,
          qualityChoices: prepared.status === 'ready' && cachedMeasurement ? getOptimizationQualityChoices(prepared.stat.size, prepared.analysis.durationMs! / 1000, plannedNonVideoBytesPerSecond(prepared.analysis, request.options), cachedMeasurement, request.options.qualityProfile) : undefined,
          evidenceStatus: measuredOutcome ? 'measured' : 'insufficient',
          confidence: measuredOutcome ? 'high' : 'none',
          savingsCoverage: measuredOutcome ? 'complete' : 'insufficient',
          savingsBasis: measuredOutcome ? 'video_sample_encode' : 'insufficient_data',
        }
      }
      if (prepared.status === 'failed') return toInsufficientPlan(prepared.error)
      try {
        await operation?.waitUntilRunning()
        operation?.signal?.throwIfAborted()
        const { stat, analysis } = prepared
        publishPreflightProgress(episode, 'Planning streams and target compatibility')
        const actualSamplingProfileKey = getPreflightSamplingProfileKey(episode, request.options, analysis)
        const representativePlan = samplingState.representative
        let reusableRepresentativePlan = !request.remeasure && !operation?.calibration && representativePlan && actualSamplingProfileKey !== undefined && representativePlan.profileKey === actualSamplingProfileKey &&
          representativePlan.plan.compatible &&
          representativePlan.plan.decisionStatus === 'sample_required' &&
          representativePlan.plan.params?.measuredCandidate &&
          representativePlan.plan.measuredParameters
          ? representativePlan.plan
          : undefined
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
        const externalOptimizer = process.env.OPTIMSTREAM_EXECUTABLE
        const needsTargetConversion = Boolean(targetProfile && request.options.playbackPolicy !== 'allow-transcoding' && request.options.targetProfileMode !== 'advisory')
        const protocol2Eligible = Boolean(request.options.targetCodec && normalizeVideoCodec(analysis.video.codec) && !operation?.calibration && !streamsChanged &&
          !plannedAudioConversions.length && !needsTargetConversion && !request.options.customArgs?.trim())
        const useProtocol2 = Boolean(externalOptimizer && protocol2Eligible)
        // Explicit registered same-codec optimization is video work even
        // when the required standalone engine is not configured. Smart and
        // remux requests retain their existing preservation advice.
        const explicitSameCodecOptimization = request.options.optimizationMode === 'transcode' && request.options.targetCodec !== undefined &&
          normalizeVideoCodec(analysis.video.codec) === getOptimizationVideoCodec(request.options.targetCodec).normalizedCodec
        const preserveSameCodec = isSameVideoCodec(analysis.video.codec, request.options.targetCodec) && !explicitSameCodecOptimization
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
          if (!operation?.calibration) {
            if (!protocol2Eligible) throw new Error('OptimStream protocol 2 does not support this requested video transformation; combined stream, audio, target-profile or custom video transformations require explicit OptimStream support')
            if (!externalOptimizer) throw new Error('OptimStream is required for ordinary eligible video encoding')
          } else {
            assertVideoCodecConversion(analysis.video.codec, options.targetCodec)
            if (targetProfile && needsTargetConversion) options.targetConversion = buildTargetTranscodePlan(analysis, targetProfile, options)
          }
          options.maxOutputBytes = stat.size
        }
        if (shouldEncode && useProtocol2 && externalOptimizer) {
          const sourcePath = PathUtils.sanitizeAbsolutePath(episode.file_path!)
          const identity = await resolveFilesystemIdentity(sourcePath, { signal: operation?.signal })
          const directory = await createOptimStreamScratch({ candidateRoots: [app.getPath('userData'), path.dirname(sourcePath)] })
          let terminationUnconfirmed = false
          try {
            const receipt = await runOptimStreamDiscovery(externalOptimizer, {
              protocolVersion: 2, sourcePath, expectedSourceKey: identity.key,
              targetCodec: options.targetCodec, encoderPolicy: options.encoderPolicy, qualityProfile: options.qualityProfile,
              ...(options.encoderPolicy === 'hardware' && options.gpuId ? { gpuId: options.gpuId } : {}),
              grainPolicy: grainPolicy(options), outputContainer: plannedContainer === 'mp4' ? 'mp4' : 'mkv',
            }, directory, { signal: operation?.signal, onProgress: phase => { publishPreflightProgress(episode, phase) } })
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
        if (shouldEncode && reusableRepresentativePlan) {
          // The measured video transform and output container must match even
          // when the request-level sampling profile happens to be identical.
          const videoContext = (value: TranscodeOptions) => JSON.stringify([value.targetCodec, value.targetContainer, getVideoTransformation(value)])
          if (!reusableRepresentativePlan.options || videoContext(options) !== videoContext(reusableRepresentativePlan.options)) {
            reusableRepresentativePlan = undefined
          }
        }
        const previousDecision = samplingState.sampleAttemptedPlan?.decisionStatus
        const conclusiveMiss = previousDecision === 'quality_threshold_unmet' || previousDecision === 'no_positive_savings' || previousDecision === 'no_savings'
        const hardwareOnly = options.encoderPolicy === 'hardware' || (options.encoderPolicy === 'automatic' &&
          options.targetCodec !== undefined && capabilities !== undefined &&
          verifiedOptimizationDevices(options.targetCodec, capabilities).some(device => device.gpuId !== undefined))
        const probeBudget = primaryCohortProbeBudget + (conclusiveMiss && hardwareOnly && !operation?.calibration ? hardwareMissContinuationBudget : 0)
        if (shouldEncode && !reusableRepresentativePlan && samplingState.attemptedMediaItemIds.size >= probeBudget) {
          const representativePlan = samplingState.sampleAttemptedPlan
          const outcome = representativePlan?.decisionStatus ? ` Its recorded outcome was ${representativePlan.decisionStatus}.` : ''
          const detail = representativePlan?.reason ? ` Representative reason: ${representativePlan.reason}.` : ''
          const reason = `Not sampled: the season/profile sample attempt was made from "${samplingState.sampleAttemptedEpisodeLabel}".${outcome}${detail} The cohort probe budget is exhausted. The sampled result does not establish the outcome for this episode.`
          return {
            mediaItemId,
            label,
            compatible: false,
            audioPlan,
            reason,
            hdrFormat: analysis.video.hdrFormat || 'SDR',
            sourceSize: stat.size,
            sourceMtimeMs: stat.mtimeMs,
            operations: [],
            samplingGroupKey,
            decisionStatus: 'insufficient_evidence',
            evidenceStatus: 'insufficient',
            savingsCoverage: 'insufficient',
            confidence: 'none',
            savingsBasis: 'insufficient_data',
            sourceTier: advice.sourceTier,
            targetCompatibility: sourceCompatibility,
            sourceAnalysis: analysis,
            targetProfile,
          }
        }
        const audioConversions = options.targetConversion?.audio.flatMap(track => track.bitrateKbps === undefined ? [] : [{ sourceIndex: track.sourceIndex, codec: track.codec, bitrateKbps: track.bitrateKbps }]) ?? options.audioConversions ?? []
        audioPlan = getPlannedAudioStreams(analysis, sourcePlan, audioConversions)
        const audioConversionSavings = estimateAudioConversionSavings(analysis, audioConversions)
        const audioPruningSavings = sumMeasuredStreamBytes(analysis.streamBytes, removedAudioTracks.map(track => track.index))
        const subtitlePruningSavings = sumMeasuredStreamBytes(analysis.streamBytes, removedSubtitleTracks.map(track => track.index))
        await operation?.waitUntilRunning()
        const sourceSha256 = await hashSource(episode.file_path, stat)
        reviewedSourceSha256 = sourceSha256
        const measurementOptions = {
          targetCodec: options.targetCodec,
          qualityProfile: options.qualityProfile,
          ...(grainPolicy(options) === 'remove' ? { grainPolicy: 'remove' } : {}),
          targetProfileId: options.targetProfileId,
          playbackPolicy: options.playbackPolicy,
          maxOutputBytes: options.maxOutputBytes,
          encoderPolicy: options.encoderPolicy,
          gpuId: options.gpuId,
          customArgs: options.customArgs,
          targetHdrFormat: options.targetHdrFormat,
          targetProfileMode: options.targetProfileMode,
          measurementCandidateBudget: options.measurementCandidateBudget,
          targetContainer: options.targetContainer,
          streamSelection: options.streamSelection,
          audioConversions: options.targetConversion?.audio ?? options.audioConversions,
          videoTransformation: getVideoTransformation(options),
        }
        const measurementFingerprint = shouldEncode
          ? await this.measuredOptimizationService.getMeasurementFingerprint()
          : undefined
        const measurementCacheKey = shouldEncode
          ? createHash('sha256').update(JSON.stringify({
              version: MEASUREMENT_VERSION,
              searchVersion: OPTIMIZATION_SEARCH_VERSION,
              sourceSha256,
              sourceId: episode.source_id,
              libraryId: episode.library_id,
              mediaType: episode.type,
              qualityGates: APP_CONFIG.transcoding.qualityGates,
              targetProfile,
              options: measurementOptions,
              capabilityFingerprint,
              calibrationFingerprint,
              measurementFingerprint,
              metricEvidence: { color: analysis.video.colorTransfer === 'bt709' && analysis.video.colorPrimaries === 'bt709' && analysis.video.colorSpace === 'bt709' ? 'embedded' : 'inferred', range: analysis.video.colorRange ?? 'unknown' },
              nativeSourceDimensions: { width: analysis.video.width, height: analysis.video.height },
              screeningModel: 'vmaf_v1.0.16_3d0h-native',
              validationModel: 'vmaf_v1.0.16_3d0h',
              validationScaling: 'scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black',
              samplePlan: {
                positions: options.measurementSamplePositions ?? APP_CONFIG.transcoding.samplePositions,
                durationSeconds: options.measurementSampleDurationSeconds ?? APP_CONFIG.transcoding.searchSampleDurationSeconds,
              },
              sampleQualityDomains: APP_CONFIG.transcoding.sampleQualityDomains,
              ...(request.remeasure ? { remeasurement: preflightId } : {}),
            })).digest('hex')
          : undefined
        const sampleDirectory = operation?.calibration
          ? path.join(this.transientSampleDirectory(preflightId), String(episode.id))
          : measurementCacheKey
          ? path.join(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples', 'cache', measurementCacheKey)
          : path.join(this.transientSampleDirectory(preflightId), String(episode.id))
        if (measurementCacheKey && !operation?.calibration && !operation?.parameterPreview) {
          analysis.optimizationMeasurement = {
            preflightId,
            cacheKey: reusableRepresentativePlan ? reusableRepresentativePlan.sourceAnalysis!.optimizationMeasurement!.cacheKey : measurementCacheKey,
            qualityProfile: options.qualityProfile!, targetCodec: options.targetCodec!, nonVideoBytesPerSecond: plannedNonVideoBytesPerSecond(analysis, options), sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs,
            samplingRole: reusableRepresentativePlan ? 'projected' : 'measured',
          }
        }
        let params: TranscodingParams
        let verifiedSampleHashes: string[] | undefined
        let targetCompatibility = sourceCompatibility
        let measurementCacheHit = false
        let measurementCacheStored = false
        if (measurementCacheKey) this.sampleCacheUsers.set(measurementCacheKey, (this.sampleCacheUsers.get(measurementCacheKey) ?? 0) + 1)
        try {
          if (shouldEncode) {
            if (reusableRepresentativePlan) {
              publishPreflightProgress(episode, `Using measured settings from ${reusableRepresentativePlan.label}`)
              const reference = reusableRepresentativePlan.sourceAnalysis?.optimizationMeasurement
              if (!reference || !reusableRepresentativePlan.sourceSha256) throw new Error('Representative review has no measured source identity')
              samplingState.representativeMeasurement ??= await this.getCachedMeasurement(
                reference.cacheKey,
                reusableRepresentativePlan.sourceSha256,
                path.join(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples', 'cache', reference.cacheKey),
                (options.measurementSamplePositions ?? APP_CONFIG.transcoding.samplePositions).length,
              )
              cachedMeasurement = samplingState.representativeMeasurement
              if (!cachedMeasurement?.complete) throw new Error('Representative candidate catalogue is missing or incomplete; review it again')
              Object.assign(options, reusableRepresentativePlan.measuredParameters)
            } else {
              samplingState.attemptedMediaItemIds.add(mediaItemId)
              samplingState.sampleAttemptedEpisodeLabel = label
              cachedMeasurement = request.remeasure
                ? undefined
                : await this.getCachedMeasurement(measurementCacheKey!, sourceSha256, sampleDirectory, (options.measurementSamplePositions ?? APP_CONFIG.transcoding.samplePositions).length)
              if (cachedMeasurement?.complete) {
                measurementCacheHit = true
                publishPreflightProgress(episode, 'Reusing verified encode samples from cache')
                Object.assign(options, await this.selectMeasuredParameters(
                  episode.file_path,
                  options,
                  sampleDirectory,
                  operation?.signal,
                  async phase => {
                    publishPreflightProgress(episode, phase)
                    await operation?.waitUntilRunning()
                  },
                  async () => undefined,
                  cachedMeasurement.candidates,
                  true,
                  cachedMeasurement.partialSamples,
                  undefined,
                  cachedMeasurement.sourcePreparation,
                  undefined,
                  { preflightId, batchId, mediaItemId, groupKey: actualSamplingProfileKey, sourceId: episode.source_id, libraryId: episode.library_id, mediaType: episode.type, activeCalibration },
                  sourceSha256,
                  analysis,
                  cachedMeasurement,
                ))
              } else {
                publishPreflightProgress(episode, 'Measuring encode samples for this episode')
                let partialSamples = cachedMeasurement?.partialSamples ?? []
                let sourcePreparation = cachedMeasurement?.sourcePreparation ?? { samples: [] }
                let calibrationApplicability: CalibrationPriorApplicability | undefined = cachedMeasurement?.calibrationApplicability
                const persistMeasurement = async (candidates: MeasuredCandidate[], complete: boolean, samples: MeasuredCandidateSample[], rewrittenPath?: string) => {
                  if (operation?.calibration) return
                  const savedHashes = new Map<string, string>()
                  cachedMeasurement?.candidates.forEach((candidate, candidateIndex) => {
                    candidate.samplePaths?.forEach((samplePath, index) => {
                      savedHashes.set(samplePath, cachedMeasurement!.sampleHashes[candidateIndex][index])
                    })
                  })
                  cachedMeasurement?.partialSamples.forEach((sample, index) => {
                    savedHashes.set(sample.samplePath, cachedMeasurement!.partialSampleHashes[index])
                  })
                  if (rewrittenPath !== undefined) savedHashes.delete(rewrittenPath)
                  const hashSnapshot = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
                  const getSampleHash = (samplePath: string) => savedHashes.get(samplePath) ?? hashSnapshot.hashStable(samplePath)
                  const completedPaths = new Set(candidates.flatMap(candidate => candidate.samplePaths ?? []))
                  const pendingSamples = samples.filter(sample => !completedPaths.has(sample.samplePath))
                  const checkpoint = { preflightId, mediaItemId, cacheKey: measurementCacheKey, candidates: candidates.length, pendingSamples: pendingSamples.length, complete }
                  getLoggingService().debug('[TVOptimization]', 'Hashing measurement checkpoint', checkpoint)
                  const cacheRecord: CachedMeasurement = {
                    version: MEASUREMENT_VERSION,
                    searchVersion: OPTIMIZATION_SEARCH_VERSION,
                    cacheKey: measurementCacheKey!,
                    sourceSha256,
                    complete,
                    candidates,
                    sampleHashes: await Promise.all(candidates.map(candidate => Promise.all((candidate.samplePaths ?? []).map(getSampleHash)))),
                    sourcePreparation,
                    calibrationApplicability,
                    partialSamples: pendingSamples,
                    partialSampleHashes: await Promise.all(pendingSamples.map(sample => getSampleHash(sample.samplePath))),
                  }
                  getLoggingService().debug('[TVOptimization]', 'Writing measurement checkpoint', checkpoint)
                  await getDatabase().setSetting(`${MEASUREMENT_SETTING_PREFIX}${measurementCacheKey}`, JSON.stringify(cacheRecord))
                  getLoggingService().debug('[TVOptimization]', 'Measurement checkpoint saved', checkpoint)
                  cachedMeasurement = cacheRecord
                  measurementCacheStored = true
                }
                const measuredParameters = await this.selectMeasuredParameters(
                  episode.file_path,
                  options,
                  sampleDirectory,
                  operation?.signal,
                  async phase => {
                    publishPreflightProgress(episode, phase)
                    await operation?.waitUntilRunning()
                  },
                  async (candidates, complete, calibrationScopeKey, maximumRate, rateLimits, deviceFingerprints) => {
                    await operation?.onMeasuredCandidates?.(candidates, complete, calibrationScopeKey, maximumRate, rateLimits, deviceFingerprints)
                    await persistMeasurement(candidates, complete, partialSamples)
                    if (!operation?.calibration) getLoggingService().info('[TVOptimization]', `Measured candidates cached: mediaItem=${episode.id}, cacheKey=${measurementCacheKey}, candidates=${candidates.length}`)
                  },
                  cachedMeasurement?.candidates,
                  false,
                  partialSamples,
                  async sample => {
                    partialSamples = [...partialSamples.filter(existing => existing.samplePath !== sample.samplePath), sample]
                    await persistMeasurement(cachedMeasurement?.candidates ?? [], false, partialSamples, sample.samplePath)
                    const index = cachedMeasurement?.partialSamples.findIndex(saved => saved.samplePath === sample.samplePath) ?? -1
                    return index < 0 ? undefined : cachedMeasurement?.partialSampleHashes[index]
                  },
                  sourcePreparation,
                  async preparation => {
                    sourcePreparation = preparation
                    await persistMeasurement(cachedMeasurement?.candidates ?? [], false, partialSamples)
                  },
                  { preflightId, batchId, mediaItemId, groupKey: actualSamplingProfileKey, sourceId: episode.source_id, libraryId: episode.library_id, mediaType: episode.type, activeCalibration, calibration: operation?.calibration, onCalibrationApplicability: evidence => { calibrationApplicability = evidence } },
                  sourceSha256,
                  analysis,
                  cachedMeasurement,
                )
                Object.assign(options, measuredParameters)
              }
            }
            options.useGpu = !isMeasuredSoftwareEncoder(options.encoder ?? '')
            if (!options.useGpu) options.gpuId = undefined
          }
          params = await this.getTranscodeParameters(episode.file_path, options, analysis, reusableRepresentativePlan?.params?.measuredCandidate ?? (options as TranscodeOptions & { measuredCandidate?: MeasuredCandidate }).measuredCandidate)
          if (shouldEncode) {
            params.measuredCandidate = reusableRepresentativePlan
              ? { ...reusableRepresentativePlan.params!.measuredCandidate!, samplePaths: undefined }
              : (options as TranscodeOptions & { measuredCandidate?: MeasuredCandidate }).measuredCandidate
            const samplePaths = reusableRepresentativePlan?.samplePaths ?? params.measuredCandidate!.samplePaths ?? []
            const cachedCandidateIndex = cachedMeasurement?.candidates.findIndex(candidate => candidateEncodingKey(candidate) === candidateEncodingKey(params.measuredCandidate!) && JSON.stringify(candidate.samplePaths) === JSON.stringify(samplePaths)) ?? -1
            if (!operation?.calibration && !hasQualifiedCachedCandidate(cachedMeasurement, cachedCandidateIndex, params.measuredCandidate!, samplePaths)) {
              throw new Error('Selected sample has no complete cached measurement identity')
            }
            if (samplePaths.length && !reusableRepresentativePlan) verifiedSampleHashes = []
            for (let sampleIndex = 0; sampleIndex < samplePaths.length; sampleIndex++) {
              const samplePath = samplePaths[sampleIndex]
              await operation?.waitUntilRunning()
              publishPreflightProgress(episode, `Verifying measured sample ${sampleIndex + 1} of ${samplePaths.length}`)
              operation?.signal.throwIfAborted()
              const sampleIdentity = fileIdentity(await fs.stat(samplePath))
              const sampleHash = await sourceHasher.hashStable(samplePath, sampleIdentity)
              if (!operation?.calibration && cachedMeasurement?.sampleHashes[cachedCandidateIndex]?.[sampleIndex] !== sampleHash) throw new Error('Selected sample bytes no longer match measured evidence')
              if (reusableRepresentativePlan && reusableRepresentativePlan.sampleHashes?.[sampleIndex] !== sampleHash) throw new Error('Representative sample bytes no longer match the reviewed evidence')
              const sample = await getMediaFileAnalyzer().analyzeCompleteFile(samplePath, { scanBitrate: true, detectVolume: false, signal: operation?.signal })
              if (!matchesFileIdentity(sampleIdentity, await fs.stat(samplePath))) throw new Error('Selected sample changed during playback validation')
              verifiedSampleHashes?.push(sampleHash)
              verifyPlannedVideo(sample, options)
              if (targetProfile) {
                targetCompatibility = evaluatePlaybackTarget(targetProfile, this.withPlannedSampleStreams(analysis, sample, options))
                if (!isCompatibleWithPlaybackPolicy(options.playbackPolicy ?? 'allow-transcoding', targetCompatibility)) throw new Error(`Measured sample is incompatible: ${Object.values(targetCompatibility.findings).filter(finding => finding.status === 'incompatible').map(finding => finding.rule).join('; ')}`)
              }
            }
            if (!operation?.calibration && !reusableRepresentativePlan && !measurementCacheHit && !measurementCacheStored) {
              throw new Error(`Measured candidates were not cached for ${formatMediaDisplayName(episode, request.seriesTitle)}`)
            }
          }
        } catch (error) {
          if (!(error instanceof OptimStreamTerminationError) && !measurementCacheHit && !measurementCacheStored) await fs.rm(sampleDirectory, { recursive: true, force: true })
          throw error
        } finally {
          if (measurementCacheKey) {
            const users = this.sampleCacheUsers.get(measurementCacheKey) ?? 1
            if (users <= 1) this.sampleCacheUsers.delete(measurementCacheKey)
            else this.sampleCacheUsers.set(measurementCacheKey, users - 1)
          }
        }
        // Bind all source measurements to the file inspected at the start, not a replacement.
        if (!matchesFileIdentity(stat, await fs.stat(episode.file_path))) throw new Error('Source file changed during preflight; review it again')
        const measuredPlanSavingsBytes = shouldEncode
          ? projectMeasuredSavingsBytes(
              stat.size, analysis.durationMs! / 1000,
              params.measuredCandidate!.outputBytes + plannedNonVideoBytesPerSecond(analysis, options) * params.measuredCandidate!.sampledDurationSeconds,
              params.measuredCandidate!.sampledDurationSeconds,
            )
          : undefined
        if (!reusableRepresentativePlan && cachedMeasurement?.complete) samplingState.representativeMeasurement = cachedMeasurement
        const qualityChoices = shouldEncode
          ? getOptimizationQualityChoices(stat.size, analysis.durationMs! / 1000, plannedNonVideoBytesPerSecond(analysis, options), cachedMeasurement, request.options.qualityProfile)
          : undefined
        if (shouldEncode && measuredPlanSavingsBytes !== undefined && measuredPlanSavingsBytes <= 0) {
          return {
            mediaItemId, label, compatible: playbackCompatible, audioPlan, hdrFormat: analysis.video.hdrFormat || 'SDR',
            samplingGroupKey,
            sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs, sourceSha256, sourceAnalysis: analysis, sourceCambiMean: reusableRepresentativePlan ? undefined : params.measuredCandidate?.sourceCambiMean, sourceSelfVmaf: reusableRepresentativePlan ? undefined : params.measuredCandidate?.sourceSelfVmaf, targetProfile,
            qualityChoices,
            options, params, operations: [], decisionStatus: 'no_savings', estimatedSavingsBytes: 0,
            evidenceStatus: 'estimated', confidence: 'medium', savingsCoverage: reusableRepresentativePlan ? 'partial' : 'complete', savingsBasis: reusableRepresentativePlan ? 'representative_video_sample_projection' : 'video_sample_encode',
            samplingRole: reusableRepresentativePlan ? 'projected' : 'measured',
            sampleRepresentativeMediaItemId: reusableRepresentativePlan?.mediaItemId,
            sampleRepresentativeLabel: reusableRepresentativePlan?.label,
            samplePaths: params.measuredCandidate?.samplePaths,
            sampleHashes: verifiedSampleHashes,
            reason: 'The tested encodes that meet the selected quality requirement do not project storage savings. Other encoders or settings may differ.',
          }
        }
        if (!operation?.calibration && targetCompatibility && !isCompatibleWithPlaybackPolicy(options.playbackPolicy ?? 'allow-transcoding', targetCompatibility)) throw new Error('Selected streams are incompatible with the playback policy')
        const plannedSavingsOperations: OptimizationSavingsOperation[] = [
          ...(shouldEncode ? ['video_transcode' as const] : []),
          ...(audioStreamsChanged ? ['audio_pruning' as const] : []),
          ...(subtitleStreamsChanged ? ['subtitle_pruning' as const] : []),
          ...(audioConversions.length > 0 ? ['audio_transcode' as const] : []),
        ]
        const savingsBreakdown = buildOptimizationSavingsBreakdown({
          totalBytes: stat.size,
          videoSavingsBytes: null,
          audioPruningBytes: audioPruningSavings,
          audioTranscodeBytes: audioConversionSavings,
          subtitlePruningBytes: subtitlePruningSavings,
          plannedOperations: plannedSavingsOperations,
          measuredPlanSavingsBytes,
        })
        const evidenceStatus = savingsBreakdown.coverage === 'insufficient'
          ? 'insufficient'
          : shouldEncode || audioConversions.length > 0 ? 'estimated' : 'measured'
        const savingsBasis = shouldEncode
          ? reusableRepresentativePlan ? 'representative_video_sample_projection' : 'video_sample_encode'
          : plannedSavingsOperations.length === 0 ? 'insufficient_data'
          : audioConversions.length > 0 ? 'audio_transcode_model'
          : 'audio_stream_removal'
        getLoggingService().debug('[TVOptimization]', `Episode planned: mediaItem=${episode.id}, label="${label}", compatible=true, container=${plannedContainer}, containerSelection=${request.options.targetContainerSelection ?? 'explicit'}, dynamicHdrPreserved=${preserveDynamicHdr && !shouldEncode}, operations=${plannedSavingsOperations.join(',') || 'none'}, decision=${shouldEncode ? 'sample_required' : 'actionable'}, savingsBytes=${savingsBreakdown.totalEstimatedSavingsBytes ?? 'unknown'}, coverage=${savingsBreakdown.coverage}, encoder=${params.encoder}`)
        const samplePaths = params.measuredCandidate?.samplePaths
        return {
          mediaItemId, label, compatible: true, audioPlan, hdrFormat: analysis.video.hdrFormat || 'SDR', sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs, sourceSha256, sourceCambiMean: reusableRepresentativePlan ? undefined : params.measuredCandidate?.sourceCambiMean, sourceSelfVmaf: reusableRepresentativePlan ? undefined : params.measuredCandidate?.sourceSelfVmaf,
          operations: [
            ...(audioStreamsChanged ? ['stream_pruning' as const] : []),
            ...(subtitleStreamsChanged ? ['subtitle_pruning' as const] : []),
            ...(containerChanged ? ['container_change' as const] : []),
            ...(shouldEncode ? ['video_transcode' as const] : []),
            ...(audioConversions.length > 0 ? ['audio_transcode' as const] : []),
          ],
          decisionStatus: shouldEncode ? 'sample_required' : 'actionable', evidenceStatus, savingsCoverage: reusableRepresentativePlan ? 'partial' : savingsBreakdown.coverage, confidence: evidenceStatus === 'measured' ? 'high' : evidenceStatus === 'estimated' ? 'medium' : 'none',
          samplingGroupKey,
          estimatedSavingsBytes: savingsBreakdown.totalEstimatedSavingsBytes,
          qualityChoices,
          savingsBasis, sourceTier: advice.sourceTier, adviceReason: preserveDynamicHdr && !shouldEncode
            ? playbackCompatible ? 'Dynamic HDR source video is preserved; only the container or selected streams are remuxed.' : 'Dynamic HDR source video is preserved, but the selected playback policy is not satisfied by the source and allowed remux operations.'
            : shouldEncode
              ? reusableRepresentativePlan
                ? `Representative sample from ${reusableRepresentativePlan.label} passed the selected quality gates; savings are projected for this episode.`
                : 'Measured encoding passed the selected quality gates. Review the samples before approval.'
              : preserveSameCodec ? 'Existing video is preserved; only selected stream or container changes are applied.' : advice.reason,
          targetCompatibility, options, params, sourceAnalysis: analysis, targetProfile,
          samplingRole: shouldEncode ? reusableRepresentativePlan ? 'projected' : 'measured' : undefined,
          sampleRepresentativeMediaItemId: reusableRepresentativePlan?.mediaItemId,
          sampleRepresentativeLabel: reusableRepresentativePlan?.label,
          samplePaths, sampleHashes: verifiedSampleHashes, changes: [...(grainPolicy(options) === 'remove' ? ['Apply explicit spatial grain reduction'] : []), ...(options.targetConversion?.changes ?? []), ...audioConversions.map(track => `Convert audio stream ${track.sourceIndex} to ${track.codec.toUpperCase()} at ${track.bitrateKbps} kbps`), ...(removedSubtitleTracks.length ? [`Remove ${removedSubtitleTracks.length} subtitle stream${removedSubtitleTracks.length === 1 ? '' : 's'} excluded by the selected language policy`] : [])],
          measuredParameters: { encoder: params.encoder, crf: params.crf, preset: params.preset, gpuId: options.gpuId, measuredRateControlMode: options.measuredRateControlMode,
            measuredBitDepth: options.measuredBitDepth, measuredEncoderControl: options.measuredEncoderControl },
        }
      } catch (error) {
        // Selection can legitimately reject every candidate for one quality profile.
        // Do not turn that outcome into valid calibration evidence if the source
        // changed during measurement, including when candidate selection throws.
        if (prepared.status === 'ready' && reviewedSourceSha256) {
          try {
            if (!matchesFileIdentity(prepared.stat, await fs.stat(episode.file_path!))) throw new Error('Source file changed during preflight; review it again')
          } catch (identityError) {
            reviewedSourceSha256 = undefined
            delete prepared.analysis.optimizationMeasurement
            return toInsufficientPlan(identityError)
          }
        }
        return toInsufficientPlan(error)
      }
    }

    const episodeResults = new Map<number, ShowTranscodePreflight['episodes'][number]>()
    const orderedSamplingGroups = [...samplingGroups.values()].flatMap(group => {
      const withBitrate = group.filter((prepared): prepared is Extract<PreparedEpisode, { status: 'ready' }> =>
        prepared.status === 'ready' && Number.isFinite(prepared.analysis.video.bitrateKbps) && prepared.analysis.video.bitrateKbps! > 0)
      const withoutBitrate = group.filter(prepared => prepared.status !== 'ready' || !Number.isFinite(prepared.analysis.video.bitrateKbps) || prepared.analysis.video.bitrateKbps! <= 0)
      if (!withBitrate.length) return group.map(prepared => [prepared])
      const ordered = [...withBitrate].sort((left, right) =>
        (left.episode.episode_number ?? left.episode.id ?? 0) - (right.episode.episode_number ?? right.episode.id ?? 0)
      )
      const bitrates = withBitrate.map(prepared => prepared.analysis.video.bitrateKbps!).sort((left, right) => left - right)
      const medianBitrate = bitrates[Math.floor((bitrates.length - 1) / 2)]
      const orderedByMedian = [...ordered].sort((left, right) =>
        Math.abs(left.analysis.video.bitrateKbps! - medianBitrate) - Math.abs(right.analysis.video.bitrateKbps! - medianBitrate) ||
        (left.episode.episode_number ?? left.episode.id ?? 0) - (right.episode.episode_number ?? right.episode.id ?? 0)
      )
      const profileKey = getPreflightSamplingProfileKey(ordered[0].episode, request.options, ordered[0].analysis)
      const requestedRepresentativeId = profileKey ? request.representativeMediaItemIds?.[profileKey] : undefined
      const selectedRepresentative = ordered.find(prepared => prepared.episode.id === (requestedRepresentativeId ?? request.representativeMediaItemId))
      const representative = selectedRepresentative ?? orderedByMedian[0]
      return [[representative, ...ordered.filter(prepared => prepared !== representative)], ...withoutBitrate.map(prepared => [prepared])]
    })
    const requestedRepresentatives = new Set([request.representativeMediaItemId, ...Object.values(request.representativeMediaItemIds ?? {})].filter((id): id is number => id !== undefined))
    for (const representativeMediaItemId of requestedRepresentatives) if (!preparedEpisodes.some(prepared => prepared.status === 'ready' && prepared.episode.id === representativeMediaItemId)) {
      throw new Error(`Selected representative episode ${representativeMediaItemId} is not available for sampling in this scope`)
    }
    const processSamplingGroup = async (group: PreparedEpisode[]) => {
      const samplingState: SamplingGroupState = { attemptedMediaItemIds: new Set() }
      for (const prepared of group) {
        const { episode } = prepared
        let plan: ShowTranscodePreflight['episodes'][number] | undefined
        if (prepared.status === 'ready' && episode.id && operation?.loadEpisodeCheckpoint) {
          const saved = await operation.loadEpisodeCheckpoint(episode.id)
          if (saved && saved.plan.samplingRole !== 'projected' && saved.optionsFingerprint === optionsFingerprint && saved.capabilityFingerprint === capabilityFingerprint && saved.plan.sourceSha256 &&
            saved.plan.sourceSize === prepared.stat.size && saved.plan.sourceMtimeMs === prepared.stat.mtimeMs &&
            matchesFileIdentity(saved.plan.sourceAnalysis?.fileAnalysisFingerprint, prepared.stat) &&
            JSON.stringify(saved.plan.targetProfile) === JSON.stringify(targetProfile)) {
            const sourceHash = await hashSource(episode.file_path!, prepared.stat)
            const samples = saved.plan.samplePaths ?? []
            let sampleHashes: string[] = []
            try {
              sampleHashes = samples.length ? await Promise.all(samples.map(sample => sourceHasher.hashStable(sample))) : []
            } catch (error) {
              if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
              getLoggingService().warn('[TVOptimization]', `Discarding preflight checkpoint with missing sample: mediaItem=${episode.id}`)
            }
            if (sourceHash === saved.plan.sourceSha256 && sampleHashes.length === (saved.plan.sampleHashes?.length ?? 0) &&
              sampleHashes.every((hash, index) => hash === saved.plan.sampleHashes![index])) plan = saved.plan
            else getLoggingService().info('[TVOptimization]', `Preflight checkpoint no longer matches source or samples: mediaItem=${episode.id}`)
          } else if (saved) {
            getLoggingService().info('[TVOptimization]', `Preflight checkpoint invalidated by options, source, profile, or capability changes: mediaItem=${episode.id}`)
          }
        }
        plan ??= await processEpisode(prepared, samplingState)
        if (plan.samplingRole !== 'projected' && (plan.samplingRole === 'measured' || plan.sourceAnalysis?.optimizationMeasurement)) {
          samplingState.attemptedMediaItemIds.add(plan.mediaItemId)
          samplingState.sampleAttemptedEpisodeLabel = plan.label
        }
        if (samplingState.sampleAttemptedEpisodeLabel === plan.label) samplingState.sampleAttemptedPlan = plan
        episodeResults.set(episode.id ?? 0, plan)
        if (!samplingState.representative && samplingState.sampleAttemptedEpisodeLabel === plan.label && plan.compatible &&
          plan.decisionStatus === 'sample_required' && plan.params?.measuredCandidate && plan.measuredParameters) {
          samplingState.representative = {
            plan,
            profileKey: plan.sourceAnalysis ? getPreflightSamplingProfileKey(episode, request.options, plan.sourceAnalysis) : undefined,
          }
        }
        completedEpisodes++
        if (episode.id && operation?.saveEpisodeCheckpoint) {
          await operation.saveEpisodeCheckpoint(episode.id, { version: 1, optionsFingerprint, capabilityFingerprint, plan })
        }
        activeEpisodeSteps.delete(episode.id ?? 0)
        operation?.update({
          phase: `Reviewed ${completedEpisodes} of ${episodes.length} episodes`,
          progress: { current: completedEpisodes, total: episodes.length, currentItem: 'Episode checks complete for this sample group' },
        })
      operation?.signal.throwIfAborted()
      }
    }
    for (let offset = 0; offset < orderedSamplingGroups.length; offset += CONCURRENCY) {
      const groups = orderedSamplingGroups.slice(offset, offset + CONCURRENCY)
      const firstEpisode = completedEpisodes + 1
      const lastEpisode = completedEpisodes + groups.reduce((count, group) => count + group.length, 0)
      operation?.update({
        phase: `Starting sample groups for episodes ${firstEpisode}–${lastEpisode} of ${episodes.length}`,
        progress: { current: completedEpisodes, total: episodes.length, currentItem: 'Preparing episode plans and measured samples' },
      })
      const results = await Promise.allSettled(groups.map(processSamplingGroup))
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (rejected) throw rejected.reason
    }

    const results = episodes.map(episode => {
      const result = episodeResults.get(episode.id ?? 0)
      if (!result) throw new Error(`Preflight did not produce a result for episode ${formatMediaDisplayName(episode, request.seriesTitle)}`)
      return result
    })

    const planMetrics = aggregateShowOptimizationMetrics(results
      .filter(episode => episode.compatible && (episode.operations.length > 0 || episode.decisionStatus === 'no_savings' || episode.decisionStatus === 'no_positive_savings'))
      .map(episode => ({
        sizeBytes: episode.sourceSize,
        estimatedSavingsBytes: episode.estimatedSavingsBytes,
        savingsCoverage: episode.savingsCoverage,
      })))
    operation?.update({
      phase: 'Saving optimization review',
      progress: { percentage: 100, currentItem: 'Writing the measured review plan' },
    })
    const result: ShowTranscodePreflight = {
      measurementVersion: MEASUREMENT_VERSION,
      searchVersion: OPTIMIZATION_SEARCH_VERSION,
      preflightId,
      batchId,
      createdAt: new Date().toISOString(),
      seriesTitle: request.seriesTitle || episodes[0]?.title || 'Selected media',
      episodeCount: episodes.length,
      compatible: results.some(episode => episode.compatible),
      capabilityFingerprint,
      calibrationFingerprint,
      userApproved: false,
      episodes: results,
      estimatedSavingsBytes: planMetrics.totalEstimatedSavingsBytes,
      savingsCoverage: planMetrics.coverage,
      savingsBasis: results.some(episode => episode.savingsBasis === 'representative_video_sample_projection')
        ? results.some(episode => episode.savingsBasis === 'video_sample_encode')
          ? 'mixed_representative_sample_projection'
          : 'representative_sample_projection'
        : results.some(episode => episode.savingsBasis === 'video_sample_encode')
          ? results.filter(episode => episode.compatible && episode.operations.length > 0).every(episode => episode.savingsBasis === 'video_sample_encode')
            ? 'sample_based_projection'
            : 'mixed_sample_projection'
          : 'planned_operations',
    }
    if (capabilityFingerprint && capabilityFingerprint !== await this.getCurrentCapabilityFingerprint({ verifyEnvironment: true })) throw new Error('Transcoding capabilities changed during preflight; review it again')
    if (operation?.calibration || operation?.parameterPreview) return result
    const priorReview = await this.findLatestShowPreflight({ sourceId: request.sourceId, libraryId: request.libraryId, seriesIdentityKey: request.seriesIdentityKey, seriesTitle: request.seriesTitle, mediaItemId: request.mediaItemId, seasonNumber: request.seasonNumber })
    if (priorReview) {
      const priorApprovals = priorReview.result.sampleGroupApprovalFingerprints ?? {}
      result.sampleGroupApprovalFingerprints = Object.fromEntries([...this.getSampleGroupFingerprints(result)].filter(([groupId, fingerprint]) => priorApprovals[groupId] === fingerprint))
    }
    await operation?.waitUntilRunning()
      operation?.signal.throwIfAborted()
    operation?.beginCommit()
    const measuredResults = results.filter(plan => plan.sourceAnalysis && (plan.samplingRole || plan.decisionStatus === 'quality_threshold_unmet' || plan.decisionStatus === 'measurement_failed' || plan.decisionStatus === 'incompatible'))
    for (const plan of measuredResults) {
      const analysis = plan.sourceAnalysis!
      await getDatabase().media.updateDeepAnalysisByPath(analysis.filePath, analysis, new Date().toISOString())
      const item = episodes.find(item => item.id === plan.mediaItemId)!
      await getDatabase().media.upsertQualityScore(await getQualityAnalyzer().analyzeMediaItem(item, analysis))
    }
    if (measuredResults.length) getStatsCacheService().invalidate()
    await getDatabase().setSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`, JSON.stringify({ request, result }))
    getLoggingService().info('[TVOptimization]', `Preflight completed: preflight=${preflightId}, batch=${batchId}, series=${request.seriesIdentityKey ?? 'episode'}, episodes=${episodes.length}, samplingGroupsSelected=${samplingGroups.size}, unclassifiedProfiles=${unclassifiedSamplingProfiles}, measuredSampleRepresentatives=${results.filter(episode => episode.samplingRole === 'measured').length}, projectedEpisodes=${results.filter(episode => episode.samplingRole === 'projected').length}, insufficientEvidence=${results.filter(episode => episode.decisionStatus === 'insufficient_evidence').length}, compatible=${results.filter(episode => episode.compatible).length}, actionable=${results.filter(episode => episode.compatible && episode.operations.length > 0).length}, savingsBytes=${planMetrics.totalEstimatedSavingsBytes ?? 'unknown'}, coverage=${planMetrics.coverage}`)
    return result
    } finally {
      try {
        if (operation?.calibration && operation.preflightId) await fs.rm(this.transientSampleDirectory(operation.preflightId), { recursive: true, force: true })
      } finally {
        this.activePreflights--
        if (this.activePreflights === 0) void this.pruneMeasuredSamples()
      }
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
    const fingerprint = await new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads).hashStable(file, fileIdentity(stat))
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
    if ((preflight.result.measurementVersion !== MEASUREMENT_VERSION || preflight.result.searchVersion !== OPTIMIZATION_SEARCH_VERSION) && preflight.result.episodes.some(episode => episode.params?.measuredCandidate)) throw new Error('Measurement or search policy changed; run preflight again before queuing this plan')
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
      isOptimizationReviewQueueable(episode) && (episode.decisionStatus !== 'sample_required' || preflight.result.userApproved === true) &&
      (retryableMediaItemIds === undefined || retryableMediaItemIds.has(episode.mediaItemId))
    )
    for (const episode of queueableEpisodes) this.assertOptimStreamVideoExecution(episode)
    this.assertSampleApprovals(preflight.result)
    if (queueableEpisodes.length === 0) {
      throw new Error('No episodes have sufficient evidence for a safe optimization action.')
    }
    if (preflight.result.userApproved && preflight.result.approvalFingerprint !== this.preflightFingerprint(preflight.result)) throw new Error('Approved show plan changed; run preflight again')
    const hasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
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
    return { ...episode.options, queuePayload: { batchId: result.batchId, preflightId: result.preflightId, sourceSize: episode.sourceSize, sourceMtimeMs: episode.sourceMtimeMs, sourceSha256: episode.sourceSha256, ...(episode.optimStreamSelection ? { optimStreamSelection: episode.optimStreamSelection } : {}), params: episode.params, sourceAnalysis: episode.sourceAnalysis, targetProfile: episode.targetProfile, samplePaths: episode.samplePaths, sampleRepresentativeMediaItemId: episode.sampleRepresentativeMediaItemId ?? episode.mediaItemId, capabilityFingerprint: result.capabilityFingerprint } }
  }

  private async requireSavedReview(preflightId: string): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight }> {
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    if (!raw) throw new Error('Show transcode preflight was not found')
    const saved = this.parseSavedReview(raw, preflightId)
    assertLiveOptimizationEncoderPolicy(saved.request.options?.encoderPolicy)
    return saved
  }

  private parseSavedReview(raw: string, preflightId: string): { request: ShowTranscodeRequest; result: ShowTranscodePreflight } {
    const review = JSON.parse(raw) as { request: ShowTranscodeRequest; result: ShowTranscodePreflight }
    if (review.result.preflightId !== preflightId) throw new Error('Saved review identity does not match the requested preflight')
    return review
  }

  async getShowPreflight(preflightId: string): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight } | undefined> {
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    if (!raw) return undefined
    const preflight = this.parseSavedReview(raw, preflightId)
    return { ...preflight, result: this.withCurrentSampleApprovals(preflight.result) }
  }

  private getReviewedSampleGroup(result: ShowTranscodePreflight, episode: ShowTranscodePreflight['episodes'][number]) {
    const representativeId = episode.sampleRepresentativeMediaItemId ?? episode.mediaItemId
    const representative = result.episodes.find(plan => plan.mediaItemId === representativeId)
    if (!representative?.compatible || representative.decisionStatus !== 'sample_required' || representative.samplingRole !== 'measured' ||
        !representative.params?.measuredCandidate || !episode.params?.measuredCandidate ||
        !representative.samplePaths?.length || representative.sampleHashes?.length !== representative.samplePaths.length || representative.sampleHashes.some(hash => !hash)) return undefined
    if (episode.mediaItemId !== representativeId && (episode.samplingRole !== 'projected' || !episode.samplingGroupKey || episode.samplingGroupKey !== representative.samplingGroupKey ||
        JSON.stringify({ ...episode.params.measuredCandidate, samplePaths: undefined }) !== JSON.stringify({ ...representative.params.measuredCandidate, samplePaths: undefined }))) return undefined
    return { representative, id: JSON.stringify([representativeId, representative.sampleHashes]) }
  }

  /** Only standalone receipt-based video work may be published. Calibration
   * measures samples; its saved reviews do not authorize local full encoding. */
  private assertOptimStreamVideoExecution(episode: Partial<Pick<ShowTranscodePreflight['episodes'][number],
    'decisionStatus' | 'operations' | 'options' | 'params' | 'optimStreamSelection'>>): void {
    if (episode.optimStreamSelection) return
    if (episode.decisionStatus === 'sample_required' || episode.operations?.includes('video_transcode') ||
        episode.options?.optimizationMode === 'transcode' ||
        (episode.options?.encoder && !['copy', 'remux'].includes(episode.options.encoder)) ||
        (episode.params && episode.params.encoder !== 'copy') || episode.params?.measuredCandidate) {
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
        JSON.stringify(selection) !== JSON.stringify(issued) ||
        !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(selection.qualification))
      throw new Error('Selected recommendation does not match the saved OptimStream evidence')
  }

  private assertSampleApprovals(result: ShowTranscodePreflight): void {
    for (const episode of result.episodes) {
      if (episode.optimStreamSelection) this.assertOptimStreamSelection(episode)
      if (episode.compatible && episode.decisionStatus === 'sample_required' && !episode.optimStreamSelection && (!episode.params?.measuredCandidate || !this.getReviewedSampleGroup(result, episode))) throw new Error('A measured episode has no complete representative sample evidence; run preflight again')
    }
    const approved = new Set(this.withCurrentSampleApprovals(result).approvedSampleGroupIds)
    if ([...this.getSampleGroupFingerprints(result).keys()].some(id => !approved.has(id))) throw new Error('Review and approve every measured sample group before proceeding')
  }

  private getSampleGroupFingerprints(result: ShowTranscodePreflight): Map<string, string> {
    const groups = new Map<string, ShowTranscodePreflight['episodes']>()
    for (const episode of result.episodes) {
      if (episode.optimStreamSelection || episode.decisionStatus !== 'sample_required' || !episode.params?.measuredCandidate) continue
      const group = this.getReviewedSampleGroup(result, episode)
      if (group) groups.set(group.id, [...(groups.get(group.id) ?? []), episode])
    }
    return new Map([...groups].map(([groupId, episodes]) => {
      const fingerprintContent = [...episodes].sort((left, right) => left.mediaItemId - right.mediaItemId).map(episode => ({
        mediaItemId: episode.mediaItemId,
        sourceSha256: episode.sourceSha256,
        ...(episode.optimStreamSelection ? { optimStreamSelection: episode.optimStreamSelection } : {}),
        params: episode.params,
        options: episode.options,
        targetProfile: episode.targetProfile,
        operations: episode.operations,
        changes: episode.changes,
      }))
      return [groupId, createHash('sha256').update(JSON.stringify(fingerprintContent)).digest('hex')]
    }))
  }

  private withCurrentSampleApprovals(result: ShowTranscodePreflight): ShowTranscodePreflight {
    const current = this.getSampleGroupFingerprints(result)
    const approvedSampleGroupIds = [...current].filter(([groupId, fingerprint]) => result.sampleGroupApprovalFingerprints?.[groupId] === fingerprint).map(([groupId]) => groupId)
    return { ...result, approvedSampleGroupIds }
  }

  async setShowSampleApproval(preflightId: string, groupId: string, approved: boolean): Promise<string[]> {
    assertOptimizationArtifactsAvailable()
    const preflight = await this.requireSavedReview(preflightId)
    assertOptimizationArtifactsAvailable()
    const fingerprint = this.getSampleGroupFingerprints(preflight.result).get(groupId)
    if (!fingerprint) throw new Error('The sample group is no longer part of this review')
    const sampleGroupApprovalFingerprints = { ...preflight.result.sampleGroupApprovalFingerprints }
    if (approved) sampleGroupApprovalFingerprints[groupId] = fingerprint
    else delete sampleGroupApprovalFingerprints[groupId]
    const result = { ...preflight.result, sampleGroupApprovalFingerprints }
    if (!approved && result.userApproved) {
      result.userApproved = false
      delete result.approvedAt
      delete result.approvalFingerprint
    }
    getDatabase().compareAndSetOptimizationReview({ key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`, expected: JSON.stringify(preflight), value: JSON.stringify({ ...preflight, result }) })
    getLoggingService().info('[TVOptimization]', 'Sample group approval updated', {
      event: approved ? 'sample-group.approved' : 'sample-group.approval-revoked',
      preflightId,
      batchId: result.batchId,
      groupId,
      memberMediaItemIds: result.episodes.filter(episode => this.getReviewedSampleGroup(result, episode)?.id === groupId).map(episode => episode.mediaItemId),
    })
    return this.withCurrentSampleApprovals(result).approvedSampleGroupIds ?? []
  }

  async findLatestShowPreflight(identity: Pick<ShowTranscodeRequest, 'sourceId' | 'libraryId' | 'seriesIdentityKey' | 'seriesTitle' | 'mediaItemId' | 'seasonNumber'>): Promise<{ request: ShowTranscodeRequest; result: ShowTranscodePreflight } | undefined> {
    const savedPreflights = await getDatabase().getSettingsByPrefix(SHOW_PREFLIGHT_SETTING_PREFIX)
    const matches = Object.entries(savedPreflights)
      .flatMap(([key, raw]) => {
        try {
          const preflight = this.parseSavedReview(raw, key.slice(SHOW_PREFLIGHT_SETTING_PREFIX.length))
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
      if ((preflight.result.measurementVersion !== MEASUREMENT_VERSION || preflight.result.searchVersion !== OPTIMIZATION_SEARCH_VERSION) && preflight.request.options.optimizationMode !== 'remux_only') continue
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
      if (sameData) return { ...preflight, result: this.withCurrentSampleApprovals(preflight.result) }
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
   * Build transcoding parameters from explicit settings or measured samples.
   */
  private async getPlanningAnalysis(filePath: string, reviewed?: FileAnalysisResult): Promise<FileAnalysisResult> {
    if (reviewed && !PathUtils.arePathsEqual(reviewed.filePath, filePath)) {
      throw new Error('Reviewed source analysis belongs to a different path')
    }
    return this.analysisCache.get(filePath, () => getMediaFileAnalyzer().analyzeFile(filePath),
      reviewed ? { identity: reviewed.fileAnalysisFingerprint, value: reviewed } : undefined)
  }

  async getTranscodeParameters(filePath: string, options: TranscodeOptions = {}, reviewedAnalysis?: FileAnalysisResult, reviewedCandidate?: MeasuredCandidate): Promise<TranscodingParams> {
    assertLiveOptimizationEncoderPolicy(options.encoderPolicy)
    if ((options.optimizationMode === 'transcode' || options.optimizationMode === 'smart') && !options.encoder && options.qualityProfile && options.targetCodec && options.encoderPolicy) {
      const item = await getDatabase().media.getItemByPath(filePath)
      if (!item?.id || !item.source_id || !item.library_id) throw new Error('Measured optimization requires an authorized library item')
      const signal = new AbortController().signal
      const result = await this.preflightShowTranscode({ mediaItemId: item.id, sourceId: item.source_id, libraryId: item.library_id, options }, {
        signal, parameterPreview: true, beginCommit: () => undefined, waitUntilRunning: async () => signal.throwIfAborted(), update: () => undefined,
      })
      const plan = result.episodes[0]
      if (!plan?.compatible || !plan.params || !['sample_required', 'actionable'].includes(plan.decisionStatus ?? '')) throw new Error(plan?.reason ?? 'No validated optimization parameters are available')
      return plan.params
    }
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

    validateHdrTranscode(analysis, effectiveOptions)
    const targetCodec = effectiveOptions.targetCodec
    if (!targetCodec) throw new Error('Target video codec must be explicitly selected.')
    assertVideoCodecConversion(analysis.video?.codec, targetCodec)
    if (!effectiveOptions.qualityProfile) throw new Error('Quality profile must be explicitly selected.')
    if (!effectiveOptions.encoderPolicy) throw new Error('Encoder policy must be explicitly selected.')
    const hasManualOverrides = effectiveOptions.encoder && effectiveOptions.crf !== undefined && effectiveOptions.preset
    const measuredParameters = hasManualOverrides
      ? { encoder: effectiveOptions.encoder!, crf: effectiveOptions.crf!, preset: effectiveOptions.preset! }
      : await this.selectMeasuredParameters(filePath, effectiveOptions)
    if (!hasManualOverrides) Object.assign(effectiveOptions, measuredParameters)

    let selectedVendor: 'NVIDIA' | 'Intel' | 'AMD' | 'Apple' | 'Unknown' = 'Unknown'
    let selectedGpuIdForOptions: string | undefined
    let capabilitiesForOptions: TranscodingCapabilities | undefined
    if (effectiveOptions.useGpu || effectiveOptions.gpuId) {
      const capabilities = await this.getCapabilities()
      capabilitiesForOptions = capabilities
      const selectedGpuId = effectiveOptions.gpuId || capabilities.selectedGpuId
      selectedGpuIdForOptions = selectedGpuId || undefined
      if (!selectedGpuId) {
        throw new Error('GPU acceleration requested, but no GPU is selected. Select a verified GPU or disable GPU acceleration.')
      }
      const matchedGpu = capabilities.gpus.find(gpu => gpu.id === selectedGpuId)
      if (!matchedGpu) {
        throw new Error(`Requested GPU ID "${selectedGpuId}" is not available on the machine.`)
      }
      selectedVendor = matchedGpu.vendor
      if (selectedVendor === 'Unknown') {
        throw new Error(`GPU acceleration is not supported for GPU: "${matchedGpu.name}".`)
      }
    }

    let expectedEncoder = ''
    if (effectiveOptions.useGpu || effectiveOptions.gpuId) {
      expectedEncoder = getHardwareEncoder(selectedVendor, targetCodec) ?? ''
      if (!expectedEncoder) throw new Error(`${selectedVendor} hardware encoding does not support ${targetCodec.toUpperCase()} in this workflow.`)
    } else {
      const requested = measuredParameters.encoder
      const defaultEncoder = getOptimizationVideoCodec(targetCodec).softwareEncoder
      expectedEncoder = requested && isMeasuredSoftwareEncoder(requested) && ENCODER_PROBES[requested].codec === targetCodec ? requested : defaultEncoder
      if (expectedEncoder !== defaultEncoder && !(await this.getCapabilities()).deviceEncoders.software?.includes(expectedEncoder)) {
        throw new Error('The selected software encoder is unavailable')
      }
    }
    if (capabilitiesForOptions && !capabilitiesForOptions.deviceEncoders[selectedGpuIdForOptions ?? '']?.includes(expectedEncoder)) {
      throw new Error(`The selected device does not support ${targetCodec.toUpperCase()} encoding.`)
    }

    const summary = 'Explicit measured transcoding parameters'
    const videoCodec = measuredParameters.encoder
    const crf = measuredParameters.crf
    const preset = measuredParameters.preset
    const expectedSizeReduction: string | undefined = undefined
    const warnings: string[] = []

    if (!videoCodec) throw new Error('Video encoder must be explicitly selected.')
    if (crf === undefined) throw new Error('Video quality value must be explicitly selected.')
    if (!preset) throw new Error('Encoder preset must be explicitly selected.')

    const measuredEvidence = reviewedCandidate ?? ('measuredCandidate' in measuredParameters ? measuredParameters.measuredCandidate : undefined)
    if (measuredEvidence) {
      const point = { encoder: videoCodec, gpuId: selectedGpuIdForOptions, preset, quality: crf,
        measuredRateControlMode: effectiveOptions.measuredRateControlMode, measuredBitDepth: effectiveOptions.measuredBitDepth,
        measuredEncoderControl: effectiveOptions.measuredEncoderControl }
      const key = candidateEncodingKey(point)
      if (key !== candidateEncodingKey(measuredEvidence) ||
          !isOptimStreamCatalogueCoordinate(targetCodec, point)) {
        throw new Error('Reviewed measured encoder coordinates do not match the current command; run preflight again')
      }
    } else {
      if (effectiveOptions.measuredRateControlMode || effectiveOptions.measuredBitDepth !== undefined || effectiveOptions.measuredEncoderControl) {
        throw new Error('A measured encoder setting requires reviewed sample evidence')
      }
      const encoderSpec = measuredOptimizationEncoderSpec(videoCodec, targetCodec)
      const qualityDomain = APP_CONFIG.transcoding.sampleQualityDomains[encoderSpec.qualityDomain]
      if (!Number.isInteger(crf) || crf < Math.min(...qualityDomain) || crf > Math.max(...qualityDomain)) throw new Error('Invalid video quality value: ' + String(crf))
      if (!encoderSpec.presets.includes(preset)) throw new Error('Invalid encoder preset: ' + preset)
    }
    if (videoCodec !== expectedEncoder) throw new Error(`Selected encoder "${videoCodec}" does not match the verified ${targetCodec} encoder "${expectedEncoder}".`)
    const finalCrf = crf
    const finalPreset = preset
    const usesSelectedHardwareEncoder = Boolean(selectedGpuIdForOptions)

    const resolvedOptions: TranscodeOptions = {
      ...effectiveOptions,
      targetCodec,
      useGpu: usesSelectedHardwareEncoder,
      gpuId: usesSelectedHardwareEncoder ? selectedGpuIdForOptions : undefined,
      gpuDeviceSelector: usesSelectedHardwareEncoder ? capabilitiesForOptions?.gpus.find(gpu => gpu.id === selectedGpuIdForOptions)?.encoderDeviceSelector : undefined,
      encoder: videoCodec,
      crf: finalCrf,
      preset: finalPreset
    }

    const ffmpegArgs = TranscodeCommandFactory.buildCommandTemplate(usesSelectedHardwareEncoder ? selectedVendor : undefined, resolvedOptions, analysis, resolveOutputExtension(filePath, resolvedOptions))

    const plan = buildStreamSelectionPlan(analysis, resolvedOptions)
    const expectedAudioCount = plan.audioStreamIndexes.length
    const expectedSubtitleCount = plan.subtitleStreamIndexes.length

    return {
      summary,
      ffmpegArgs,
      expectedSizeReduction,
      warnings,
      encoder: videoCodec,
      crf: finalCrf,
      preset: finalPreset,
      measuredCandidate: measuredEvidence,
      sourceHdrFormat: analysis.video?.hdrFormat,
      expectedAudioCount,
      expectedSubtitleCount,
      audioTracks: analysis.audioTracks,
      subtitleTracks: analysis.subtitleTracks
    }
  }

  /**
   * Run a transcode job
   */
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
        sampleRepresentativeMediaItemId: queuePayload.sampleRepresentativeMediaItemId,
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
        if (!matchesOptimizationScope(item, review.request) || !episode?.compatible || !['actionable', 'sample_required'].includes(episode.decisionStatus ?? '') || (!episode.optimStreamSelection && !episode.sourceSha256) || JSON.stringify(this.reviewedExecutionOptions(review.result, episode)) !== JSON.stringify(options)) throw new Error('Queued optimization no longer matches its saved reviewed plan')
        this.assertOptimStreamVideoExecution(episode)
        if (episode.decisionStatus === 'sample_required') {
          if (review.result.userApproved !== true || review.result.approvalFingerprint !== this.preflightFingerprint(review.result)) throw new Error('Measured optimization approval is stale; run preflight again')
          this.assertSampleApprovals(review.result)
        }
      } else if (options.optimizationMode === 'transcode' || options.optimizationMode === 'smart') throw new Error('Optimization execution requires a reviewed library preflight')
      if (selection && (!process.env.OPTIMSTREAM_EXECUTABLE || !queuePayload?.preflightId)) throw new Error('Selected execution requires the installed OptimStream and saved review')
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
      this.assertOptimStreamVideoExecution({ params, optimStreamSelection: selection })
      const hasTiming = (stream: { durationMs?: number; timestampPrecisionMs?: number } | undefined): boolean => Boolean(stream && Number.isFinite(stream.durationMs) && stream.durationMs! > 0 && Number.isFinite(stream.timestampPrecisionMs) && stream.timestampPrecisionMs! > 0)
      // Re-measure legacy review evidence if it lacks stream timing; keep the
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
      const measured = params.measuredCandidate
      if (measured?.metricBasis?.qualityContract === 'uncalibrated' &&
          (!measured.finalistValidation?.plan.independent || candidateEncodingKey(measured.finalistValidation.measurement) !== candidateEncodingKey(measured)))
        throw new Error('Missing source-bound independent finalist for approved output; source preserved')
      const predictedOutputBytes = measured && sourceAnalysis.durationMs && !measured.incompleteMeasurement
        ? projectMeasuredOutputBytes(sourceAnalysis.durationMs / 1000, measured.outputBytes + plannedNonVideoBytesPerSecond(sourceAnalysis, options) * measured.sampledDurationSeconds, measured.sampledDurationSeconds)
        : null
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
        predictedOutputBytes,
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
      let selectedExecutionReport: unknown
      let success: boolean
      if (selection) {
        try {
          const receipt = await runOptimStreamSelectedExecution(process.env.OPTIMSTREAM_EXECUTABLE!, {
            protocolVersion: 2, operation: 'encode-selection', sourcePath: inputPath, outputPath: tempPath,
            expectedSourceKey: selection.sourceKey, selection,
          }, selectedExecutionDirectory!, { signal: controller.signal, onProgress: phase => onProgress?.({ percent: 0, status: 'encoding', phase }) })
          if (receipt.error) throw new Error(receipt.error.message)
          if (receipt.report?.encoding?.status !== 'verified-output') throw new Error('OptimStream did not qualify the selected output')
          selectedExecutionReport = receipt.report
          success = true
        } catch (error) {
          if (error instanceof OptimStreamProcessUnconfirmedError) throw new OptimStreamTerminationError(error)
          throw error
        }
      } else success = await this.fullFileEncoder.encode({ binary: getMediaFileAnalyzer().getFFmpegPath(),
        inputPath, outputPath: tempPath, template: params.ffmpegArgs ?? [], outputMode: 'reserved',
        maxOutputBytes: options.maxOutputBytes, signal: controller.signal, durationMs: timingAnalysis.durationMs, onProgress: (p) => {
          onProgress?.({
            percent: p.percent,
            fps: p.fps,
            speed: p.speed,
            eta: p.eta,
            status: 'encoding'
          })
        } })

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
      const playbackVerification = queuePayload?.targetProfile ? evaluatePlaybackTarget(queuePayload.targetProfile, outputAnalysis) : undefined
      if (playbackVerification && !isCompatibleWithPlaybackPolicy(options.playbackPolicy ?? 'direct-play', playbackVerification)) throw new Error('Verified output is incompatible with the approved playback policy')
      controller.signal.throwIfAborted()
      if (await sha256File(inputPath) !== sourceSha256) throw new Error('Source file changed during transcoding')

      let outputQualityVerification: Awaited<ReturnType<MeasuredOptimizationService['verifyOutputQuality']>> | undefined
      if (params.measuredCandidate && !selection) {
        const sourceVideoDurationMs = timingAnalysis.video?.durationMs
        if (sourceVideoDurationMs === undefined) throw new Error('Complete video stream timestamps are required before activation')
        if (!options.qualityProfile) throw new Error('Measured optimization has no quality profile')
        if (queuePayload && !queuePayload?.preflightId) throw new Error('Approved measured optimization has no saved review identity')
        if (stats.size > sourceStat.size) throw new Error(`Verified output exceeds the original size (${stats.size} > ${sourceStat.size} bytes)`)
        const verificationDirectory = await createOptimStreamScratch({ candidateRoots: [app.getPath('userData'), tempBaseDir] })
        let verificationTerminationUnconfirmed = false
        try {
        getLoggingService().info('[TVOptimization]', 'Actual output quality verification started', {
          event: 'output-verification.started',
          batchId: queuePayload?.batchId,
          preflightId: queuePayload?.preflightId,
          mediaItemId,
          sampleRepresentativeMediaItemId: queuePayload?.sampleRepresentativeMediaItemId,
          sourceBytes: sourceStat.size,
          outputBytes: stats.size,
          qualityProfile: options.qualityProfile,
        })
        const outputVerificationStartedAt = performance.now()
        const verificationRequest: OutputQualityVerificationRequest = {
          sourcePath: inputPath,
          outputPath: tempPath,
          outputDirectory: verificationDirectory,
          durationMs: sourceVideoDurationMs,
          qualityProfile: options.qualityProfile,
          approvedFinalist: params.measuredCandidate.finalistValidation,
          referenceFilter: grainReferenceFilter(options),
          referenceInputArgs: options.targetConversion?.inputArgs,
          signal: controller.signal,
          onProgress: phase => {
            getLoggingService().info('[TVOptimization]', 'Actual output verification progress', {
              event: 'output-verification.progress',
              batchId: queuePayload?.batchId,
              preflightId: queuePayload?.preflightId,
              mediaItemId,
              sampleRepresentativeMediaItemId: queuePayload?.sampleRepresentativeMediaItemId,
              phase,
            })
            onProgress?.({ percent: 100, status: 'verifying', phase })
          },
        }
        // Migration seam: an explicitly installed OptimStream owns quality verification.
        // Remove the in-process branch after matched-media cutover qualification.
        const executable = process.env.OPTIMSTREAM_EXECUTABLE
        if (executable) {
          const { signal, onProgress: verificationProgress, approvedFinalist, ...request } = verificationRequest
          if (!approvedFinalist) throw new Error('Missing independent approved finalist')
          const analyzer = getMediaFileAnalyzer()
          const ffprobe = analyzer.getFFprobePath()
          if (!ffprobe) throw new Error('FFprobe is unavailable for external quality verification')
          const receipt = await runOptimStreamVerification(executable, {
            ...request, approvedFinalist, protocolVersion: 1, operation: 'verify-output', measurementVersion: MEASUREMENT_VERSION,
            ffmpegPath: PathUtils.resolveExecutablePath(analyzer.getFFmpegPath()),
            ffprobePath: PathUtils.resolveExecutablePath(ffprobe),
          }, { signal, onProgress: verificationProgress })
          if ('error' in receipt) {
            if (receipt.error.kind === 'quality-regression') throw new FullOutputQualityRegressionError(receipt.error.message)
            throw new Error(receipt.error.message)
          }
          outputQualityVerification = receipt.report
        } else {
          outputQualityVerification = await this.measuredOptimizationService.verifyOutputQuality(verificationRequest)
        }
        getLoggingService().info('[TVOptimization]', 'Actual output quality verification completed', {
          event: 'output-verification.completed',
          batchId: queuePayload?.batchId,
          preflightId: queuePayload?.preflightId,
          mediaItemId,
          sampleRepresentativeMediaItemId: queuePayload?.sampleRepresentativeMediaItemId,
          durationMs: Math.round(performance.now() - outputVerificationStartedAt),
          outputBytes: stats.size,
          verifiedSavingsBytes: sourceStat.size - stats.size,
          ...outputQualityVerification,
        })
        } catch (error) {
          const failure = error instanceof OptimStreamProcessUnconfirmedError ? new OptimStreamTerminationError(error) : error
          verificationTerminationUnconfirmed = failure instanceof OptimStreamTerminationError
          throw failure
        } finally {
          if (!verificationTerminationUnconfirmed) await cleanOptimStreamScratch(verificationDirectory)
        }
      }

      const outputStreamPolicy = { sourceAnalysis, timingAnalysis, outputAnalysis, options, params }
      if (selection) {
        // The validated engine receipt already covers strict decoding of this staged output.
        verifyCompletedOutputMetadata({ ...outputStreamPolicy, codecDecision: 'optimstream-receipt' })
      } else {
        await verifyCompletedOutputStreams({
          ...outputStreamPolicy, runner: new ChildProcessMeasurementRunner(),
          binary: getMediaFileAnalyzer().getFFmpegPath()!, outputPath: tempPath, signal: controller.signal,
        })
      }

      // Guard against size inflation for replacement modes: if transcoded result is larger than source, abort replacement
      if ((effectiveOutputMode === 'quarantine-replace' || effectiveOutputMode === 'replace') && stats.size > sourceStat.size) {
        throw new Error(`Transcoded output (${Math.round(stats.size / (1024 * 1024))} MB) is larger than original source (${Math.round(sourceStat.size / (1024 * 1024))} MB). Aborting replacement to protect storage.`)
      }
      await db.mediaRemuxJobs.update(optimizationJobId!, { status: 'verified', actualOutputBytes: stats.size, outputDurationMs: outputAnalysis.durationMs, outputAnalysis: JSON.stringify({ ...outputAnalysis, qualityVerification: outputQualityVerification, selectedExecutionReport, playbackVerification }) })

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
        sampleRepresentativeMediaItemId: queuePayload.sampleRepresentativeMediaItemId,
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
        sampleRepresentativeMediaItemId: failedQueuePayload.sampleRepresentativeMediaItemId,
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

  /** Samples contain video only; combine observed video with the explicit retained-stream plan. */
  private withPlannedSampleStreams(source: FileAnalysisResult, sample: FileAnalysisResult, options: TranscodeOptions): FileAnalysisResult {
    const streams = buildStreamSelectionPlan(source, options)
    const conversions = options.targetConversion?.audio ?? options.audioConversions ?? []
    if (sample.overallBitrateKbps === undefined) throw new Error('Measured sample bitrate is required')
    return {
      ...sample,
      overallBitrateKbps: sample.overallBitrateKbps + plannedNonVideoBytesPerSecond(source, options) * 8 / 1000,
      audioTracks: source.audioTracks.filter(track => streams.audioStreamIndexes.includes(track.index)).map(track => {
        const conversion = conversions.find(candidate => candidate.sourceIndex === track.index)
        return conversion ? { ...track, codec: conversion.codec, bitrateKbps: conversion.bitrateKbps ?? track.bitrateKbps } : track
      }),
      subtitleTracks: source.subtitleTracks.filter(track => streams.subtitleStreamIndexes.includes(track.index)),
    }
  }

  async selectMeasuredParameters(
    filePath: string,
    options: TranscodeOptions,
    sampleDirectory?: string,
    signal?: AbortSignal,
    onProgress?: (phase: string) => Promise<void> | void,
    onMeasuredCandidates?: (candidates: MeasuredCandidate[], complete: boolean, calibrationScopeKey?: string, maximumRate?: number, rateLimits?: EncoderRateLimits,
      deviceFingerprints?: Readonly<Record<string, string>>) => Promise<void>,
    previouslyMeasured: MeasuredCandidate[] = [],
    measurementComplete = false,
    previouslyMeasuredSamples: MeasuredCandidateSample[] = [],
    onMeasuredSample?: (sample: MeasuredCandidateSample) => Promise<string | void>,
    sourcePreparation: MeasurementSourcePreparation = { samples: [] },
    onSourcePrepared?: (preparation: MeasurementSourcePreparation) => Promise<void>,
    searchContext?: { preflightId: string; batchId: string; mediaItemId: number; groupKey?: string; sourceId?: string; libraryId?: string; mediaType?: MediaItem['type']; activeCalibration?: OptimizationCalibrationEntry[]; calibration?: boolean; onCalibrationApplicability?: (evidence: CalibrationPriorApplicability) => void },
    sourceSha256?: string,
    reviewedAnalysis?: FileAnalysisResult,
    reviewCheckpoint?: CachedMeasurement,
  ): Promise<Pick<TranscodingParams, 'encoder' | 'crf' | 'preset' | 'measuredCandidate'> & Pick<TranscodeOptions, 'gpuId' | 'useGpu' | 'measuredRateControlMode' | 'measuredBitDepth' | 'measuredEncoderControl'>> {
    if (!options.targetCodec) throw new Error('Measurement requires a target codec')
    if (!options.qualityProfile) throw new Error('Measurement requires a quality profile')
    if (!options.encoderPolicy) throw new Error('Measurement requires an encoder policy')
    signal?.throwIfAborted()
    await ensureOptimStreamWindowsAffinity()
    signal?.throwIfAborted()
    const analysis = await this.getPlanningAnalysis(filePath, reviewedAnalysis)
    if (!analysis.success || !analysis.video || !analysis.durationMs) throw new Error(analysis.error || 'Complete media analysis is required for measurement')
    const durationMs = analysis.durationMs
    assertGrainPolicySource(options, analysis.video)
    assertVideoCodecConversion(analysis.video.codec, options.targetCodec)
    if (!analysis.video.frameRate) throw new Error('A source frame rate is required for measured quality analysis')
    const activeCalibration = searchContext?.activeCalibration ?? await this.loadOptimizationCalibration()
    const media = !searchContext && activeCalibration.length ? await getDatabase().media.getItemByPath(filePath) : undefined
    const sourceId = searchContext?.sourceId ?? media?.source_id
    const libraryId = searchContext?.libraryId ?? media?.library_id
    const mediaType = searchContext?.mediaType ?? media?.type
    const capabilities = await this.getCapabilities()
    const devices = verifiedOptimizationDevices(options.targetCodec, capabilities)
      .filter(device => supportsGrainPolicyEncoder(device.encoder, grainPolicy(options)))
    const software = devices.find(device => device.gpuId === undefined)
    const hardware = devices.filter((device): device is { encoder: string; gpuId: string } => device.gpuId !== undefined)
    const selectedHardware = hardware.find(device => device.gpuId === (options.gpuId || capabilities.selectedGpuId))
    if (options.encoderPolicy === 'hardware') {
      if (!selectedHardware) throw new Error(`Select verified hardware supporting ${options.targetCodec.toUpperCase()} for measurement`)
    }
    if (options.encoderPolicy === 'software' && !software) throw new Error(`Verified software encoding for ${options.targetCodec.toUpperCase()} is unavailable`)
    const measuredCandidates = [...previouslyMeasured]
    // A direct job needs measured parameters, not persisted review artifacts.
    const ephemeral = !searchContext?.calibration && !sampleDirectory && !onMeasuredCandidates &&
      !onMeasuredSample && !onSourcePrepared && !previouslyMeasuredSamples.length
    let measuredSamples = [...previouslyMeasuredSamples]
    let probeAdmission: ReturnType<typeof createOptimStreamControlVerification> | undefined
    const scratchOptions = { candidateRoots: [app.getPath('userData')], mode: searchContext?.calibration ? 'system' as const : 'auto' as const }
    const outputDirectory = sampleDirectory ?? await createOptimStreamScratch(scratchOptions)
    const referenceDirectory = !searchContext?.calibration && sampleDirectory ? await createOptimStreamScratch(scratchOptions) : outputDirectory
    const referenceClips = searchContext?.calibration ? undefined : createMeasurementReferenceCache(referenceDirectory)
    let referenceTerminationUnconfirmed = false
    const observeCandidatePackets = searchContext?.calibration || ephemeral ? undefined : createCandidatePacketCollisionObserver(
      samplePath => getMediaFileAnalyzer().getGeneratedSampleVideoPacketIdentity(samplePath, outputDirectory, signal),
    )
    try {
      const sourceStat = await fs.stat(filePath, { bigint: true })
      const stat = await fs.stat(filePath)
      await fs.mkdir(outputDirectory, { recursive: true })
      const sampleDurationSeconds = options.measurementSampleDurationSeconds ?? APP_CONFIG.transcoding.searchSampleDurationSeconds
      const samplePositions = options.measurementSamplePositions ?? APP_CONFIG.transcoding.samplePositions
      const sampleSeconds = Math.min(analysis.durationMs / 1000, sampleDurationSeconds * samplePositions.length)
      const maximumOutputBytesPerSecond = Math.min(options.maxOutputBytes ?? stat.size, stat.size) / (durationMs / 1000) - plannedNonVideoBytesPerSecond(analysis, options)
      const plannedBitrate = options.targetConversion?.maximumVideoBitrate
      const sourceSoftwareRate = getSoftwareSourceRateLimitKbps(analysis)
      const rateLimits: EncoderRateLimits = Object.fromEntries(devices.map(device => [device.encoder,
        plannedBitrate ?? (device.gpuId === undefined && sourceSoftwareRate !== undefined ? sourceSoftwareRate * 1000 : undefined)]))
      const measurementFingerprint = await this.measuredOptimizationService.getMeasurementFingerprint(signal)
      const legacyCapabilityFingerprint = this.capabilityService.getCapabilitySnapshotFingerprint(capabilities)
      const deviceFingerprints = Object.fromEntries(devices.map(device => {
        const gpu = device.gpuId === undefined ? undefined : capabilities.gpus.find(entry => entry.id === device.gpuId)
        if (device.gpuId !== undefined && !gpu) throw new Error(`Verified encoder device ${device.gpuId} disappeared while building calibration identity`)
        const runtime = gpu ? {
          id: gpu.id, name: gpu.name, vendor: gpu.vendor, driverVersion: gpu.driverVersion,
          encoderDeviceSelector: gpu.encoderDeviceSelector, renderDevicePath: gpu.renderDevicePath,
          encoders: capabilities.deviceEncoders[gpu.id] ?? [],
        } : { software: true, platform: process.platform, architecture: process.arch }
        return [candidateDeviceKey(device), createHash('sha256').update(JSON.stringify({ encoder: device.encoder, runtime, measurementFingerprint })).digest('hex')]
      }))
      const outputExtension = resolveOutputExtension(filePath, options)
      const targetProfile = options.targetProfileId ? await getDatabase().playbackTargetProfiles.get(options.targetProfileId) : undefined
      const calibrationScopeKey = sourceId && libraryId && mediaType ? JSON.stringify({
        sourceId,
        libraryId,
        mediaType,
        sourceCodec: normalizeVideoCodec(analysis.video.codec),
        hdrFormat: analysis.video.hdrFormat ?? 'SDR',
        bitDepth: analysis.video.bitDepth,
        dolbyVisionProfile: analysis.video.dolbyVisionProfile,
        targetCodec: options.targetCodec,
        playbackPolicy: options.playbackPolicy ?? 'allow-transcoding',
        targetProfileMode: options.targetProfileMode,
        targetProfile,
        sourceWidth: analysis.video.width,
        sourceHeight: analysis.video.height,
        sourceFrameRate: analysis.video.frameRate,
        sourceColorSpace: analysis.video.colorSpace,
        sourceColorTransfer: analysis.video.colorTransfer,
        sourceColorPrimaries: analysis.video.colorPrimaries,
        sourcePixelFormat: analysis.video.pixelFormat,
        measurementVersion: MEASUREMENT_VERSION,
        searchVersion: OPTIMIZATION_SEARCH_VERSION,
        measurementFingerprint,
        sampleDurationSeconds,
        samplePositions,
        qualityGates: APP_CONFIG.transcoding.qualityGates,
        sampleQualityDomains: APP_CONFIG.transcoding.sampleQualityDomains,
        outputExtension,
        targetHdrFormat: options.targetHdrFormat,
        customArgs: options.customArgs,
        videoFilter: grainReferenceFilter(options),
        ...(grainPolicy(options) === 'remove' ? { grainPolicy: 'remove' } : {}),
        inputArgs: options.targetConversion?.inputArgs,
        rateControl: plannedBitrate === undefined ? 'encoder-source-dependent' : 'target-bounded',
        targetWidth: options.targetConversion?.width,
        targetHeight: options.targetConversion?.height,
        targetBitDepth: options.targetConversion?.bitDepth,
        targetVideoProfile: options.targetConversion?.profile,
        targetVideoLevel: options.targetConversion?.level,
        targetConversionHdr: options.targetConversion?.hdrFormat,
      }) : undefined
      const calibration = scopedCalibrationEntries(activeCalibration, calibrationScopeKey, rateLimits, deviceFingerprints, legacyCapabilityFingerprint)
      const calibrationPrior = { entries: calibration, targetCodec: options.targetCodec, maximumOutputBytesPerSecond }
      const scopedDevices = options.encoderPolicy === 'automatic' ? devices : devices.filter(device =>
        options.encoderPolicy !== 'hardware' && device.gpuId === undefined ||
        options.encoderPolicy !== 'software' && device.gpuId !== undefined && device.gpuId === selectedHardware?.gpuId)
      const nativeDepth = options.targetConversion?.bitDepth ?? analysis.video.bitDepth
      const measurementDepth: 8 | 10 | undefined = nativeDepth === 8 || nativeDepth === 10 ? nativeDepth : undefined
      const baseLadder: CandidateEncodingParameters[] = searchContext?.calibration
        ? devices.flatMap(device => buildCandidateLadder(options.targetCodec!, device.gpuId === undefined ? 'software' : 'hardware', device.encoder).map(candidate => ({ ...candidate, gpuId: device.gpuId, measuredBitDepth: measurementDepth })))
        : buildMeasuredSearchCatalogue(buildJointComparisonLadder(options.targetCodec, scopedDevices, true))
          .filter(point => !point.measuredRateControlMode || !options.targetConversion)
          .map(point => ({ ...point, measuredBitDepth: measurementDepth }))
      const searchWindows = await this.measuredOptimizationService.planTuningWindows({ inputPath: filePath, durationMs,
        positions: samplePositions, windowSeconds: sampleDurationSeconds, signal })
      const controlWindow = searchWindows[0]
      const smoke = (candidate: CandidateEncodingParameters, requestSignal: AbortSignal) => {
        const options = optionsForCandidate(candidate)
        const args = TranscodeCommandFactory.buildMeasuredAdmissionTemplate(options, analysis)
        return this.measuredOptimizationService.verifyEncoderFrameProduction(candidate, args, filePath, controlWindow, requestSignal)
      }
      const metricEligibility = assessOptimizationMetricBasis(analysis.video)
      const ladder = searchContext?.calibration || !measurementDepth || options.targetConversion || !baseLadder.length || metricEligibility.status !== 'supported'
        ? baseLadder
        : buildOptimStreamControlCatalogue(baseLadder, measurementDepth, metricEligibility.metricBasis.domain === 'sdr', grainPolicy(options))
      const calibrationSeeds = eligibleCalibrationSeeds(ladder, calibrationPrior.entries, options.qualityProfile, calibrationPrior.targetCodec, calibrationPrior.maximumOutputBytesPerSecond, measurementDepth, metricEligibility.status === 'supported' ? metricEligibility.metricBasis : undefined)
      if (!ladder.length) throw new Error('No verified optimization candidates are available')
      if (!searchContext?.calibration && searchContext?.onCalibrationApplicability) {
        searchContext.onCalibrationApplicability({
          scopeFingerprint: calibrationScopeKey === undefined ? undefined : createHash('sha256').update(calibrationScopeKey).digest('hex'),
          scopeMatchedCount: calibrationScopeKey === undefined ? 0 : activeCalibration.filter(entry => entry.scopeKey === calibrationScopeKey).length,
          scopedPriorCount: calibration.length,
          rateLimits,
          maximumOutputBytesPerSecond,
          eligibleSeeds: calibrationSeeds,
        })
      }
      const optimSourceIdentity = await hashOptimStreamSourceIdentity(filePath, sourceStat, signal)
      const observationScope = !searchContext?.calibration && !options.targetConversion && !options.customArgs?.length &&
        metricEligibility.status === 'supported' ? optimStreamMeasurementScope({
          sourceSha256: optimSourceIdentity.sha256, measurementVersion: MEASUREMENT_VERSION,
          capabilityFingerprint: legacyCapabilityFingerprint, measurementFingerprint,
          metricBasis: metricEligibility.metricBasis,
          windows: searchWindows,
          outputExtension, grainPolicy: grainPolicy(options), referenceFilter: grainReferenceFilter(options),
        }) : undefined
      const sizeRejectionSource = observationScope && metricEligibility.status === 'supported'
        ? optimStreamWarmSource(optimSourceIdentity.sha256, analysis.video,
          [MEASUREMENT_VERSION, legacyCapabilityFingerprint, measurementFingerprint, metricEligibility.metricBasis, outputExtension,
            ...(grainPolicy(options) === 'remove' ? [grainPolicy(options), grainReferenceFilter(options)] : [])],
          stat.size * 1000 / durationMs) : undefined
      const warmSource = grainPolicy(options) === 'preserve' ? sizeRejectionSource : undefined
      const observationStore = observationScope ? createCanonicalOptimStreamObservationStore(app.getPath('userData')) : undefined
      // Exact pathless metrics are shared with CLI, but never replace the
      // review's verified sample artifacts or current playback evidence.
      const warmStarts = !measurementComplete && observationStore && maximumOutputBytesPerSecond > 0
        ? await observationStore.readSameSourceWarmStarts(optimSourceIdentity.sha256, maximumOutputBytesPerSecond) : []
      const transferHistory = warmSource && observationStore && !measurementComplete && maximumOutputBytesPerSecond > 0
        ? await observationStore.readTransferObservations(warmSource, 'desktop-review', maximumOutputBytesPerSecond) : []
      const attemptLimit = options.measurementCandidateBudget
      if (attemptLimit !== undefined && (!Number.isInteger(attemptLimit) || attemptLimit <= 0)) throw new Error('Measured candidate budget must be a positive integer')
      const maximumCandidates = searchContext?.calibration ? ladder.length : Math.min(ladder.length, attemptLimit ?? ladder.length)
      const { tuningDeadline: deadline, searchSignal, validationSignal } =
        createOptimizationTimeBudget(undefined, { parentSignal: signal })
      const search = createOptimizationEngine(deadline)
      const candidateDomain = [...new Map(ladder.map(candidate => [candidateDeviceKey(candidate), candidate])).values()].map(device => {
        const candidates = ladder.filter(candidate => candidateDeviceKey(candidate) === candidateDeviceKey(device))
        return {
          encoder: device.encoder,
          gpuId: device.gpuId,
          presets: [...new Set(candidates.map(candidate => candidate.preset))],
          qualities: [...new Set(candidates.map(candidate => candidate.quality))].sort((left, right) => left - right),
          candidateCount: candidates.length,
        }
      })
      getLoggingService().info('[TVOptimization]', 'Measured candidate search started', {
        event: 'candidate-search.started',
        qualityProfile: options.qualityProfile,
        encoderPolicy: options.encoderPolicy,
        targetCodec: options.targetCodec,
        sourcePath: filePath,
        preflightId: searchContext?.preflightId,
        batchId: searchContext?.batchId,
        mediaItemId: searchContext?.mediaItemId,
        groupKey: searchContext?.groupKey,
        scratchDevice: String((await fs.stat(referenceDirectory, { bigint: true })).dev),
        sampleDevice: String((await fs.stat(outputDirectory, { bigint: true })).dev),
        candidateDomain,
        previouslyMeasuredCount: measuredCandidates.length,
        scopedPriorCount: calibration.length,
        automaticPresetSelection: options.encoderPolicy === 'automatic' && !searchContext?.calibration ? candidateDomain.map(device => ({ encoder: device.encoder, gpuId: device.gpuId, presets: device.presets })) : undefined,
      })
      const attempted = new Set(measuredCandidates.map(candidateEncodingKey))
      const probeWallMs = new Map<string, number>()
      let failedProbes = 0
      function optionsForCandidate(candidate: CandidateEncodingParameters): TranscodeOptions {
        return TranscodeCommandFactory.resolveMeasuredCandidateOptions(candidate, capabilities.gpus, options)
      }
      const sizeLowerBounds: OptimStreamSizeLowerBound[] = []
      if (ephemeral && !measurementComplete && observationStore && observationScope && metricEligibility.status === 'supported') {
        const exact = await observationStore.readExact(observationScope, ladder, metricEligibility.metricBasis, 'desktop-review',
          maximumOutputBytesPerSecond, point => TranscodeCommandFactory.buildMeasuredCandidateTemplate(optionsForCandidate(point), analysis, outputExtension), attempted)
        for (const { candidate, dispatchWallMs } of exact.measurements) {
          measuredCandidates.push(candidate)
          const key = candidateEncodingKey(candidate)
          attempted.add(key)
          if (dispatchWallMs !== undefined) probeWallMs.set(key, dispatchWallMs)
        }
        for (const bound of exact.sizeLowerBounds) {
          sizeLowerBounds.push(bound)
          attempted.add(candidateEncodingKey(bound))
        }
      }
      const admission = probeAdmission = createOptimStreamControlVerification(smoke, measuredCandidates, measurementDepth, outcome => {
        getLoggingService().info('[TVOptimization]', 'Encoder combination verification', { event: 'candidate-search.combination-preflight', ...outcome })
      })
      const budgetReached = () => !searchContext?.calibration && (search.noProbeFits || !admission.hasMeasurementSlot(maximumCandidates) && attempted.size < ladder.length)
      const buildCandidates = (parameters: CandidateEncodingParameters[]) => parameters.map(candidate => {
        const candidateOptions = optionsForCandidate(candidate)
        return { ...candidate, outputBytes: 0, sampledDurationSeconds: 0, encodingDurationMs: 0, vmafMean: 0, vmafP5: 0, cambiMean: 0, ffmpegArgs: TranscodeCommandFactory.buildMeasuredCandidateTemplate(candidateOptions, analysis, resolveOutputExtension(filePath, candidateOptions)) }
      })
      const validateSample = async (samplePath: string, requestSignal = searchSignal): Promise<string[]> => {
        const sample = await getMediaFileAnalyzer().analyzeCompleteFile(samplePath, { scanBitrate: true, detectVolume: false, signal: requestSignal })
        requestSignal?.throwIfAborted()
        if (!sample.success) throw new Error(sample.error || 'Sample playback analysis failed')
        const blockers: string[] = []
        try { verifyPlannedVideo(sample, options) } catch (error) { blockers.push(getErrorMessage(error)) }
        if (targetProfile && options.playbackPolicy !== 'allow-transcoding' && options.targetProfileMode !== 'advisory') {
          const evaluation = evaluatePlaybackTarget(targetProfile, this.withPlannedSampleStreams(analysis, sample, options))
          const findings = options.playbackPolicy === 'direct-play' ? Object.values(evaluation.findings) : [evaluation.findings.container, evaluation.findings.video, evaluation.findings.hdr, evaluation.findings.network, evaluation.findings.subtitle]
          for (const finding of findings) {
            if (finding.status === 'incompatible') blockers.push(`${finding.rule}: ${finding.evidence}`)
          }
        }
        return blockers
      }
      // The installed optimizer accepts fresh reviews and fully scored
      // candidate and partial-window checkpoints. Conversion contracts remain
      // on the existing route during migration.
      const externalOptimizer = process.env.OPTIMSTREAM_EXECUTABLE
      const freshReview = !measurementComplete && !previouslyMeasured.length && !previouslyMeasuredSamples.length &&
        !sourcePreparation.samples.length && onMeasuredSample && onSourcePrepared
      const completedReviewKeys = new Set(previouslyMeasured.map(candidateEncodingKey))
      const resumablePartialSamples = previouslyMeasuredSamples.every(sample =>
        sample.grainDiagnostic && !completedReviewKeys.has(candidateEncodingKey(sample)))
      const resumedReview = reviewCheckpoint && observationScope && resumablePartialSamples &&
        reviewCheckpoint.partialSamples.length === previouslyMeasuredSamples.length &&
        reviewCheckpoint.partialSampleHashes.length === previouslyMeasuredSamples.length &&
        (!measurementComplete || !previouslyMeasuredSamples.length) &&
        (reviewCheckpoint.candidates.length > 0 || reviewCheckpoint.partialSamples.length > 0) &&
        reviewCheckpoint.candidates.length === previouslyMeasured.length &&
        reviewCheckpoint.sourcePreparation?.identity === sourcePreparation.identity &&
        reviewCheckpoint.sourceSha256 === sourceSha256 && (measurementComplete || (onMeasuredSample && onSourcePrepared))
        ? {
          checkpoint: reviewCheckpoint,
          scope: observationScope,
          commands: [...new Map([...previouslyMeasured, ...previouslyMeasuredSamples].map(point => [candidateEncodingKey(point), point])).values()]
            .map((point): [string, string] => [candidateEncodingKey(point),
              optimStreamCommandFingerprint(TranscodeCommandFactory.buildMeasuredCandidateTemplate(optionsForCandidate(point), analysis, outputExtension))]),
        } : undefined
      const externalReviewEligible = externalOptimizer && sampleDirectory && onMeasuredCandidates &&
        sourceSha256 && (freshReview || resumedReview) && !searchContext?.calibration &&
        !calibration.length && !options.targetConversion && !options.customArgs?.length && !options.targetHdrFormat &&
        !options.measurementCandidateBudget && maximumOutputBytesPerSecond > 0 &&
        (outputExtension === '.mkv' || outputExtension === '.mp4') && observationScope &&
        metricEligibility.status === 'supported' && analysis.video.bitDepth === measurementDepth
      if (externalReviewEligible && externalOptimizer && sampleDirectory && onMeasuredCandidates && sourceSha256) {
        const analyzer = getMediaFileAnalyzer()
        const ffprobe = analyzer.getFFprobePath()
        if (!ffprobe) throw new Error('FFprobe is unavailable for external review')
        getLoggingService().info('[TVOptimization]', 'Review delegated to installed OptimStream', { event: 'candidate-search.external', preflightId: searchContext?.preflightId })
        const { report, candidates } = await this.optimizationDeviceScheduler.run(undefined, signal, async () => {
          try {
            return await runOptimStreamReview(externalOptimizer, {
              protocolVersion: 1, sourcePath: filePath, expectedSourceSha256: sourceSha256,
              reviewDirectory: await fs.realpath(sampleDirectory), ...(resumedReview ? { reviewResume: resumedReview } : {}),
              measurementVersion: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION,
              expectedCapabilityFingerprint: legacyCapabilityFingerprint, expectedMeasurementFingerprint: measurementFingerprint,
              samplePositions: [...samplePositions], sampleDurationSeconds, targetCodec: options.targetCodec!,
              encoderPolicy: options.encoderPolicy!, ...(options.encoderPolicy === 'hardware' ? { gpuId: selectedHardware!.gpuId } : {}),
              qualityProfile: options.qualityProfile!, grainPolicy: grainPolicy(options),
              outputContainer: outputExtension === '.mp4' ? 'mp4' : 'mkv', videoRateCeiling: maximumOutputBytesPerSecond,
              ffmpegPath: PathUtils.resolveExecutablePath(analyzer.getFFmpegPath()),
              ffprobePath: PathUtils.resolveExecutablePath(ffprobe),
            }, referenceDirectory, {
              signal, onProgress, validateSample,
              onSourcePrepared: onSourcePrepared ?? (async () => undefined),
              onMeasuredSample: onMeasuredSample ?? (async () => { throw new Error('Completed review unexpectedly generated a new tuning sample') }),
              onMeasuredCandidates: (rows, complete) => onMeasuredCandidates(rows, complete, calibrationScopeKey, maximumOutputBytesPerSecond, rateLimits, deviceFingerprints),
            })
          } catch (error) {
            if (error instanceof OptimStreamProcessUnconfirmedError) throw new OptimStreamTerminationError(error)
            throw error
          }
        })
        signal?.throwIfAborted()
        if (report.searchVersion !== OPTIMIZATION_SEARCH_VERSION) throw new Error('External OptimStream search version differs from the review')
        const audit = report.finalistValidation, winner = report.validatedWinner
        if (audit?.status !== 'validated' || !audit.plan.independent || !winner || winner.incompleteMeasurement ||
            winner.qualityRejectedReason || winner.playbackBlockers?.length) {
          throw new MeasuredQualityError('Independent external finalist validation did not qualify a candidate: ' + report.decision, 'incompatible')
        }
        const tuning = candidates.find(candidate => candidateEncodingKey(candidate) === candidateEncodingKey(winner))
        if (!tuning || tuning.incompleteMeasurement || tuning.qualityRejectedReason || tuning.playbackBlockers?.length)
          throw new Error('External finalist has no qualified tuning evidence')
        if (!sameOptimStreamSourceStat(sourceStat, await fs.stat(filePath, { bigint: true })))
          throw new Error('Source changed during external optimization review')
        const selected: MeasuredCandidate = { ...tuning, finalistValidation: { plan: audit.plan, measurement: winner },
          searchSummary: { measuredCount: candidates.length, maximumCandidates: report.catalogueCoverage.total,
            catalogueSize: report.catalogueCoverage.total, resolvedCount: report.catalogueCoverage.resolved,
            budgetReached: report.partial, stopping: report.catalogueCoverage.stopping, grainRankingBasis: report.grainRankingBasis } }
        return { encoder: selected.encoder, crf: selected.quality, preset: selected.preset, gpuId: selected.gpuId,
          useGpu: selected.gpuId !== undefined, measuredRateControlMode: selected.measuredRateControlMode,
          measuredBitDepth: selected.measuredBitDepth, measuredEncoderControl: selected.measuredEncoderControl, measuredCandidate: selected }
      }
      if (externalOptimizer && sampleDirectory)
        getLoggingService().info('[TVOptimization]', 'Review requires the existing in-process contract during migration', { event: 'candidate-search.external-not-eligible', preflightId: searchContext?.preflightId })
      for (const candidate of previouslyMeasured) {
        if (candidate.qualityRejectedReason || candidate.incompleteMeasurement) continue
        const blockers = new Set<string>()
        for (const samplePath of candidate.samplePaths ?? []) for (const blocker of await validateSample(samplePath)) blockers.add(blocker)
        candidate.playbackBlockers = [...blockers]
      }
      const auditPlan = searchContext?.calibration ? undefined : independentValidationPlan(
        { planMeasuredSampleWindows }, durationMs, FINALIST_VALIDATION_POSITIONS, FINALIST_VALIDATION_WINDOW_SECONDS,
        searchWindows.map((window, index) => ({ ...window, label: `tuning-${index + 1}` })),
      )
      const auditPreparation: MeasurementSourcePreparation = { samples: [] }
      const measureFinalist = async (candidate: MeasuredCandidate) => {
        const result = await this.optimizationDeviceScheduler.run(candidate.gpuId, validationSignal, () => this.measuredOptimizationService.measure({
          inputPath: filePath, sourceSha256, durationMs, outputExtension,
          outputDirectory: path.join(referenceDirectory, 'finalist-validation'),
          captureQualityWindows: true,
          referenceFilter: grainReferenceFilter(options),
          referenceInputArgs: options.targetConversion?.inputArgs,
          sourcePreparation: auditPreparation, referenceClips,
          candidates: buildCandidates([candidate]),
          qualityProfile: options.qualityProfile,
          retainSamples: false,
          allowSdrBitDepthChange: !options.targetConversion,
          signal: validationSignal,
          onProgress,
          validateSample: samplePath => validateSample(samplePath, validationSignal),
          samplePositions: auditPlan!.positions,
          sampleDurationSeconds: FINALIST_VALIDATION_WINDOW_SECONDS,
          maximumSampleOutputBytesPerSecond: maximumOutputBytesPerSecond,
        })).catch(error => {
          if (validationSignal.aborted || !(error instanceof CandidateMeasurementError)) throw error
          getLoggingService().warn('[TVOptimization]', 'Finalist left unscored', { event: 'candidate-search.finalist-unscored', coordinate: candidateEncodingKey(candidate), reason: error.message })
          return undefined
        })
        return result
      }
      const finalistPanel = createIndependentFinalistPanel(validationSignal, measureFinalist)
      const fromCompletedCache = measurementComplete
      const stoppingEvidence = () => search.stoppingEvidence(ladder.length, resolvedCoordinateCount(),
        budgetReached() && !search.noProbeFits)
      const resolvedCoordinateCount = () => countResolvedOptimizationCoordinates(ladder, measuredCandidates, sizeLowerBounds, search.unsupportedKeys)
      const finishMeasurement = async (complete: boolean) => {
        measurementComplete = complete
        for (const candidate of measuredCandidates) {
          candidate.searchSummary = { measuredCount: measuredCandidates.length, maximumCandidates, catalogueSize: ladder.length,
            resolvedCount: resolvedCoordinateCount(), budgetReached: budgetReached(), stopping: stoppingEvidence() }
        }
        await onMeasuredCandidates?.(measuredCandidates, complete, calibrationScopeKey, maximumOutputBytesPerSecond, rateLimits, deviceFingerprints)
      }
      if (!measurementComplete) await search.run({
        deviceScheduler: this.optimizationDeviceScheduler,
        catalogue: ladder, measurements: measuredCandidates, attempted, admission,
        profile: options.qualityProfile, maximumOutputBytesPerSecond, nativeBitDepth: measurementDepth,
        signal: searchSignal, ordered: Boolean(searchContext?.calibration), enforceBudget: false,
        maximumCandidates: searchContext?.calibration ? undefined : maximumCandidates, probeWallMs, warmStarts, sizeLowerBounds,
        feasibilityPolicy: { history: transferHistory, economics: searchContext?.calibration ? undefined : optimStreamEconomicSearch(durationMs / 1000) },
        onDecision: decision => {
          if (decision.economicAssessment || decision.resolution?.unresolvedAttempted.length || decision.resolution?.unsupportedCount)
            getLoggingService().info('[TVOptimization]', 'Economic search convergence assessment', {
              event: 'candidate-search.economic-assessment', ...decision.economicAssessment, resolution: decision.resolution,
            })
          if (decision.prediction) getLoggingService().info('[TVOptimization]',
            'Estimated untested candidate outcomes', { event: 'candidate-search.prediction', point: decision.point, prediction: decision.prediction })
          if (decision.reason === 'objective-warm-start') getLoggingService().info('[TVOptimization]',
            'Probing a prior winner from compatible media', { event: 'candidate-search.warm-start', point: decision.point })
        },
        onDispatchBlocked: (_point, reason, remainingMs, dispatchEstimateMs) => getLoggingService().info('[TVOptimization]',
          'Candidate dispatch blocked by measurement budget', { event: 'candidate-search.dispatch-blocked', reason, remainingMs, dispatchEstimateMs }),
        onAdmissionRejected: (_point, status) => { if (status === 'unverified') failedProbes += 1 },
        measure: async (point, roundStartedAt) => {
          const candidates = buildCandidates([point])
          const coordinate = candidateEncodingKey(point)
          let probeStarted = roundStartedAt
          await onProgress?.(`Measuring candidate ${measuredCandidates.length + 1} of at most ${maximumCandidates}: ${candidates[0].encoder}/${candidates[0].preset} q${candidates[0].quality}`)
          const roundCandidates = candidates.map(({ encoder, gpuId, preset, quality }) => ({ encoder, gpuId, preset, quality }))
          const estimatedCandidateSampleBytes = Math.ceil((plannedBitrate
            ? plannedBitrate / 8 * sampleSeconds
            : (options.maxOutputBytes ?? stat.size) * sampleSeconds / (durationMs / 1000)) * candidates.length)
          const rateControlBufferBytes = (options.targetConversion?.maximumVideoBitrate ?? 0) / 4
          const estimatedRequiredBytes = Math.ceil(estimatedCandidateSampleBytes + rateControlBufferBytes)
          const space = await fs.statfs(outputDirectory)
          const availableBytes = Number(space.bavail) * Number(space.bsize)
          if (availableBytes < estimatedRequiredBytes) throw new Error(`Estimated disk headroom is insufficient for episode sampling: volume=${path.parse(outputDirectory).root}, availableBytes=${availableBytes}, estimatedRequiredBytes=${estimatedRequiredBytes}, estimatedCandidateSampleBytes=${estimatedCandidateSampleBytes}, estimatedRateControlBufferBytes=${Math.ceil(rateControlBufferBytes)}, candidateCount=${candidates.length}, sampleDurationSeconds=${sampleSeconds}`)
          const roundStart = measuredCandidates.length
          const measured = await this.measuredOptimizationService.measure({
            inputPath: filePath,
            sourceSha256,
            outputDirectory,
            durationMs,
            outputExtension,
            referenceFilter: grainReferenceFilter(options),
            referenceInputArgs: options.targetConversion?.inputArgs,
            sourcePreparation, referenceClips,
            onSourcePrepared: async preparation => {
              await onSourcePrepared?.(preparation)
              probeStarted = performance.now()
            },
            qualityProfile: searchContext?.calibration ? 'maximum_savings' : options.qualityProfile,
            retainSamples: !searchContext?.calibration && !ephemeral,
            ...(ephemeral ? { maximumSampleOutputBytesPerSecond: maximumOutputBytesPerSecond } : {}),
            allowSdrBitDepthChange: !options.targetConversion,
            candidates,
            signal: searchSignal,
            onProgress,
            validateSample,
            previouslyMeasuredSamples: measuredSamples,
            onSampleMeasured: searchContext?.calibration || ephemeral ? undefined : async sample => {
              measuredSamples = [...measuredSamples.filter(existing => candidateEncodingKey(existing) !== candidateEncodingKey(sample) || existing.sampleIndex !== sample.sampleIndex), sample]
              const checkpointHash = await onMeasuredSample?.(sample)
              const collision = await observeCandidatePackets?.observeWindow(sample, checkpointHash || undefined)
              if (collision) getLoggingService().info('[TVOptimization]', 'Same video packets observed in one scored hardware window', {
                event: 'candidate-search.sample-packet-collision',
                preflightId: searchContext?.preflightId, batchId: searchContext?.batchId, mediaItemId: searchContext?.mediaItemId,
                encoder: sample.encoder, gpuId: sample.gpuId, preset: sample.preset,
                ...collision, scope: 'sample-window-only', fullPlanIdentity: 'unknown',
              })
            },
            onCandidateMeasured: ephemeral ? undefined : async roundCandidates => onMeasuredCandidates?.([...measuredCandidates.slice(0, roundStart), ...roundCandidates], false, calibrationScopeKey, maximumOutputBytesPerSecond, rateLimits, deviceFingerprints),
            sampleDurationSeconds,
            samplePositions,
            sampleWindows: searchWindows,
          }).catch(error => {
            if (searchSignal?.aborted || !(error instanceof CandidateMeasurementError)) throw error
            failedProbes += 1
            getLoggingService().warn('[TVOptimization]', 'Candidate left unscored', {
              event: 'candidate-search.candidate-unscored', coordinate, reason: error.message,
            })
            return undefined
          })
          if (!measured) return
          const probeDuration = performance.now() - probeStarted
          const dispatchWallMs = performance.now() - roundStartedAt
          probeWallMs.set(coordinate, dispatchWallMs)
          if (observationStore && observationScope) {
            if (!sameOptimStreamSourceStat(sourceStat, await fs.stat(filePath, { bigint: true }))) throw new Error('Source changed before storing OptimStream observations')
            if (sizeRejectionSource) for (const rejection of measured.sampledSavingsRejections ?? []) {
              if (isSampledSavingsImpossible(rejection.prefixOutputBytes, rejection.plannedSampleDurationSeconds, sizeRejectionSource.maximumVideoRate))
                await observationStore.upsertSizeRejection(observationScope, sizeRejectionSource, rejection, 'desktop-review', candidates[0].ffmpegArgs)
            }
            for (const candidate of measured.candidates) {
              await observationStore.upsertMeasured(observationScope, candidate, { warmSource, probeWallMs: probeDuration, dispatchWallMs,
                timingMode: 'desktop-review' }, () => candidates[0].ffmpegArgs)
            }
          }
          measuredCandidates.push(...measured.candidates)
          sizeLowerBounds.push(...measured.sampledSavingsRejections ?? [])
          signal?.throwIfAborted()
          if (observeCandidatePackets && sourceSha256 && /^[a-f0-9]{64}$/.test(sourceSha256) &&
              sourcePreparation.samples.length === samplePositions.length) {
            const frameCounts = sourcePreparation.samples.map(sample => sample.reference.frames)
            for (const candidate of measured.candidates) {
              const identity = await observeCandidatePackets.observeCompleteCandidate(candidate, frameCounts, async artifacts => {
                try {
                  signal?.throwIfAborted()
                  if (!matchesFileIdentity(stat, await fs.stat(filePath))) return false
                  const directory = await fs.realpath(outputDirectory)
                  const checked = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
                  const matches = await Promise.all(artifacts.map(async artifact => {
                    const samplePath = await fs.realpath(artifact.samplePath)
                    return path.relative(directory, path.dirname(samplePath)) === '' &&
                      await checked.hashStable(samplePath) === artifact.sha256
                  }))
                  signal?.throwIfAborted()
                  return matches.every(Boolean) && matchesFileIdentity(stat, await fs.stat(filePath))
                } catch {
                  signal?.throwIfAborted()
                  return false
                }
              })
              if (identity) getLoggingService().info('[TVOptimization]', 'Same video packets verified across all planned hardware sample windows', {
                event: 'candidate-search.full-plan-packet-identity',
                preflightId: searchContext?.preflightId, batchId: searchContext?.batchId, mediaItemId: searchContext?.mediaItemId,
                encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset,
                ...identity, scope: 'all-planned-sample-windows',
              })
            }
          }
          for (const candidate of measured.candidates) getLoggingService().info('[TVOptimization]', 'Measured candidate gate evidence', {
            event: 'candidate-search.candidate-measured',
            preflightId: searchContext?.preflightId,
            batchId: searchContext?.batchId,
            mediaItemId: searchContext?.mediaItemId,
            groupKey: searchContext?.groupKey,
            sourcePath: filePath,
            qualityProfile: options.qualityProfile,
            encoder: candidate.encoder,
            gpuId: candidate.gpuId,
            preset: candidate.preset,
            quality: candidate.quality,
            outputBytes: candidate.outputBytes,
            sampledDurationSeconds: candidate.sampledDurationSeconds,
            encodingDurationMs: candidate.encodingDurationMs,
            vmafMean: candidate.vmafMean,
            vmafP5: candidate.vmafP5,
            cambiMean: candidate.cambiMean,
            qualityRejectedReason: candidate.qualityRejectedReason,
            playbackBlockers: candidate.playbackBlockers,
            incompleteMeasurement: candidate.incompleteMeasurement,
          })
          getLoggingService().info('[TVOptimization]', 'Measured candidate search round completed', {
            event: 'candidate-search.round-completed',
            round: admission.liveProbeCount,
            selectedCandidates: roundCandidates,
            outcome: 'measured',
            durationMs: Math.round(performance.now() - roundStartedAt),
            sourcePath: filePath,
            preflightId: searchContext?.preflightId,
            batchId: searchContext?.batchId,
            mediaItemId: searchContext?.mediaItemId,
            groupKey: searchContext?.groupKey,
            measuredCandidateCount: measuredCandidates.length,
          })
        },
        // Negative capability receipts are run-local; do not persist an
        // exhaustive checkpoint without their scope/evidence.
        onExhausted: () => finishMeasurement(!budgetReached() && failedProbes === 0 &&
          search.unsupportedKeys.size === 0 && resolvedCoordinateCount() === ladder.length),
      }).catch(async error => {
        // Explicit cancellation preserves completed observations and the incomplete
        // checkpoint, but never proceeds to selection or output validation.
        if (signal && isAbortFrom(error, signal) && !measurementComplete) await finishMeasurement(false)
        throw error
      })
      signal?.throwIfAborted()
      if (fromCompletedCache) await onMeasuredCandidates?.(measuredCandidates, true, calibrationScopeKey, maximumOutputBytesPerSecond, rateLimits, deviceFingerprints)
      const stopping = stoppingEvidence()
      const economics = { sourceDurationSeconds: durationMs / 1000, sourceSizeBytes: stat.size, bytesPerComputeSecond: configuredOptimStreamComputeValue() }
      getLoggingService().info('[TVOptimization]', 'Measured candidate search stopping evidence', {
        event: 'candidate-search.stop', ...stopping, economicStop: search.economicStop, unsupportedCount: search.unsupportedKeys.size,
        diagnosticChoices: inBudgetOptimStreamChoices(measuredCandidates, maximumOutputBytesPerSecond, economics),
      })
      const candidatesForSelection = measuredCandidates
      const diagnostics = auditPlan?.independent ? await finalistPanel.auditProfiles({ inBudgetOptimStreamChoices },
          maximumOutputBytesPerSecond, economics, candidatesForSelection,
          inBudgetOptimStreamChoices(candidatesForSelection, maximumOutputBytesPerSecond, economics)) : undefined
      const panel = diagnostics?.panel
      if (diagnostics) {
        const { heldOutChoices } = diagnostics
        getLoggingService().info('[TVOptimization]', 'Independent profile diagnostics', {
          event: 'candidate-search.profile-validation', plan: auditPlan, ...panel, heldOutChoices,
        })
      }
      signal?.throwIfAborted()
      let selected: MeasuredCandidate
      try {
        selected = selectMeasuredCandidate(options.qualityProfile, candidatesForSelection, maximumOutputBytesPerSecond, economics)
      } catch (error) {
        if (!stopping.optimalityCertified && stopping.reason !== 'catalogue-exhausted' &&
            error instanceof MeasuredQualityError && error.decisionStatus !== 'incompatible') {
          throw new MeasuredSearchIncompleteError(stopping, error)
        }
        throw error
      }
      if (!searchContext?.calibration) {
        if (!auditPlan?.independent) throw new MeasuredQualityError('Independent finalist validation windows overlap tuning evidence.', 'incompatible')
        const outcome = await finalistPanel.qualify({ selectMeasuredCandidate, MeasuredQualityError },
          options.qualityProfile, maximumOutputBytesPerSecond, economics, panel,
          () => rankAlternativeMeasuredFinalists(candidatesForSelection, maximumOutputBytesPerSecond, options.qualityProfile, economics))
        signal?.throwIfAborted()
        getLoggingService().info('[TVOptimization]', 'Independent finalist validation completed', { event: 'candidate-search.finalist-validation', plan: auditPlan, ...outcome })
        if (outcome.status !== 'validated') throw new MeasuredQualityError(`Independent finalist validation did not qualify a candidate: ${outcome.status}`, 'incompatible')
        const tuningCandidate = candidatesForSelection.find(candidate => candidateEncodingKey(candidate) === candidateEncodingKey(outcome.winner))
        if (!tuningCandidate) throw new Error('Validated finalist is missing its tuning evidence')
        selected = { ...tuningCandidate, finalistValidation: { plan: auditPlan, measurement: outcome.winner } }
      }
      const reachedBudget = budgetReached()
      selected.searchSummary = { measuredCount: measuredCandidates.length, maximumCandidates, catalogueSize: ladder.length,
        resolvedCount: resolvedCoordinateCount(), budgetReached: reachedBudget, stopping,
        grainRankingBasis: optimStreamGrainRankingBasis(rankAlternativeMeasuredFinalists(measuredCandidates, maximumOutputBytesPerSecond)) }
      const progressMessage = stopping.reason === 'catalogue-exhausted'
        ? `Search catalogue exhausted: compared ${measuredCandidates.length} measured candidates; no global-optimum guarantee`
        : stopping.reason === 'near-optimal-certified'
          ? `Calibrated near-optimality bound met after ${measuredCandidates.length} measurements`
          : stopping.reason === 'operational-budget' || stopping.reason === 'no-probe-fits-remaining-budget'
            ? `Search budget reached: recommending the best validated candidate from ${measuredCandidates.length} measurements`
            : `Search incomplete (${stopping.reason}): recommending a validated candidate from ${measuredCandidates.length} measurements`
      await onProgress?.(progressMessage)
      const searchIsComplete = isOptimizationSearchComplete(stopping)
      getLoggingService()[searchIsComplete ? 'info' : 'warn']('[TVOptimization]', searchIsComplete
        ? 'Measured candidate search completed' : 'Measured candidate search stopped without convergence', {
        event: searchIsComplete ? 'candidate-search.completed' : 'candidate-search.incomplete',
        qualityProfile: options.qualityProfile,
        encoderPolicy: options.encoderPolicy,
        targetCodec: options.targetCodec,
        sourcePath: filePath,
        preflightId: searchContext?.preflightId,
        batchId: searchContext?.batchId,
        mediaItemId: searchContext?.mediaItemId,
        groupKey: searchContext?.groupKey,
        rounds: probeAdmission?.liveProbeCount ?? 0,
        measuredCandidateCount: measuredCandidates.length,
        failedProbes,
        budgetReached: reachedBudget,
        maximumCandidates,
        selectedCandidate: { encoder: selected.encoder, gpuId: selected.gpuId, preset: selected.preset, quality: selected.quality, outputBytes: selected.outputBytes, encodingDurationMs: selected.encodingDurationMs, vmafMean: selected.vmafMean, vmafP5: selected.vmafP5, cambiMean: selected.cambiMean },
        candidates: measuredCandidates.map(candidate => ({ encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality, outputBytes: candidate.outputBytes, encodingDurationMs: candidate.encodingDurationMs, vmafMean: candidate.vmafMean, vmafP5: candidate.vmafP5, cambiMean: candidate.cambiMean, qualityRejectedReason: candidate.qualityRejectedReason, playbackBlockers: candidate.playbackBlockers })),
      })
      if (!sameOptimStreamSourceStat(sourceStat, await fs.stat(filePath, { bigint: true }))) throw new Error('Source changed during measured optimization')
      if (!onMeasuredCandidates && !sampleDirectory) {
        await fs.rm(outputDirectory, { recursive: true, force: true })
        selected.samplePaths = undefined
      }
      return { encoder: selected.encoder, crf: selected.quality, preset: selected.preset, gpuId: selected.gpuId, useGpu: selected.gpuId !== undefined, measuredRateControlMode: selected.measuredRateControlMode,
        measuredBitDepth: selected.measuredBitDepth, measuredEncoderControl: selected.measuredEncoderControl, measuredCandidate: selected }
    } catch (error) {
      getLoggingService().warn('[TVOptimization]', 'Measured candidate search failed', {
        event: 'candidate-search.failed',
        preflightId: searchContext?.preflightId,
        batchId: searchContext?.batchId,
        mediaItemId: searchContext?.mediaItemId,
        groupKey: searchContext?.groupKey,
        qualityProfile: options.qualityProfile,
        encoderPolicy: options.encoderPolicy,
        targetCodec: options.targetCodec,
        rounds: probeAdmission?.liveProbeCount ?? 0,
        measuredCandidateCount: measuredCandidates.length,
        outcome: signal?.aborted || error instanceof Error && error.name === 'AbortError'
          ? 'cancelled'
          : error instanceof MeasuredSearchIncompleteError ? 'insufficient_evidence'
            : error instanceof MeasuredQualityError ? error.decisionStatus : 'measurement_failed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: getErrorMessage(error),
      })
      referenceTerminationUnconfirmed = error instanceof OptimStreamTerminationError
      if (!referenceTerminationUnconfirmed && !onMeasuredCandidates) await fs.rm(outputDirectory, { recursive: true, force: true })
      throw error
    } finally {
      if (!referenceTerminationUnconfirmed) {
        await referenceClips?.dispose()
        if (referenceDirectory !== outputDirectory) await cleanOptimStreamScratch(referenceDirectory)
      }
    }
  }

  async discardTaskSamples(task: QueuedTask): Promise<void> {
    const payload = (task.options as TranscodeOptions & { queuePayload?: QueuedTranscodePayload } | undefined)?.queuePayload
    if (!payload?.preflightId) return
    assertOptimizationArtifactsAvailable()
    const directory = this.transientSampleDirectory(payload.preflightId)
    for (const sample of payload.samplePaths ?? []) {
      const relative = path.relative(directory, path.resolve(sample))
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) await fs.rm(sample, { force: true })
    }
  }

  async discardBatchSamples(task: QueuedTask): Promise<void> {
    const payload = (task.options as TranscodeOptions & { queuePayload?: QueuedTranscodePayload } | undefined)?.queuePayload
    if (!payload?.preflightId) return
    this.assertReviewDiscardable(payload.preflightId)
    await fs.rm(this.transientSampleDirectory(payload.preflightId), { recursive: true, force: true })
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
    const directory = this.transientSampleDirectory(preflightId)
    this.assertReviewDiscardable(preflightId)
    const raw = await getDatabase().getSetting(`${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`)
    this.assertReviewDiscardable(preflightId)
    if (!raw) return
    this.parseSavedReview(raw, preflightId)
    getDatabase().compareAndSetOptimizationReview({ key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`, expected: raw, value: null })
    // Cache entries have their own retention authority. Remove only the directory
    // owned by this review, never arbitrary paths from a persisted record.
    await fs.rm(directory, { recursive: true, force: true })
    getLoggingService().info('[TVOptimization]', `Preflight discarded: preflight=${preflightId}`)
  }

  private async getCachedMeasurement(cacheKey: string, sourceSha256: string, sampleDirectory: string, sampleCount: number): Promise<CachedMeasurement | undefined> {
    if (!/^[a-f0-9]{64}$/.test(cacheKey) || path.resolve(sampleDirectory) !== path.resolve(optimStreamDataDirectory(app.getPath('userData')), 'transcoding-samples', 'cache', cacheKey)) throw new Error('Invalid measured sample cache directory')
    const settingKey = `${MEASUREMENT_SETTING_PREFIX}${cacheKey}`
    const raw = await getDatabase().getSetting(settingKey)
    if (!raw) return undefined
    try {
      const cached = JSON.parse(raw) as CachedMeasurement
      assertCurrentMeasurementCacheEvidence(cached, sampleCount, sampleDirectory, cacheKey, sourceSha256)
      // Each cache validation reads current bytes afresh. Shared paths are
      // hashed once, but concurrent disk reads are bounded for slow NAS volumes.
      const hasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
      const readSample = async (filePath: string) => {
        const stat = await fs.lstat(filePath)
        if (!stat.isFile() || stat.size <= 0) throw new Error('Cached sample is not an ordinary file')
        return { bytes: stat.size, sha256: await hasher.hashStable(filePath, fileIdentity(stat)) }
      }
      const actual = await Promise.all(cached.candidates.map(candidate => Promise.all((candidate.samplePaths ?? []).map(readSample))))
      if (actual.some((samples, candidateIndex) =>
        samples.some((sample, index) => sample.sha256 !== cached.sampleHashes[candidateIndex][index]) ||
        samples.reduce((total, sample) => total + sample.bytes, 0) !== cached.candidates[candidateIndex].outputBytes)) {
        throw new Error('Cached sample content or byte total changed')
      }
      const actualPartial = await Promise.all(cached.partialSamples.map(sample => readSample(sample.samplePath)))
      if (actualPartial.some((sample, index) => sample.sha256 !== cached.partialSampleHashes[index] || sample.bytes !== cached.partialSamples[index].outputBytes)) {
        throw new Error('Cached partial sample content or byte total changed')
      }
      const searchComplete = cached.complete
      // Record actual reuse time so eligible unreferenced entries age out last.
      await fs.utimes(sampleDirectory, new Date(), new Date()).catch(error => {
        getLoggingService().warn('[TVOptimization]', `Could not update sample cache recency: ${getErrorMessage(error)}`)
      })
      getLoggingService().info('[TVOptimization]', 'Measured candidate cache reused', {
        event: 'measurement-cache.reused',
        cacheKey,
        candidates: cached.candidates.length,
        sourceSamples: cached.sourcePreparation?.samples.length ?? 0,
        searchVersion: cached.searchVersion,
        searchComplete,
      })
      return cached
    } catch (error) {
      getLoggingService().warn('[TVOptimization]', `Ignoring invalid measured encode cache: cacheKey=${cacheKey}, reason=${getErrorMessage(error)}`)
      return undefined
    }
  }

  private preflightFingerprint(result: ShowTranscodePreflight): string {
    return createHash('sha256').update(JSON.stringify(result.episodes)).digest('hex')
  }

  /** Select only a recommendation issued for this exact episode by OptimStream.
   * Changing a selection invalidates any previous batch approval. */
  async selectOptimStreamRecommendation(preflightId: string, mediaItemId: number, candidateKey: string): Promise<ShowTranscodePreflight> {
    const saved = await this.requireSavedReview(preflightId)
    if (saved.result.queuedAt) throw new Error('A queued review cannot be modified')
    const episode = saved.result.episodes.find(plan => plan.mediaItemId === mediaItemId)
    const report = episode?.optimStreamDiscovery
    const recommendation = report?.recommendations.find(row => row.candidateKey === candidateKey)
    const selection = recommendation?.selectionReceipt ?? report?.selectionReceipts?.find(row => row.candidateKey === candidateKey)
    if (!episode || !report || !recommendation || !selection ||
        selection.sourceKey !== report.sourceIdentity.key || selection.candidateKey !== candidateKey ||
        !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(selection.qualification))
      throw new Error('Select a qualified recommendation from the saved source review')
    const item = await this.assertAuthorizedItem(mediaItemId)
    if (!matchesOptimizationScope(item, saved.request))
      throw new Error('Media item no longer belongs to the reviewed optimization scope')
    await resolveFilesystemIdentity(PathUtils.sanitizeAbsolutePath(item.file_path!), { expectedSourceKey: selection.sourceKey })
    const result: ShowTranscodePreflight = { ...saved.result, userApproved: false, approvedAt: undefined,
      approvalFingerprint: undefined, episodes: saved.result.episodes.map(plan => plan.mediaItemId === mediaItemId
        ? { ...plan, optimStreamSelection: selection, compatible: true, decisionStatus: 'sample_required', reason: undefined } : plan) }
    getDatabase().compareAndSetOptimizationReview({ key: `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`,
      expected: JSON.stringify(saved), value: JSON.stringify({ ...saved, result }) })
    return result
  }

  async approveShowTranscode(preflightId: string): Promise<ShowTranscodePreflight> {
    assertOptimizationArtifactsAvailable()
    let preflight = await this.requireSavedReview(preflightId)
    assertOptimizationArtifactsAvailable()
    const expected = JSON.stringify(preflight)
    if ((preflight.result.measurementVersion !== MEASUREMENT_VERSION || preflight.result.searchVersion !== OPTIMIZATION_SEARCH_VERSION) && preflight.result.episodes.some(episode => episode.params?.measuredCandidate)) throw new Error('Measurement or search policy changed; run preflight again before approving this plan')
    preflight = { ...preflight, result: this.withCurrentSampleApprovals(preflight.result) }
    this.assertSampleApprovals(preflight.result)
    const approved = { ...preflight.result, userApproved: true, approvedAt: new Date().toISOString(), approvalFingerprint: this.preflightFingerprint(preflight.result) }
    getLoggingService().info('[TVOptimization]', `Preflight approved: preflight=${preflightId}, batch=${approved.batchId}, sampleRequiredEpisodes=${approved.episodes.filter(episode => episode.compatible && episode.decisionStatus === 'sample_required').length}`)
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
        task.type === TaskType.Transcode || task.type === 'optimization-preflight' || task.type === 'optimization-calibration')) {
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
        const hasher = new OperationFileHasher(sha256File, APP_CONFIG.transcoding.measuredSampleCache.maxConcurrentHashReads)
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
