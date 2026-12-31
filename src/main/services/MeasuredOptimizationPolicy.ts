import { selectWarmStart } from '@fluxcommon/optimization'
import { CandidateMeasurementError, UnsupportedEncoderControlError } from './transcoding/CandidateMeasurementError'
import type { OptimizationStoppingDecision } from './OptimizationStoppingDecision'
import { setImmediate } from 'node:timers/promises'
import { optimStreamObjectiveSteps, type OptimStreamTimeBudget, type OptimStreamProbePrediction, type OptimStreamPosteriorCache, type OptimStreamSizeLowerBound, type OptimStreamFeasibilityPolicy, type OptimStreamEconomicStop, type OptimStreamEconomicAssessment } from './OptimStreamObjective'
import { hasValidMeasuredCandidateMetrics, isOptimizationMetricBasis, LEGACY_VMAF_MODEL, SDR_VMAF_V1_MODEL, type OptimizationMetricBasis } from './OptimizationMetricBasis'
import type { OptimizationEncoderPolicy } from '../../shared/optimizationEncoderPolicies'
import { isNativeGrainControl, isMeasuredSoftwareEncoder, candidateControlApplies, parseMeasuredEncoderControl, enumerateMeasuredEncoderControlCombinations, measuredEncoderControlNeedsProbe, optimStreamQualityStep, optimStreamUsesNvenc, measuredOptimizationEncoderSpec, NVENC_HEVC_CONSTQP, type MeasuredRateControlMode, type MeasuredEncoderControl } from './transcoding/OptimizationEncoderPolicy'

import { APP_CONFIG } from '@main/config'
import type { GrainPolicy } from './transcoding/GrainPolicy'
import type { SourceNoiseEvidence } from './SourceNoiseDetector'
import { getOptimizationVideoCodec, isSameVideoCodec, type OptimizationVideoCodec } from './transcoding/OptimizationCodecPolicy'
import type { MeasurementSourcePreparation } from './MeasuredOptimizationService'
import type { MediaItem } from '@main/types/database'
import { normalizeVideoCodec } from './MediaNormalizer'
import { OPTIMIZATION_QUALITY_PROFILES, OPTIMIZATION_QUALITY_PROFILE_LABELS, type OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'
import { projectMeasuredSavingsBytes } from './OptimizationSavingsService'
import { candidateDeviceKey, candidateFamilyKey, candidateEncodingKey } from './transcoding/OptimStreamSourceIdentity.mjs'
export { candidateDeviceKey, candidateFamilyKey, candidateEncodingKey } from './transcoding/OptimStreamSourceIdentity.mjs'

export { isOptimizationMetricBasis, sameOptimizationMetricContract } from './OptimizationMetricBasis'
export { decideOptimizationStopping, isOptimizationSearchComplete, optimStreamDispatchBudgetBlock } from './OptimizationStoppingDecision'

export { OPTIMIZATION_QUALITY_PROFILES, type OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'

export const MEASUREMENT_VERSION = 33
export const OPTIMIZATION_SEARCH_VERSION = 72
export const OPTIMSTREAM_DEFAULT_SEARCH_BUDGET_MS = APP_CONFIG.transcoding.optimStreamSearchTimeoutSeconds * 1000
/** Hard bound on expensive full-sample evaluations in each encoder/preset domain. */
export const MAX_MEASURED_CANDIDATES_PER_PRESET = 5
export const VMAF_LOW_PERCENTILE = 0.05
export const SHOW_PREFLIGHT_SETTING_PREFIX = 'transcoding.preflight.'
export const MEASUREMENT_SETTING_PREFIX = 'transcoding.measurement.'
export const OPTIMIZATION_CALIBRATION_VERSION = 4
export interface OptimizationCalibrationEntry {
  /** Serialized measurement context; exact equality is required before using this search prior. */
  scopeKey: string
  /** Interpolation envelope of the observed encoder rate ceilings, in bits/s. */
  rateLimitMin?: number
  rateLimitMax?: number
  metricBasis?: OptimizationMetricBasis
  sourceCodec: string
  targetCodec: OptimizationVideoCodec
  encoder: string
  gpuId?: string
  /** Per-device runtime identity. Unlike the old whole-machine scope, adding another GPU does not invalidate this device's evidence. */
  deviceFingerprint?: string
  preset: string
  quality: number
  outputBytesPerSecond: number
  vmafMean: number
  vmafP5: number
  cambiMean: number
  encodingMsPerSecond?: number
  trainingCount: number
  holdoutCount: number
  measuredAt: string
}

export interface PersistedOptimizationCalibration {
  version: typeof OPTIMIZATION_CALIBRATION_VERSION
  entries: OptimizationCalibrationEntry[]
}

export function isValidOptimizationCalibrationEntry(value: unknown): value is OptimizationCalibrationEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<OptimizationCalibrationEntry>
  return typeof entry.scopeKey === 'string' && entry.scopeKey.length > 0 &&
    (entry.metricBasis === undefined || isOptimizationMetricBasis(entry.metricBasis)) &&
    ((entry.rateLimitMin === undefined && entry.rateLimitMax === undefined) ||
      (typeof entry.rateLimitMin === 'number' && Number.isFinite(entry.rateLimitMin) && entry.rateLimitMin > 0 &&
       typeof entry.rateLimitMax === 'number' && Number.isFinite(entry.rateLimitMax) && entry.rateLimitMax >= entry.rateLimitMin)) &&
    typeof entry.sourceCodec === 'string' && entry.sourceCodec.length > 0 &&
    (entry.targetCodec === 'hevc' || entry.targetCodec === 'av1') &&
    !isSameVideoCodec(entry.sourceCodec, entry.targetCodec) &&
    typeof entry.encoder === 'string' && entry.encoder.length > 0 &&
    typeof entry.preset === 'string' && entry.preset.length > 0 &&
    typeof entry.quality === 'number' && Number.isFinite(entry.quality) &&
    typeof entry.outputBytesPerSecond === 'number' && Number.isFinite(entry.outputBytesPerSecond) && entry.outputBytesPerSecond > 0 &&
    typeof entry.vmafMean === 'number' && Number.isFinite(entry.vmafMean) &&
    typeof entry.vmafP5 === 'number' && Number.isFinite(entry.vmafP5) &&
    typeof entry.cambiMean === 'number' && Number.isFinite(entry.cambiMean) &&
    (entry.encodingMsPerSecond === undefined || Number.isFinite(entry.encodingMsPerSecond) && entry.encodingMsPerSecond >= 0) &&
    (entry.deviceFingerprint === undefined || typeof entry.deviceFingerprint === 'string' && entry.deviceFingerprint.length > 0) &&
    Number.isInteger(entry.trainingCount) && entry.trainingCount! >= 2 && Number.isInteger(entry.holdoutCount) && entry.holdoutCount! >= 1 &&
    typeof entry.measuredAt === 'string' && entry.measuredAt.length > 0
}

/** Profiles are views of one validated frontier, never separately persisted models. */
export function calibrationEntrySupportsProfile(entry: OptimizationCalibrationEntry, profile: OptimizationQualityProfile): boolean {
  if (entry.metricBasis?.qualityContract === 'uncalibrated') return false
  const gates = QUALITY_GATES[profile]
  return entry.vmafMean >= gates.vmafMean && entry.vmafP5 >= gates.vmafP5 && entry.cambiMean <= gates.cambiMean
}

export type EncoderRateLimits = Readonly<Partial<Record<string, number>>>

export function scopedCalibrationEntries(entries: OptimizationCalibrationEntry[], scopeKey: string | undefined, rateLimits: EncoderRateLimits = {},
  deviceFingerprints: Readonly<Record<string, string>> = {}, capabilityFingerprint?: string): OptimizationCalibrationEntry[] {
  if (scopeKey === undefined) return []
  const parseScope = (serialized: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(serialized)
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  const contextKey = (serialized: string) => {
    const value = parseScope(serialized)
    if (!value) return serialized
    const { capabilityFingerprint: _legacyInventory, ...context } = value
    return JSON.stringify(context)
  }
  const requestedScope = contextKey(scopeKey)
  return entries.filter(entry => {
    const rateLimit = rateLimits[entry.encoder]
    if (contextKey(entry.scopeKey) !== requestedScope || !(rateLimit === undefined ? entry.rateLimitMin === undefined && entry.rateLimitMax === undefined :
      entry.rateLimitMin !== undefined && entry.rateLimitMax !== undefined && rateLimit >= entry.rateLimitMin && rateLimit <= entry.rateLimitMax)) return false
    if (entry.deviceFingerprint) return deviceFingerprints[candidateDeviceKey(entry)] === entry.deviceFingerprint
    // Legacy records are still usable in the exact environment that produced
    // them. Their aggregate hash cannot prove device-level compatibility after
    // the machine's inventory or driver changes, so retain but do not replay.
    const recordedFingerprint = parseScope(entry.scopeKey)?.capabilityFingerprint
    return entry.scopeKey === scopeKey || typeof recordedFingerprint === 'string' && recordedFingerprint === capabilityFingerprint
  })
}

/** A completed catalogue may fail one selected quality profile and still supply
 * evidence for the shared frontier. Infrastructure and source-integrity failures
 * invalidate the whole observation, irrespective of catalogue progress. */
export function isCompleteCalibrationObservation(complete: boolean, episode: { sourceSha256?: string; decisionStatus?: string } | undefined): boolean {
  return complete && Boolean(episode?.sourceSha256) &&
    ['sample_required', 'no_savings', 'no_positive_savings', 'quality_threshold_unmet', 'incompatible'].includes(episode?.decisionStatus ?? '')
}

export interface CalibrationCandidateEvidence {
  scopeKey: string
  sourceCodec: string
  targetCodec: OptimizationVideoCodec
  role: 'calibration' | 'holdout'
  mediaItemId?: number
  measuredCandidate: MeasuredCandidate
  deviceFingerprint?: string
  preflightValidated: boolean
  maximumOutputBytesPerSecond: number
  rateLimit?: number
}

function groupMeasurementsBy<T, K>(values: T[], key: (value: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const value of values) {
    const identity = key(value)
    const group = groups.get(identity) ?? []
    group.push(value)
    groups.set(identity, group)
  }
  return groups
}

/** Shared measured frontier: a candidate must be evaluated on every title in its context. */
export function buildValidatedCalibrationEntries(evidence: CalibrationCandidateEvidence[], measuredAt: string): OptimizationCalibrationEntry[] {
  const contexts = groupMeasurementsBy(evidence, entry => entry.scopeKey)
  const result: OptimizationCalibrationEntry[] = []
  for (const [, observations] of [...contexts].sort(([a], [b]) => a.localeCompare(b))) {
    const scopeKey = observations[0].scopeKey
    const sourceCodec = normalizeVideoCodec(observations[0].sourceCodec)
    const targetCodec = observations[0].targetCodec
    if (new Set(observations.map(row => row.measuredCandidate.metricBasis?.model ?? LEGACY_VMAF_MODEL)).size !== 1) continue
    if (!sourceCodec || observations.some(entry => normalizeVideoCodec(entry.sourceCodec) !== sourceCodec ||
      entry.targetCodec !== targetCodec || isSameVideoCodec(entry.sourceCodec, entry.targetCodec))) continue
    const training = new Set(observations.filter(entry => entry.role === 'calibration').map(entry => entry.mediaItemId))
    const holdouts = new Set(observations.filter(entry => entry.role === 'holdout').map(entry => entry.mediaItemId))
    if (training.size < 2 || !holdouts.size || training.has(undefined) || holdouts.has(undefined) || [...training].some(id => holdouts.has(id))) continue
    const expected = training.size + holdouts.size
    const candidates = groupMeasurementsBy(observations, ({ measuredCandidate: candidate }) => candidateEncodingKey(candidate))
    const aggregated: Array<{ candidate: MeasuredCandidate; deviceFingerprint?: string; rateLimitMin?: number; rateLimitMax?: number }> = []
    for (const group of candidates.values()) {
      if (group.length !== expected || new Set(group.map(entry => entry.mediaItemId)).size !== expected ||
        group.some(entry => !entry.preflightValidated || !Number.isFinite(entry.maximumOutputBytesPerSecond) ||
          !supportsHoldoutSearchPrior(entry.measuredCandidate) ||
          entry.measuredCandidate.outputBytes / entry.measuredCandidate.sampledDurationSeconds >= entry.maximumOutputBytesPerSecond)) continue
      const rates = group.map(entry => entry.rateLimit)
      const bounded = rates.every(rate => typeof rate === 'number' && Number.isFinite(rate) && rate > 0)
      if (!bounded && rates.some(rate => rate !== undefined)) continue
      const holdoutRates = group.filter(entry => entry.role === 'holdout').map(entry => entry.rateLimit!)
      const trainingRates = group.filter(entry => entry.role === 'calibration').map(entry => entry.rateLimit!)
      const rateLimitMin = bounded ? Math.max(Math.min(...trainingRates), Math.min(...holdoutRates)) : undefined
      const rateLimitMax = bounded ? Math.min(Math.max(...trainingRates), Math.max(...holdoutRates)) : undefined
      if (rateLimitMin !== undefined && rateLimitMax! < rateLimitMin) continue
      const samples = group.map(entry => entry.measuredCandidate)
      const deviceFingerprints = new Set(group.map(entry => entry.deviceFingerprint))
      if (deviceFingerprints.size > 1) continue
      aggregated.push({ rateLimitMin, rateLimitMax, deviceFingerprint: [...deviceFingerprints][0], candidate: {
        metricBasis: samples[0].metricBasis, measuredBitDepth: samples[0].measuredBitDepth,
        encoder: samples[0].encoder, gpuId: samples[0].gpuId, preset: samples[0].preset, quality: samples[0].quality,
        outputBytes: Math.max(...samples.map(sample => sample.outputBytes / sample.sampledDurationSeconds)),
        sampledDurationSeconds: 1,
        vmafMean: Math.min(...samples.map(sample => sample.vmafMean)),
        vmafP5: Math.min(...samples.map(sample => sample.vmafP5)),
        cambiMean: Math.max(...samples.map(sample => sample.cambiMean)),
        encodingDurationMs: samples.every(sample => sample.encodingDurationMs !== undefined)
          ? Math.max(...samples.map(sample => sample.encodingDurationMs! / sample.sampledDurationSeconds)) : undefined,
      } })
    }
    // Do not let evidence at different rate bounds dominate one another.
    const families = groupMeasurementsBy(aggregated, entry => JSON.stringify([candidateFamilyKey(entry.candidate), entry.rateLimitMin ?? null, entry.rateLimitMax ?? null]))
    for (const family of families.values()) {
      const { rateLimitMin, rateLimitMax } = family[0]
      const candidates = family.map(entry => entry.candidate)
      const frontier = candidates[0].metricBasis?.qualityContract === 'uncalibrated'
        ? measuredTradeoffFrontier(candidates, true, comparableStructuralVmaf(candidates))
        : getNonDominatedMeasuredCandidates('maximum_savings', candidates)
      for (const candidate of frontier) {
        const { encoder, gpuId, preset, quality, outputBytes, vmafMean, vmafP5, cambiMean, encodingDurationMs } = candidate
        const deviceFingerprint = family.find(entry => candidateEncodingKey(entry.candidate) === candidateEncodingKey(candidate))?.deviceFingerprint
        // Held-out encoding measurements establish search priors, not perceptual acceptance.
        const metricBasis = candidate.metricBasis
        result.push({ scopeKey, rateLimitMin, rateLimitMax, sourceCodec: observations[0].sourceCodec, targetCodec: observations[0].targetCodec,
          metricBasis, encoder, gpuId, deviceFingerprint, preset, quality, outputBytesPerSecond: outputBytes, vmafMean, vmafP5, cambiMean,
          encodingMsPerSecond: encodingDurationMs, trainingCount: training.size, holdoutCount: holdouts.size, measuredAt })
      }
    }
  }
  return result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** Include observed scopes even when incomplete observations prevent publication. */
export function summarizeCalibrationCoverage(
  observations: readonly { scopeKey?: string; measuredCandidate?: MeasuredCandidate }[],
  entries: readonly OptimizationCalibrationEntry[],
) {
  const observedScopes = [...new Set(observations.flatMap(item => item.scopeKey ? [item.scopeKey] : []))].sort()
  const validatedScopes = [...new Set(entries.map(entry => entry.scopeKey))].sort()
  const validated = new Set(validatedScopes)
  const candidates = observations.flatMap(item => item.measuredCandidate ? [item.measuredCandidate] : [])
  const sumKnown = (values: Array<number | undefined>) => {
    const known = values.filter((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0)
    return { total: known.reduce((sum, value) => sum + value, 0), observations: known.length }
  }
  return {
    observedScopeCount: observedScopes.length,
    validatedScopeCount: validatedScopes.length,
    uncoveredScopes: observedScopes.filter(scope => !validated.has(scope)),
    missingProfiles: validatedScopes.flatMap(scope => OPTIMIZATION_QUALITY_PROFILES.filter(profile =>
      !entries.some(entry => entry.scopeKey === scope && calibrationEntrySupportsProfile(entry, profile))).map(profile => ({ scope, profile }))),
    candidateObservations: candidates.length,
    incompleteCandidateObservations: candidates.filter(candidate => candidate.incompleteMeasurement || candidate.qualityRejectedReason || candidate.playbackBlockers?.length).length,
    recordedEncodeMs: sumKnown(candidates.map(candidate => candidate.encodingDurationMs)),
    recordedSampleSeconds: sumKnown(candidates.map(candidate => candidate.sampledDurationSeconds)),
    recordedSampleOutputBytes: sumKnown(candidates.map(candidate => candidate.outputBytes)),
  }
}

export interface ContinuousLowVmafRun {
  frameCount: number
  startTimestampSeconds: number
  endTimestampSeconds: number
  threshold: number
}

/** Returns the longest contiguous run of frames below the profile's low-score gate. */
export function findLongestContinuousLowVmafRun(
  profile: OptimizationQualityProfile,
  vmafScores: number[],
  timestamps: number[],
): ContinuousLowVmafRun | undefined {
  if (vmafScores.length !== timestamps.length) throw new Error('VMAF scores and frame timestamps must have equal lengths')
  const threshold = QUALITY_GATES[profile].vmafP5
  let best: ContinuousLowVmafRun | undefined
  let currentStart = -1
  for (let index = 0; index <= vmafScores.length; index += 1) {
    const below = index < vmafScores.length && vmafScores[index] < threshold
    if (below && currentStart === -1) currentStart = index
    if (!below && currentStart !== -1) {
      const frameCount = index - currentStart
      const run = {
        frameCount,
        startTimestampSeconds: timestamps[currentStart],
        endTimestampSeconds: timestamps[index - 1],
        threshold,
      }
      if (!best || run.frameCount > best.frameCount) best = run
      currentStart = -1
    }
  }
  return best
}

/** Observational evidence attached to the existing measured catalogue, never an approval authority. */
export interface CalibrationPriorApplicability {
  scopeFingerprint?: string
  scopeMatchedCount: number
  scopedPriorCount: number
  rateLimits: EncoderRateLimits
  maximumOutputBytesPerSecond: number
  eligibleSeeds: CandidateEncodingParameters[]
}

export interface CachedMeasurement {
  version: number
  searchVersion?: number
  cacheKey: string
  sourceSha256: string
  complete: boolean
  candidates: MeasuredCandidate[]
  sampleHashes: string[][]
  sourcePreparation?: MeasurementSourcePreparation
  calibrationApplicability?: CalibrationPriorApplicability
  partialSamples: MeasuredCandidateSample[]
  partialSampleHashes: string[]
}

/** Shared record scope for scoring and sample reuse. This is not a receipt or byte-integrity check. */
export function matchesCurrentMeasurementCacheScope(
  cached: Partial<CachedMeasurement> | null | undefined, cacheKey: string, sourceSha256: string | undefined,
): boolean {
  return Boolean(cached && typeof sourceSha256 === 'string' &&
    cached.version === MEASUREMENT_VERSION && cached.searchVersion === OPTIMIZATION_SEARCH_VERSION &&
    cached.cacheKey === cacheKey && cached.sourceSha256 === sourceSha256 &&
    typeof cached.complete === 'boolean' && Array.isArray(cached.candidates))
}

/** Observational grain evidence shares the measured sample's identity and frame domain.
 * A spatial residual does not establish film-grain provenance. */
export type GrainSourceEvidence = ({ nativeNoise?: SourceNoiseEvidence; signalledFrames?: number }) & (
  | { status: 'measured'; sourceRemoved: { frames: number; bitDepth: 8 | 10; normalizedRms: { y: number; u: number; v: number } } }
  | { status: 'unavailable'; reason: 'unsupported-filter' | 'unsupported-reference-transform' | 'unsupported-metric' })

export type Av1SynthesisEvidence =
  | { status: 'measured'; frames: number; observedAv1GrainSideDataRecords: number; differingDecodedFrameChecksums: number }
  | { status: 'unavailable'; reason: 'decoder-unavailable' }

export type GrainWindowEvidence =
  | { sampleIndex: number; source: Extract<GrainSourceEvidence, { status: 'measured' }>; structural: { frames: number; vmafMean: number; vmafP5: number; cambiMean: number }; synthesis?: Av1SynthesisEvidence; acceptanceEvaluated: false }
  | { sampleIndex: number; source: Extract<GrainSourceEvidence, { status: 'unavailable' }>; acceptanceEvaluated: false }

export interface MeasuredCandidateSample {
  grainDiagnostic?: GrainWindowEvidence
  metricBasis?: OptimizationMetricBasis
  measuredBitDepth?: 8 | 10
  measuredRateControlMode?: MeasuredRateControlMode
  measuredEncoderControl?: MeasuredEncoderControl
  screeningOnly?: boolean
  encoder: string
  gpuId?: string
  preset: string
  quality: number
  sampleIndex: number
  outputBytes: number
  sampledDurationSeconds: number
  encodingDurationMs: number
  vmafScores: number[]
  cambiScores: number[]
  sourceSelfVmaf: number
  sourceCambiMean: number
  samplePath: string
}

export interface MeasuredQualityWindow {
  startSeconds: number
  durationSeconds: number
  frames: number
  vmafMean: number
  vmafP5: number
  cambiMean: number
}

export interface MeasuredCandidate {
  grainDiagnostics?: GrainWindowEvidence[]
  /** Compact per-scene evidence for independent finalists, not tuning probes. */
  qualityWindows?: MeasuredQualityWindow[]
  metricBasis?: OptimizationMetricBasis
  measuredBitDepth?: 8 | 10
  measuredRateControlMode?: MeasuredRateControlMode
  measuredEncoderControl?: MeasuredEncoderControl
  encoder: string
  gpuId?: string
  preset: string
  quality: number
  outputBytes: number
  sampledDurationSeconds: number
  vmafMean: number
  vmafP5: number
  encodingDurationMs?: number
  sourceSelfVmaf?: number
  sourceCambiMean?: number
  samplePaths?: string[]
  cambiMean: number
  /** Runtime compatibility evidence; excluded from durable candidate measurements. */
  playbackBlockers?: string[]
  qualityRejectedReason?: string
  incompleteMeasurement?: boolean
  /** Held-out qualification is separate from the tuning samples used for review. */
  finalistValidation?: { plan: import('./OptimizationFinalistValidation.mjs').IndependentValidationPlan; measurement: MeasuredCandidate }
  /** Exact observed metric/size response, not encoded-packet identity or proof for unseen windows. */
  sampleResponseFingerprint?: string
  /** Bounded search selects the best tested candidate, not a proven global optimum. */
  searchSummary?: { measuredCount: number; maximumCandidates: number; catalogueSize?: number; resolvedCount?: number; budgetReached: boolean; stopping?: OptimizationStoppingDecision; grainRankingBasis?: ReturnType<typeof optimStreamGrainRankingBasis> }
}

export interface CandidateEncodingParameters {
  measuredBitDepth?: 8 | 10
  measuredRateControlMode?: MeasuredRateControlMode
  measuredEncoderControl?: MeasuredEncoderControl
  encoder: string
  gpuId?: string
  preset: string
  quality: number
}

/** Resolved coordinates include definitive rejections, not just comparable
 * successful measurements. The supplied savings rejections must already be proven. */
export function resolvedOptimizationCoordinateKeys(
  measurements: readonly MeasuredCandidate[],
  provenSavingsRejections: readonly CandidateEncodingParameters[] = [],
  unsupportedKeys?: ReadonlySet<string>,
): Set<string> {
  const resolved = new Set(unsupportedKeys)
  for (const candidate of measurements) if (isComparableOptimStreamObservation(candidate) ||
      candidate.qualityRejectedReason || candidate.playbackBlockers?.length) resolved.add(candidateEncodingKey(candidate))
  for (const rejection of provenSavingsRejections) resolved.add(candidateEncodingKey(rejection))
  return resolved
}

/** Cache rows outside the current catalogue never count toward completion. */
export function countResolvedOptimizationCoordinates(
  catalogue: readonly CandidateEncodingParameters[],
  measurements: readonly MeasuredCandidate[],
  provenSavingsRejections: readonly CandidateEncodingParameters[] = [],
  unsupportedKeys?: ReadonlySet<string>,
): number {
  const resolved = resolvedOptimizationCoordinateKeys(measurements, provenSavingsRejections, unsupportedKeys)
  return new Set(catalogue.map(candidateEncodingKey).filter(key => resolved.has(key))).size
}

const candidateDepthLaneKey = (point: CandidateEncodingParameters) => JSON.stringify([candidateDeviceKey(point), point.measuredBitDepth])

/** Expose baseline depth lanes; activate controls once their device/preset root has been attempted. */
export function activeOptimStreamSearchCatalogue(
  catalogue: CandidateEncodingParameters[], measured: readonly CandidateEncodingParameters[], nativeBitDepth: 8 | 10 | undefined,
  attempted?: ReadonlySet<string>,
  historicalCandidateKeys?: readonly string[],
): CandidateEncodingParameters[] {
  const historical = new Set(historicalCandidateKeys)
  const familyRoot = (candidate: CandidateEncodingParameters) =>
    JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset])
  const baselineRoots = new Set<string>()
  const implicitDepthRoots = new Set<string>()
  for (const point of catalogue) if (point.measuredEncoderControl === undefined) {
    const root = familyRoot(point)
    baselineRoots.add(root)
    if (point.measuredBitDepth === undefined) implicitDepthRoots.add(root)
  }
  const activatedRoots = new Set(measured.map(familyRoot))
  for (const point of catalogue) if (attempted?.has(candidateEncodingKey(point))) activatedRoots.add(familyRoot(point))
  return catalogue.filter(candidate => {
    const root = familyRoot(candidate)
    return historical.has(candidateEncodingKey(candidate)) || activatedRoots.has(root) || !baselineRoots.has(root) ||
      candidate.measuredEncoderControl === undefined &&
      (nativeBitDepth !== undefined || candidate.measuredBitDepth === undefined || !implicitDepthRoots.has(root))
  })
}

/** Shared eligibility and ranking for already scoped calibration priors. */
export function selectCalibrationPrior(entries: readonly OptimizationCalibrationEntry[], profile: OptimizationQualityProfile,
  targetCodec: OptimizationVideoCodec, maximumOutputBytesPerSecond: number,
  device: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId' | 'measuredRateControlMode'>, presets: readonly string[], qualities: readonly number[]): OptimizationCalibrationEntry | undefined {
  if (device.measuredRateControlMode !== undefined) return undefined
  return entries.filter(entry => entry.targetCodec === targetCodec &&
    candidateDeviceKey(entry) === candidateDeviceKey(device) && presets.includes(entry.preset) &&
    Number.isInteger(entry.quality) && entry.quality >= Math.min(...qualities) && entry.quality <= Math.max(...qualities) &&
    calibrationEntrySupportsProfile(entry, profile) && entry.outputBytesPerSecond < maximumOutputBytesPerSecond)
    .sort((a, b) => a.outputBytesPerSecond - b.outputBytesPerSecond ||
      (a.encodingMsPerSecond ?? Infinity) - (b.encodingMsPerSecond ?? Infinity) ||
      a.preset.localeCompare(b.preset) || b.quality - a.quality)[0]
}

/** Report the eligible seed in each actual search family using the search policy itself. */
export function eligibleCalibrationSeeds(ladder: readonly CandidateEncodingParameters[], entries: readonly OptimizationCalibrationEntry[],
  profile: OptimizationQualityProfile, targetCodec: OptimizationVideoCodec, maximumOutputBytesPerSecond: number,
  nativeBitDepth?: 8 | 10, metricBasis?: OptimizationMetricBasis): CandidateEncodingParameters[] {
  if (!entries.length) return []
  const matchingEntries = entries.filter(entry => (entry.metricBasis?.model ?? LEGACY_VMAF_MODEL) === (metricBasis?.model ?? LEGACY_VMAF_MODEL))
  if (!matchingEntries.length) return []
  const baseline = ladder.filter(point => point.measuredBitDepth === nativeBitDepth &&
    !point.measuredRateControlMode && !point.measuredEncoderControl)
  const groups = groupMeasurementsBy(baseline, candidateFamilyKey)
  return [...groups.values()].flatMap(points => {
    const byQuality = new Map(points.map(point => [point.quality, point]))
    const scoped = matchingEntries.filter(entry => byQuality.has(entry.quality))
    const prior = metricBasis?.qualityContract === 'uncalibrated'
      ? scoped.filter(entry => entry.targetCodec === targetCodec && entry.preset === points[0].preset &&
        candidateDeviceKey(entry) === candidateDeviceKey(points[0]) && entry.outputBytesPerSecond < maximumOutputBytesPerSecond)
        .sort((a, b) => b.vmafP5 - a.vmafP5 || b.vmafMean - a.vmafMean ||
          a.outputBytesPerSecond - b.outputBytesPerSecond || (a.encodingMsPerSecond ?? Infinity) - (b.encodingMsPerSecond ?? Infinity))[0]
      : selectCalibrationPrior(scoped, profile, targetCodec, maximumOutputBytesPerSecond, points[0], [points[0].preset], [...byQuality.keys()])
    const point = prior && byQuality.get(prior.quality)
    return point ? [point] : []
  })
}

function middleQuality<T>(ordered: readonly T[]): T {
  return ordered[Math.floor((ordered.length - 1) / 2)]
}

function hasRepeatedMeasuredResponse(observations: readonly MeasuredCandidate[]): boolean {
  const latest = observations.at(-1)
  return Boolean(latest?.sampleResponseFingerprint && observations.slice(0, -1).some(previous =>
    previous.quality !== latest.quality && previous.sampleResponseFingerprint === latest.sampleResponseFingerprint))
}

/** Returns the next measurement batch for adaptive search across the configured encoder and preset domain. */
/** Decision-scoped grouping shared by ordered nomination strategies. Rebuild
 * after any catalogue or measurement change. */
export function indexCandidateSearch(
  domainCatalogue: readonly CandidateEncodingParameters[],
  measuredCandidates: readonly MeasuredCandidate[],
) {
  return {
    domainsByFamily: groupMeasurementsBy([...domainCatalogue], candidateFamilyKey),
    observationsByFamily: groupMeasurementsBy([...measuredCandidates], candidateFamilyKey),
  }
}

export function nextCandidateSearch(
  domainCatalogue: CandidateEncodingParameters[],
  measuredCandidates: MeasuredCandidate[],
  profile: OptimizationQualityProfile,
  maxCandidatesPerPreset = MAX_MEASURED_CANDIDATES_PER_PRESET,
  calibrationPrior?: { entries: readonly OptimizationCalibrationEntry[]; targetCodec: OptimizationVideoCodec; maximumOutputBytesPerSecond: number },
  attempted?: ReadonlySet<string>,
  maximumOutputBytesPerSecond = calibrationPrior?.maximumOutputBytesPerSecond,
  candidateKeys?: ReadonlySet<string>,
  index = indexCandidateSearch(domainCatalogue, measuredCandidates),
): CandidateEncodingParameters[] {
  const { domainsByFamily, observationsByFamily } = index
  // Preserve the historical last representative and first family insertion order.
  const presets = [...domainsByFamily.values()].map(points => points[points.length - 1])
  const evaluations = new Map<MeasuredCandidate, ReturnType<typeof evaluateMeasuredCandidates>[number]>()
  const evaluation = (candidate: MeasuredCandidate) => {
    if (!evaluations.has(candidate)) evaluations.set(candidate, evaluateMeasuredCandidates(profile, [candidate])[0])
    return evaluations.get(candidate)
  }
  const qualityPasses = (candidate: MeasuredCandidate) => !candidate.incompleteMeasurement && evaluation(candidate)?.qualityPassed === true &&
    (maximumOutputBytesPerSecond === undefined || candidate.outputBytes / candidate.sampledDurationSeconds <= maximumOutputBytesPerSecond)
  const measuredFamilyKeys = new Set(observationsByFamily.keys())
  for (const candidate of domainCatalogue) {
    if (attempted?.has(candidateEncodingKey(candidate))) measuredFamilyKeys.add(candidateFamilyKey(candidate))
  }
  // Seed each verified hardware family before refining one. Preserve order within each tier.
  const orderedPresets = [...groupMeasurementsBy(presets, candidateDeviceKey).values()].flat()
  const needsHardwareSeed = (candidate: CandidateEncodingParameters) =>
    candidate.gpuId !== undefined && !measuredFamilyKeys.has(candidateFamilyKey(candidate))
  const hasStalledResponse = (family: CandidateEncodingParameters) => hasRepeatedMeasuredResponse(observationsByFamily.get(candidateFamilyKey(family)) ?? [])
  const seededPresets = orderedPresets.filter(candidate => !needsHardwareSeed(candidate))
  // Repeated observed responses are evidence to spend the next probe elsewhere,
  // not proof that another quality or any unobserved window will behave the same.
  const stalled = new Set(seededPresets.filter(hasStalledResponse).map(candidateFamilyKey))
  const orderedFamilies = [
    ...orderedPresets.filter(needsHardwareSeed),
    ...seededPresets.filter(candidate => !stalled.has(candidateFamilyKey(candidate))),
    ...seededPresets.filter(candidate => stalled.has(candidateFamilyKey(candidate))),
  ]
  if (attempted) {
    // Cover encoder/device/depth lanes before refining presets or controls.
    const laneCounts = new Map<string, number>(), familyCounts = new Map<string, number>()
    for (const point of domainCatalogue) if (attempted.has(candidateEncodingKey(point))) {
      laneCounts.set(candidateDepthLaneKey(point), (laneCounts.get(candidateDepthLaneKey(point)) ?? 0) + 1)
      familyCounts.set(candidateFamilyKey(point), (familyCounts.get(candidateFamilyKey(point)) ?? 0) + 1)
    }
    const first = attempted.size === 0 && !measuredCandidates.length
    const hasHardware = orderedFamilies.some(point => point.gpuId !== undefined)
    orderedFamilies.sort((a, b) =>
      (first && hasHardware ? Number(a.gpuId === undefined) - Number(b.gpuId === undefined) : 0) ||
      Number(Boolean(a.measuredEncoderControl || a.measuredRateControlMode)) - Number(Boolean(b.measuredEncoderControl || b.measuredRateControlMode)) ||
      (laneCounts.get(candidateDepthLaneKey(a)) ?? 0) - (laneCounts.get(candidateDepthLaneKey(b)) ?? 0) ||
      Number(stalled.has(candidateFamilyKey(a))) - Number(stalled.has(candidateFamilyKey(b))) ||
      (familyCounts.get(candidateFamilyKey(a)) ?? 0) - (familyCounts.get(candidateFamilyKey(b)) ?? 0))
  }
  for (const presetCandidate of orderedFamilies) {
    const familyKey = candidateFamilyKey(presetCandidate)
    const domain = domainsByFamily.get(familyKey)!
    const measured = observationsByFamily.get(familyKey) ?? []
    const qualitySet = new Set(domain.map(candidate => candidate.quality))
    const qualities = [...qualitySet].sort((a, b) => a - b)
    const tested = new Set(measured.map(candidate => candidate.quality))
    for (const point of domain) {
      if (attempted?.has(candidateEncodingKey(point))) tested.add(point.quality)
    }
    const untested = (values: number[]) => values.filter(quality => !tested.has(quality) && (!attempted || qualitySet.has(quality)))
      .map(quality => ({ ...presetCandidate, quality })).filter(point => !candidateKeys || candidateKeys.has(candidateEncodingKey(point)))
    if (tested.size >= maxCandidatesPerPreset || ((attempted || candidateKeys) && !untested(qualities).length)) continue
    if (presetCandidate.measuredRateControlMode) {
      // Only documented native QPs, with the near-fit observed center first.
      // Seek a stronger setting after a miss, or a cheaper setting after a pass.
      // Untested neighbors remain unknown even when both endpoints fail.
      const strong = qualities[0], weak = qualities[qualities.length - 1]
      const seed = middleQuality(qualities)
      const passing = measured.filter(qualityPasses)
      if (measured.length === 0) return untested([seed, ...qualities.slice().reverse()]).slice(0, 1)
      const weakestPassing = passing.length ? Math.max(...passing.map(point => point.quality)) : undefined
      const next = weakestPassing === undefined
        ? untested([strong, ...qualities])
        : untested([weak, ...qualities.filter(quality => quality > weakestPassing), ...qualities])
      if (next.length) return [next[0]]
      continue
    }
    if (measured.length === 0) {
      const prior = calibrationPrior
        ? selectCalibrationPrior(calibrationPrior.entries, profile, calibrationPrior.targetCodec, calibrationPrior.maximumOutputBytesPerSecond, presetCandidate, [presetCandidate.preset], qualities)
        : undefined
      const middle = middleQuality(qualities)
      return untested([prior?.quality ?? middle, ...qualities.slice().reverse()]).slice(0, 1)
    }
    const ordered = [...measured].sort((a, b) => a.quality - b.quality)
    const gateObservations = ordered.filter(candidate => !candidate.incompleteMeasurement || candidate.qualityRejectedReason)
    const passFlags = gateObservations.map(qualityPasses)
    if (!passFlags.some(Boolean)) {
      const strongest = untested([qualities[0]])
      if (strongest.length) return strongest
    }
    const passTransitions = passFlags.reduce((count, pass, index) => count + (index > 0 && pass !== passFlags[index - 1] ? 1 : 0), 0)
    // Partial windows do not measure the same population and cannot establish a numeric trend.
    const complete = ordered.filter(candidate => !candidate.incompleteMeasurement)
    const contradictory = passTransitions > 1 || complete.some((candidate, index) => index > 0 && (candidate.vmafMean > complete[index - 1].vmafMean || candidate.vmafP5 > complete[index - 1].vmafP5))
    // Agreeing anchors are not proof about an unmeasured interval. Reuse one
    // deterministic gap exploration rule for plateaus and contradictory results.
    const widestGap = (upper = qualities[qualities.length - 1]) => {
      const anchors = [...new Set([qualities[0], ...[...tested].filter(quality => quality <= upper), upper])].sort((a, b) => a - b)
      const gaps = anchors.slice(1).map((high, index) => ({
        width: high - anchors[index], midpoint: Math.floor((anchors[index] + high) / 2),
      }))
      return gaps.filter(gap => gap.width > 1).sort((left, right) => right.width - left.width || left.midpoint - right.midpoint)[0]?.midpoint
    }
    if (!passFlags.some(Boolean)) {
      // Lower native CQ/CRF is the quality-improving direction of the
      // configured families. The strong endpoint may fail without ruling out
      // untested interior settings; spend remaining probes near the strong end first.
      const strongerRegion = widestGap(measured[0].quality)
      const strongProbe = strongerRegion === undefined ? undefined : untested([strongerRegion])[0]
      if (strongProbe) return [strongProbe]
    }
    if (contradictory) {
      const midpoint = widestGap()
      const contradictoryProbe = midpoint === undefined ? undefined : untested([midpoint])[0]
      if (contradictoryProbe) return [contradictoryProbe]
    }
    const next = new Set<number>()
    if (measured.length === 1) {
      const direction = qualityPasses(measured[0]) ? qualities[qualities.length - 1] : qualities[0]
      if (!tested.has(direction)) next.add(direction)
      else {
        const middle = middleQuality(qualities)
        if (!tested.has(middle)) next.add(middle)
      }
    }
    for (let index = 1; index < gateObservations.length; index += 1) {
      if (passFlags[index] !== passFlags[index - 1]) {
        const midpoint = Math.floor((gateObservations[index].quality + gateObservations[index - 1].quality) / 2)
        if (!tested.has(midpoint)) next.add(midpoint)
      }
    }
    const refinement = untested([...next].sort((a, b) => a - b)).slice(0, maxCandidatesPerPreset - tested.size)
    if (refinement.length) return refinement
    const endpoint = untested([qualities[0], qualities[qualities.length - 1]])[0]
    if (endpoint) return [endpoint]
    const midpoint = widestGap()
    const midpointProbe = midpoint === undefined ? undefined : untested([midpoint])[0]
    if (midpointProbe) return [midpointProbe]
    if (attempted) {
      const remaining = untested(qualities)
      if (remaining.length) return [remaining[0]]
    }
  }
  return []
}

export function buildCandidateLadder(targetCodec: OptimizationVideoCodec, encoderPolicy: OptimizationEncoderPolicy, hardwareEncoder?: string, hardwareCandidates?: Array<{ encoder: string; gpuId: string }>, automaticPrior?: { entries: readonly OptimizationCalibrationEntry[]; profile: OptimizationQualityProfile; maximumOutputBytesPerSecond: number }): CandidateEncodingParameters[] {
  const softwareEncoder = getOptimizationVideoCodec(targetCodec).softwareEncoder
  const hardware = hardwareEncoder ?? ''
  const encoders = encoderPolicy === 'hardware' ? [{ encoder: hardware, gpuId: undefined }]
    : encoderPolicy === 'software' ? [{ encoder: hardwareEncoder && isMeasuredSoftwareEncoder(hardwareEncoder) ? hardwareEncoder : softwareEncoder, gpuId: undefined }]
      : hardwareCandidates?.length ? hardwareCandidates : [{ encoder: hardware || softwareEncoder, gpuId: undefined }]
  if (encoders.some(candidate => !candidate.encoder)) throw new Error('A verified hardware encoder is required for hardware candidate measurement')
  return encoders.flatMap(({ encoder, gpuId }) => {
    const policy = measuredOptimizationEncoderSpec(encoder, targetCodec)
    const presets = policy.presets
    const qualities = APP_CONFIG.transcoding.sampleQualityDomains[policy.qualityDomain]
    // Retain the one-preset-per-device automatic budget. A scoped, validated
    // prior can choose that preset, but never authorize the current encode.
    const prior = encoderPolicy === 'automatic' && automaticPrior
      ? selectCalibrationPrior(automaticPrior.entries, automaticPrior.profile, targetCodec, automaticPrior.maximumOutputBytesPerSecond, { encoder, gpuId }, presets, qualities)
      : undefined
    const selectedPresets = encoderPolicy === 'automatic' ? [prior?.preset ?? presets[Math.floor(presets.length / 2)]] : [...new Set(presets)]
    return selectedPresets.flatMap(preset => qualities.map(quality => ({ encoder, gpuId, preset, quality })))
  })
}

/** Expand a quantizer interval on its encoder's OptimStream measurement grid.
 * Native rate-control variants retain their separately declared discrete coordinates. */
export function buildMeasuredSearchCatalogue(points: CandidateEncodingParameters[]): CandidateEncodingParameters[] {
  const families = groupMeasurementsBy(points, candidateFamilyKey)
  return [...families.values()].flatMap(rows => {
    const [family] = rows
    if (family.measuredRateControlMode) return rows
    const anchors = rows.map(row => row.quality)
    const min = Math.min(...anchors), max = Math.max(...anchors)
    const step = optimStreamQualityStep(family.encoder, family.measuredRateControlMode)
    return Array.from({ length: (max - min) / step + 1 }, (_, index) => ({ ...family, quality: min + index * step }))
  })
}

export function isOptimStreamCatalogueCoordinate(
  targetCodec: OptimizationVideoCodec,
  point: CandidateEncodingParameters,
): boolean {
  const key = candidateEncodingKey({ ...point, measuredBitDepth: undefined, measuredEncoderControl: undefined })
  const base = buildMeasuredSearchCatalogue(buildJointComparisonLadder(targetCodec, [point], true))
  if (!base.some(row => candidateEncodingKey(row) === key)) return false
  return !point.measuredEncoderControl || candidateControlApplies(point.encoder, point.measuredEncoderControl)
}

/** Expand registry-defined axes for every preset. Only an attempted lane runs admission. */
export function buildOptimStreamControlCatalogue(
  catalogue: readonly CandidateEncodingParameters[],
  nativeBitDepth: 8 | 10,
  allowSdrDepthChange: boolean,
  grain: GrainPolicy = 'preserve',
): CandidateEncodingParameters[] {
  const controlsByEncoder = new Map<string, MeasuredEncoderControl[]>()
  const result: CandidateEncodingParameters[] = []
  for (const point of catalogue) {
    result.push(point)
    if (point.measuredRateControlMode) continue
    const encoder = point.encoder
    let controls = controlsByEncoder.get(encoder)
    if (!controls) {
      const singles = candidateControlApplies(encoder).filter(control => grain === 'preserve' || !isNativeGrainControl(control))
      const multiAxisLimit = Math.max(2, singles.filter(control => !measuredEncoderControlNeedsProbe(control)).length)
      controls = enumerateMeasuredEncoderControlCombinations(encoder, singles, multiAxisLimit)
      controlsByEncoder.set(encoder, controls)
    }
    for (const measuredEncoderControl of controls) result.push({ ...point, measuredBitDepth: nativeBitDepth, measuredEncoderControl })
    if (allowSdrDepthChange && (['nvenc_h265', 'nvenc_av1'].includes(encoder) || isMeasuredSoftwareEncoder(encoder))) {
      const measuredBitDepth = nativeBitDepth === 8 ? 10 : 8
      result.push({ ...point, measuredBitDepth })
      for (const measuredEncoderControl of controls) result.push({ ...point, measuredBitDepth, measuredEncoderControl })
    }
  }
  return result
}

export function createOptimStreamControlVerification(
  verify: (point: CandidateEncodingParameters, signal: AbortSignal) => Promise<void>,
  observed: readonly MeasuredCandidate[],
  nativeBitDepth: 8 | 10 | undefined,
  report: (result: { point: CandidateEncodingParameters; status: 'verified-encode' | 'unsupported' | 'unverified'; reason?: string }) => void,
) {
  const checked = new Set(observed.filter(isComparableOptimStreamObservation).map(candidateFamilyKey))
  const unsupported = new Map<string, string>()
  const weightedPrediction = (point: CandidateEncodingParameters) =>
    point.measuredEncoderControl?.split('+').includes('weighted-prediction-on') === true
  const verifiedWeightedPrediction = new Set(observed.filter(row =>
    isComparableOptimStreamObservation(row) && weightedPrediction(row)).map(candidateDeviceKey))
  const unsupportedReason = (point: CandidateEncodingParameters) =>
    weightedPrediction(point) ? unsupported.get(candidateDeviceKey(point)) : undefined
  const cachedSlots = new Set(observed.map(candidateEncodingKey)).size
  let liveProbeCount = 0
  async function admit(point: CandidateEncodingParameters, signal: AbortSignal | undefined): Promise<boolean> {
    if (!point.encoder.startsWith('qsv') && !point.measuredEncoderControl &&
        (nativeBitDepth === undefined || point.measuredBitDepth === undefined || point.measuredBitDepth === nativeBitDepth)) {
      liveProbeCount += 1
      return true
    }
    const family = candidateFamilyKey(point)
    if (unsupportedReason(point)) return false
    if (checked.has(family)) {
      liveProbeCount += 1
      return true
    }
    const timeout = AbortSignal.timeout(12_000)
    try {
      await verify(point, signal ? AbortSignal.any([signal, timeout]) : timeout)
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error
      if (timeout.aborted && error === timeout.reason) report({ point, status: 'unverified', reason: 'control-verification-timeout' })
      else if (error instanceof UnsupportedEncoderControlError && weightedPrediction(point) && point.gpuId !== undefined &&
          !verifiedWeightedPrediction.has(candidateDeviceKey(point))) {
        unsupported.set(candidateDeviceKey(point), error.message)
        report({ point, status: 'unsupported', reason: error.message })
      } else if (error instanceof CandidateMeasurementError) report({ point, status: 'unverified',
        reason: error instanceof UnsupportedEncoderControlError && verifiedWeightedPrediction.has(candidateDeviceKey(point))
          ? 'conflicting-positive-capability-evidence: ' + error.message : error.message })
      else throw error
      return false
    }
    checked.add(family)
    if (weightedPrediction(point)) verifiedWeightedPrediction.add(candidateDeviceKey(point))
    report({ point, status: 'verified-encode' })
    liveProbeCount += 1
    return true
  }
  return {
    admit,
    unsupportedReason,
    get firstProbe() { return liveProbeCount === 0 },
    get liveProbeCount() { return liveProbeCount },
    hasMeasurementSlot(limit: number) { return cachedSlots + liveProbeCount < limit },
  }
}

type OptimStreamProbeDecision = {
  reason: 'objective-coverage' | 'objective-improvement' |
    'objective-no-time-fit' | 'objective-warm-start' | 'objective-no-safe-coordinate' | 'objective-certified-gap' | 'objective-economic-stop' | 'no-eligible-coordinate'
  point?: CandidateEncodingParameters
  pending: number
  observations: number
  priority?: number
  completionProbability?: number
  expectedProbeMs?: number
  prediction?: OptimStreamProbePrediction
  calibratedOptimalityGapUpperBound?: number
  optimalityGapTolerance?: number
  economicStop?: OptimStreamEconomicStop
  economicAssessment?: OptimStreamEconomicAssessment
  resolution?: { unsupportedCount: number; unresolvedAttempted: Array<{ key: string; reason: string }> }
  selectionTiming?: { preparationMs: number; objectiveMs: number; totalMs: number; cooperativeYields: number; predictedNoFit: number }
  lexicographicAllocation?: { eligibleFamilies: number; attemptedFamilies: number; earnedContrastFamilies: number;
    selectedContrastFamilies: number; selectedFamily?: string }
  optimizerWallMs?: number
  hybridNominations?: Array<{ strategy: 'lexicographic' | 'size-bracket'; point?: CandidateEncodingParameters; wallMs: number;
    reason?: OptimStreamProbeDecision['reason']; allocation?: OptimStreamProbeDecision['lexicographicAllocation'] }>
  acquisitionScope?: { stage: 'hardware-seed' | 'hardware-preset' | 'control-contrast' | 'software-reserve' | 'unrestricted'; eligible: number; pending: number; retriedUnrestricted: boolean; retriedSeedDomain?: boolean; hardwarePresets?: { total: number; attempted: number; pendingUnattempted: number };
    controlContrast?: { stage: 'awaiting-coverage' | 'evaluated'; ready: number; deferred: number } }
}

export type OptimStreamProbeOptions = {
  firstProbe?: boolean
  reserveSoftwareProbe?: boolean
  /** Restrict proposals, never the shared observations or coordinate domain. */
  candidateKeys?: ReadonlySet<string>
  /** Advisory extra actions for shared Bayesian lookahead, never a domain restriction. */
  acquisitionNominations?: ReadonlySet<string>
  /** Explicit negative capability receipts; never measurements or forecasts. */
  unsupportedKeys?: ReadonlySet<string>
  maximumOutputBytesPerSecond?: number
  probeWallMs?: ReadonlyMap<string, number>
  posteriorCache?: OptimStreamPosteriorCache
  sizeLowerBounds?: readonly OptimStreamSizeLowerBound[]
  feasibilityPolicy?: OptimStreamFeasibilityPolicy
  warmStarts?: readonly { candidateKey: string; probeWallMs: number; sameSource?: true }[]
  timeBudget?: OptimStreamTimeBudget
  onDecision?: (decision: OptimStreamProbeDecision) => void
}

export async function nextOptimStreamProbeAsync(
  signal: AbortSignal | undefined,
  catalogue: readonly CandidateEncodingParameters[],
  measurements: readonly MeasuredCandidate[],
  attempted: ReadonlySet<string>,
  options: OptimStreamProbeOptions = {},
): Promise<CandidateEncodingParameters | undefined> {
  signal?.throwIfAborted()
  const selectionStartedAt = performance.now()
  let objectiveStartedAt: number | undefined
  let cooperativeYields = 0, predictedNoFit = 0
  const deadline = options.timeBudget === undefined ? Infinity : performance.now() + options.timeBudget.remainingMs
  const measureByKey = new Map<string, MeasuredCandidate | null>()
  for (const measurement of measurements) {
    const key = candidateEncodingKey(measurement)
    measureByKey.set(key, measureByKey.has(key) ? null : measurement)
  }
  const explored: CandidateEncodingParameters[] = []
  const pending: CandidateEncodingParameters[] = []
  const observations: MeasuredCandidate[] = []
  const sliceMs = 8
  let yieldAt = performance.now() + sliceMs
  let calibratedGap: number | undefined
  let economicStop: OptimStreamEconomicStop | undefined
  let economicAssessment: OptimStreamEconomicAssessment | undefined
  let acquisitionScope: OptimStreamProbeDecision['acquisitionScope']
  const choose = (reason: OptimStreamProbeDecision['reason'], point?: CandidateEncodingParameters,
    model?: { gainPerSecond?: number; completionProbability?: number; expectedProbeMs?: number; prediction?: OptimStreamProbePrediction }) => {
    const totalMs = performance.now() - selectionStartedAt
    const objectiveMs = objectiveStartedAt === undefined ? 0 : performance.now() - objectiveStartedAt
    options.onDecision?.({ reason, point, pending: pending.length, observations: observations.length,
      selectionTiming: { preparationMs: Math.max(0, totalMs - objectiveMs), objectiveMs, totalMs, cooperativeYields, predictedNoFit },
      priority: model?.gainPerSecond, completionProbability: model?.completionProbability, expectedProbeMs: model?.expectedProbeMs,
      prediction: model?.prediction, economicAssessment, acquisitionScope, ...(reason === 'objective-economic-stop' ? { economicStop } : {}),
      ...(reason === 'objective-certified-gap' ? {
        calibratedOptimalityGapUpperBound: calibratedGap,
        optimalityGapTolerance: options.feasibilityPolicy?.calibration?.toleranceParetoPercent,
      } : {}) })
    return point
  }

  for (const point of catalogue) {
    const now = performance.now()
    if (now >= deadline) return choose('objective-no-time-fit')
    if (now >= yieldAt) {
      cooperativeYields++
      await setImmediate(undefined, { signal })
      signal?.throwIfAborted()
      yieldAt = performance.now() + sliceMs
    }
    const key = candidateEncodingKey(point)
    if (options.unsupportedKeys?.has(key)) continue
    if (!attempted.has(key)) {
      if (!options.candidateKeys || options.candidateKeys.has(key)) pending.push(point)
      continue
    }
    explored.push(point)
    const measurement = measureByKey.get(key)
    if (measurement === null) throw new Error('OptimStream encountered duplicate evidence for an attempted coordinate')
    if (measurement) observations.push(measurement)
  }
  if (new Set(observations.map(point => point.metricBasis?.model ?? LEGACY_VMAF_MODEL)).size > 1) {
    throw new Error('OptimStream cannot search using mixed scoring models')
  }
  if (!pending.length) return choose('no-eligible-coordinate')
  // Keep measurement arrival order so appended live evidence extends the GP factor.
  const observed = new Set(observations)
  const comparable = measurements.filter(point => observed.has(point) && isComparableOptimStreamObservation(point))
  // The proposal basis is diagnostic even before the metric is calibrated.
  // Output eligibility remains exclusively in the final selection contract.
  const eligible = comparable.filter(point => options.maximumOutputBytesPerSecond === undefined ||
    measuredBytesPerSecond(point) <= options.maximumOutputBytesPerSecond)
  const structural = comparableStructuralVmaf(eligible)
  const structuralPlan = structural?.get(eligible[0])?.plan
  const evidence = comparable.map(point => {
    const score = structuralPlan === undefined ? undefined : structuralVmafForRanking(point)
    return { point, probeMs: options.probeWallMs?.get(candidateEncodingKey(point)),
      rankingP5: score && score.plan === structuralPlan ? score.worstSceneP5 : undefined }
  })
  const activeKeys = new Set(explored.map(candidateEncodingKey))
  const sizeLowerBounds = options.sizeLowerBounds?.filter(row => activeKeys.has(candidateEncodingKey(row)))
  const budget = options.timeBudget && { ...options.timeBudget, remainingMs: Math.max(0, deadline - performance.now()) }
  // Every verified hardware encoder/GPU family gets one real probe before
  // objective refinement can spend the budget inside an already-seeded family.
  // The family key deliberately excludes preset, quality, and controls here.
  const attemptsByDevice = new Map<string, number>()
  for (const point of explored) {
    if (point.gpuId === undefined) continue
    const key = candidateDepthLaneKey(point)
    attemptsByDevice.set(key, (attemptsByDevice.get(key) ?? 0) + 1)
  }
  const hardwareDeviceKeys = new Set(catalogue.filter(point => point.gpuId !== undefined).map(candidateDepthLaneKey))
  // Reserve the final bounded measurement slot for an unobserved verified software
  // candidate, after hardware has actually been measured. A time-infeasible
  // software candidate must not prevent an otherwise feasible hardware probe.
  const reservedSoftware = options.reserveSoftwareProbe && !options.feasibilityPolicy?.economics && !options.firstProbe &&
    observations.some(point => point.gpuId !== undefined) &&
    !observations.some(point => point.gpuId === undefined)
    ? pending.filter(point => point.gpuId === undefined) : []
  if (!options.feasibilityPolicy?.calibration && (options.firstProbe ?? explored.length === 0) && options.warmStarts?.length) {
    const legalHardware = new Map(pending.filter(point => point.gpuId !== undefined)
      .map(point => [candidateEncodingKey(point), point]))
    // Same-title settings are remeasured. Cross-title seeds do not bypass the hierarchical model.
    const warm = selectWarmStart(options.warmStarts, legalHardware,
      point => Math.min(budget?.remainingMs ?? Infinity, budget?.candidateMs?.(point) ?? Infinity),
      seed => Boolean(seed.sameSource || (!options.feasibilityPolicy && !evidence.some(({ point }) => point.gpuId !== undefined))))
    if (warm) return choose('objective-warm-start', warm.point, { expectedProbeMs: warm.expectedProbeMs })
  }
  const timeAllowed = (point: CandidateEncodingParameters) => Math.min(budget?.remainingMs ?? Infinity, budget?.candidateMs?.(point) ?? Infinity) > 0
  const hardwareSeed = !reservedSoftware.length && hardwareDeviceKeys.size > 1 && pending.find(point => point.gpuId !== undefined &&
    !attemptsByDevice.has(candidateDepthLaneKey(point)) && !point.measuredEncoderControl && !point.measuredRateControlMode && timeAllowed(point))
  if (hardwareSeed && !options.feasibilityPolicy) {
    // Cover each device/encoder once, using the existing middle-of-family seed rule.
    // Do not spend three probes per device repeating the least compressed endpoint.
    const familyKey = candidateFamilyKey(hardwareSeed)
    const family = pending.filter(point => candidateFamilyKey(point) === familyKey && timeAllowed(point))
      .sort((left, right) => left.quality - right.quality)
    return choose('objective-coverage', middleQuality(family))
  }
  // Coverage is an acquisition restriction, not a bypass of the size model.
  // Try a fresh encoder/device/depth lane before refining seeded lanes.
  const unseededLanes = options.feasibilityPolicy && !options.feasibilityPolicy.calibration &&
    !reservedSoftware.length
    ? pending.filter(point => point.gpuId !== undefined && !attemptsByDevice.has(candidateDepthLaneKey(point)) &&
        !point.measuredEncoderControl && !point.measuredRateControlMode && timeAllowed(point)) : []
  const hybrid = options.feasibilityPolicy?.economics?.terminalObjectives?.length === 5 && !options.feasibilityPolicy.calibration
  const baselineHardware = (point: CandidateEncodingParameters) => point.gpuId !== undefined &&
    !point.measuredEncoderControl && !point.measuredRateControlMode
  const hardwareFamilies = new Set(catalogue.filter(point => baselineHardware(point) && !options.unsupportedKeys?.has(candidateEncodingKey(point))).map(candidateFamilyKey))
  const attemptedHardwareFamilies = new Set(explored.filter(baselineHardware).map(candidateFamilyKey))
  const unseededPresets = hybrid && !reservedSoftware.length && !unseededLanes.length
    ? pending.filter(point => baselineHardware(point) && !attemptedHardwareFamilies.has(candidateFamilyKey(point)) && timeAllowed(point)) : []
  const unseeded = unseededLanes.length ? unseededLanes : unseededPresets
  const seedStage = unseededLanes.length ? 'hardware-seed' : 'hardware-preset'
  const hardwarePresets = hybrid ? { total: hardwareFamilies.size, attempted: attemptedHardwareFamilies.size,
    pendingUnattempted: new Set(pending.filter(point => baselineHardware(point) &&
      !attemptedHardwareFamilies.has(candidateFamilyKey(point))).map(candidateFamilyKey)).size } : undefined
  // The same midpoint rule used by Lexicographic supplies an informative
  // starting coordinate in each cold family. Compatible transfer observations
  // can instead inform the full lane's learned proposal. This restriction is
  // coverage-only, never a pruning or convergence proof.
  const historicalLanes = new Set(options.feasibilityPolicy?.history.map(row => candidateDepthLaneKey(row.point)))
  const seedChoices = options.feasibilityPolicy?.economics
    ? [...groupMeasurementsBy(unseeded, candidateFamilyKey).values()].flatMap(family =>
      historicalLanes.has(candidateDepthLaneKey(family[0])) && !unseededPresets.length ? family :
        [middleQuality([...family].sort((a, b) => a.quality - b.quality))])
    : unseeded
  let retrySeedDomain = seedChoices.length > 0 && seedChoices.length < unseeded.length
  // A control effect is identifiable only against a baseline. Establish a
  // within-family rate/quality contrast before changing controls; observe
  // each component separately before proposing their interaction.
  // The unrestricted domain remains available if staged acquisition stalls.
  const baselineContrasts = new Map<string, Set<number>>()
  const measuredFamilies = new Set<string>()
  for (const row of comparable) {
    const family = candidateFamilyKey(row)
    measuredFamilies.add(family)
    if (!row.measuredEncoderControl) {
      const qualities = baselineContrasts.get(family) ?? new Set<number>()
      qualities.add(row.quality)
      baselineContrasts.set(family, qualities)
    }
  }
  const controlReady = new Map<string, boolean>()
  const staged = options.feasibilityPolicy?.economics && !options.feasibilityPolicy.calibration &&
    !reservedSoftware.length && !seedChoices.length ? pending.filter(point => {
      if (!point.measuredEncoderControl) return true
      const family = candidateFamilyKey(point)
      let ready = controlReady.get(family)
      if (ready === undefined) {
        const baseline = candidateFamilyKey({ ...point, measuredEncoderControl: undefined })
        const controls = parseMeasuredEncoderControl(point.measuredEncoderControl, point.encoder)
        ready = (baselineContrasts.get(baseline)?.size ?? 0) >= 2 &&
          (controls.length === 1 || controls.every(control => measuredFamilies.has(
            candidateFamilyKey({ ...point, measuredEncoderControl: control }))))
        controlReady.set(family, ready)
      }
      return ready
    }) : pending
  const choices = reservedSoftware.length ? reservedSoftware : seedChoices.length ? seedChoices :
    staged.length ? staged : pending
  let restricted = choices.length !== pending.length
  acquisitionScope = { stage: reservedSoftware.length ? 'software-reserve' : seedChoices.length ? seedStage :
    restricted ? 'control-contrast' : 'unrestricted', eligible: choices.length, pending: pending.length, retriedUnrestricted: false,
    ...(hybrid ? { hardwarePresets, controlContrast: {
      stage: seedChoices.length || reservedSoftware.length ? 'awaiting-coverage' : 'evaluated',
      ready: seedChoices.length || reservedSoftware.length ? 0 : staged.filter(point => point.measuredEncoderControl).length,
      deferred: pending.filter(point => point.measuredEncoderControl).length -
        (seedChoices.length || reservedSoftware.length ? 0 : staged.filter(point => point.measuredEncoderControl).length) } } : {}) }
  const feasibilityPolicy = options.feasibilityPolicy && {
    ...options.feasibilityPolicy, unsupportedKeys: options.unsupportedKeys, acquisitionNominations: options.acquisitionNominations, onConvergenceBound: (gap: number) => {
      calibratedGap = gap
      options.feasibilityPolicy?.onConvergenceBound?.(gap)
    },
    onEconomicStop: (estimate: OptimStreamEconomicStop) => {
      economicStop = estimate
      options.feasibilityPolicy?.onEconomicStop?.(estimate)
    },
    onEconomicAssessment: (assessment: OptimStreamEconomicAssessment) => {
      economicAssessment = assessment
      options.feasibilityPolicy?.onEconomicAssessment?.(assessment)
    },
  }
  const objective = (choices: CandidateEncodingParameters[], coverageOnly = false) => {
    predictedNoFit = 0
    return optimStreamObjectiveSteps(catalogue, choices, explored, evidence, options.maximumOutputBytesPerSecond,
      budget && { ...budget, remainingMs: Math.max(0, deadline - performance.now()),
        onPredictedNoFit: () => { predictedNoFit++; budget.onPredictedNoFit?.() } },
      options.firstProbe, options.posteriorCache, sizeLowerBounds, feasibilityPolicy && { ...feasibilityPolicy, coverageOnly })
  }
  objectiveStartedAt = performance.now()
  let steps = objective(choices, seedChoices.length > 0 && reservedSoftware.length === 0)
  for (let step = steps.next(); ; step = steps.next()) {
    const now = performance.now()
    if (now >= deadline) return choose('objective-no-time-fit')
    if (step.done) {
      const model = step.value
      if (!model && calibratedGap !== undefined && feasibilityPolicy?.calibration &&
        calibratedGap <= feasibilityPolicy.calibration.toleranceParetoPercent) return choose('objective-certified-gap')
      if (!model && economicStop) return choose('objective-economic-stop')
      // A midpoint is a nomination, not the only permissible cold-lane
      // coordinate. Exhaust the ordinary seed domain before lifting coverage.
      if (!model && retrySeedDomain) {
        retrySeedDomain = false
        restricted = unseeded.length !== pending.length
        acquisitionScope = { ...acquisitionScope, stage: seedStage, eligible: unseeded.length, pending: pending.length,
          retriedUnrestricted: false, retriedSeedDomain: true }
        steps = objective(unseeded, true)
        continue
      }
      if (!model && restricted) {
        restricted = false
        acquisitionScope = { ...acquisitionScope, stage: 'unrestricted', eligible: pending.length, pending: pending.length, retriedUnrestricted: true,
          retriedSeedDomain: acquisitionScope?.retriedSeedDomain }
        steps = objective(pending)
        continue
      }
      if (!model && predictedNoFit > 0) return choose('objective-no-time-fit')
      if (!model && options.feasibilityPolicy && (!budget || pending.some(timeAllowed))) return choose('objective-no-safe-coordinate')
      if (!model && budget) return choose('objective-no-time-fit')
      return choose(model?.gainPerSecond === undefined ? 'objective-coverage' : 'objective-improvement', model?.point, model)
    }
    if (now < yieldAt) continue
    cooperativeYields++
    await setImmediate(undefined, { signal })
    signal?.throwIfAborted()
    yieldAt = performance.now() + sliceMs
  }
}

/** All configured presets for all independently verified devices. */
export function buildJointComparisonLadder(
  targetCodec: OptimizationVideoCodec,
  devices: readonly { encoder: string; gpuId?: string }[],
  optimStream = false,
): CandidateEncodingParameters[] {
  const ordinary = devices.flatMap(device => {
    const points = buildAvailableCandidateLadder(
      targetCodec, device.gpuId === undefined ? 'software' : 'hardware', [device], device.gpuId,
    )
    if (!optimStream || !device.gpuId || !optimStreamUsesNvenc(device.encoder) || points.some(point => point.preset === 'p4')) return points
    // P4 is FFmpeg's named NVENC default, not an alias for a quality coordinate.
    return [...points, ...points.filter(point => point.preset === points[0]?.preset).map(point => ({ ...point, preset: 'p4' }))]
  })
  if (targetCodec !== 'hevc') return ordinary
  const nativeFamilies = ordinary.filter(point => point.encoder === 'nvenc_h265' &&
    point.gpuId !== undefined && point.preset === NVENC_HEVC_CONSTQP.preset)
  const distinct = [...new Map(nativeFamilies.map(point => [candidateFamilyKey(point), point])).values()]
  return [...ordinary, ...distinct.flatMap(point => NVENC_HEVC_CONSTQP.qualities.map(quality => ({
    ...point, quality, measuredRateControlMode: 'nvenc-hevc-constqp' as const,
  })))]
}

/** Shared app/CLI candidate planning over an already verified snapshot. */
export function buildAvailableCandidateLadder(
  targetCodec: OptimizationVideoCodec,
  encoderPolicy: OptimizationEncoderPolicy,
  devices: readonly { encoder: string; gpuId?: string }[],
  selectedGpuId?: string | null,
  prior?: { entries: readonly OptimizationCalibrationEntry[]; profile: OptimizationQualityProfile; maximumOutputBytesPerSecond: number },
): CandidateEncodingParameters[] {
  const software = devices.filter(device => device.gpuId === undefined)
  const hardware = devices.filter((device): device is { encoder: string; gpuId: string } => device.gpuId !== undefined)
  if (encoderPolicy === 'automatic') {
    return [
      ...(hardware.length ? buildCandidateLadder(targetCodec, 'automatic', undefined, hardware, prior) : []),
      ...software.flatMap(device => buildCandidateLadder(targetCodec, 'automatic', device.encoder, undefined, prior)),
    ]
  }
  if (encoderPolicy === 'software') return software.flatMap(device => buildCandidateLadder(targetCodec, 'software', device.encoder))
  const selectedHardware = hardware.find(device => device.gpuId === selectedGpuId)
  if (!selectedHardware) return []
  return buildCandidateLadder(targetCodec, 'hardware', selectedHardware.encoder)
    .map(candidate => ({ ...candidate, gpuId: selectedHardware.gpuId }))
}
interface QualityGates {
  vmafMean: number
  vmafP5: number
  cambiMean: number
}

interface MeasuredCandidateEvaluation {
  candidate: MeasuredCandidate
  passed: boolean
  qualityPassed: boolean
  failedGates: string[]
}

const QUALITY_GATES: Record<OptimizationQualityProfile, QualityGates> = APP_CONFIG.transcoding.qualityGates

/** Inventory grouping uses known technical metadata; the later measured scope is stricter. */
export function calibrationInventoryKey(item: Pick<MediaItem, 'source_id' | 'library_id' | 'type' | 'video_codec' | 'hdr_format' | 'width' | 'height' | 'color_bit_depth' | 'video_frame_rate' | 'color_space' | 'dolby_vision_profile' | 'container'>): string {
  const hdr = item.hdr_format?.trim().toLowerCase()
  const container = item.container?.split(',')[0].trim().toLowerCase()
  return JSON.stringify([
    item.source_id, item.library_id, item.type, normalizeVideoCodec(item.video_codec),
    hdr === 'none' || hdr === 'sdr' ? 'sdr' : hdr, item.width, item.height,
    item.color_bit_depth, item.video_frame_rate, item.color_space?.trim().toLowerCase(),
    item.dolby_vision_profile ?? null,
    container === 'mkv' ? 'matroska' : ['mp4', 'm4v', 'mov'].includes(container ?? '') ? 'mp4' : container,
  ])
}

type CalibrationTitle = Pick<MediaItem, 'id' | 'type' | 'series_identity_key' | 'series_title' | 'file_path' | 'width' | 'height' | 'video_bitrate_kbps' | 'video_frame_rate'> &
  Partial<Pick<MediaItem, 'title' | 'year' | 'imdb_id' | 'tmdb_id' | 'series_tmdb_id'>>

function calibrationTitleKey(item: CalibrationTitle): string | undefined {
  if (item.type === 'episode') {
    const series = item.series_tmdb_id ? ['tmdb', item.series_tmdb_id] :
      item.series_identity_key?.trim() ? ['series', item.series_identity_key.trim()] :
        item.series_title?.trim() ? ['title', item.series_title.trim().toLowerCase()] : undefined
    return series ? JSON.stringify(['episode', ...series]) : undefined
  }
  // Different editions/files of one named movie are not independent holdouts.
  const title = item.title?.trim().toLowerCase()
  const movie = item.tmdb_id ? ['tmdb', item.tmdb_id] : item.imdb_id ? ['imdb', item.imdb_id] :
    title ? ['title', title, item.year ?? null] : undefined
  return movie ? JSON.stringify(['movie', ...movie]) : undefined
}

/** Select independent titles deterministically across resolution, bitrate and frame rate. */
export function selectCalibrationRepresentatives<T extends CalibrationTitle>(
  items: T[], limit: number,
): Array<{ item: T; role: 'calibration' | 'holdout' }> {
  const compare = (left: T, right: T) =>
    left.width * left.height - right.width * right.height ||
    left.video_bitrate_kbps - right.video_bitrate_kbps ||
    (left.video_frame_rate ?? 0) - (right.video_frame_rate ?? 0) ||
    (left.id ?? 0) - (right.id ?? 0) ||
    (left.file_path < right.file_path ? -1 : left.file_path > right.file_path ? 1 : 0)
  const titles = new Map<string, T[]>()
  for (const item of items) {
    const identity = calibrationTitleKey(item)
    if (!identity) continue
    const group = titles.get(identity) ?? []
    group.push(item)
    titles.set(identity, group)
  }
  const ordered = [...titles.values()].map(group => group.sort(compare)[Math.floor((group.length - 1) / 2)]).sort(compare)
  const count = Math.min(ordered.length, limit)
  if (!count) return []
  const indices = count === 1 ? [Math.floor((ordered.length - 1) / 2)] :
    Array.from({ length: count }, (_, index) => Math.round(index * (ordered.length - 1) / (count - 1)))
  return indices.map((index, position) => ({ item: ordered[index], role: position === 0 || position === count - 1 && count > 2 ? 'calibration' : 'holdout' }))
}

export function getImpossibleQualityReason(
  profile: OptimizationQualityProfile,
  vmafScores: number[],
  cambiScores: number[],
  totalFrames: number,
): string | undefined {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0 || vmafScores.length > totalFrames || cambiScores.length > totalFrames) throw new Error('Quality bound requires valid accumulated scores and total frame count')
  const gates = QUALITY_GATES[profile]
  const remaining = totalFrames - vmafScores.length
  const optimisticMean = (vmafScores.reduce((sum, score) => sum + score, 0) + remaining * 100) / totalFrames
  if (optimisticMean < gates.vmafMean) return `VMAF mean cannot reach ${gates.vmafMean} even if all remaining frames score 100`
  const failedTailFrames = vmafScores.filter(score => score < gates.vmafP5).length
  if (failedTailFrames > Math.floor(totalFrames * VMAF_LOW_PERCENTILE)) return `VMAF p5 cannot reach ${gates.vmafP5} with ${failedTailFrames} below-threshold frames`
  const optimisticCambi = cambiScores.reduce((sum, score) => sum + score, 0) / totalFrames
  if (optimisticCambi > gates.cambiMean) return `CAMBI cannot reach ${gates.cambiMean} even if all remaining frames score 0`
  return undefined
}

export class MeasuredQualityError extends Error {
  constructor(message: string, public readonly decisionStatus: 'quality_threshold_unmet' | 'incompatible' | 'no_positive_savings') {
    super(message)
    this.name = 'MeasuredQualityError'
  }
}

/** Rank eligible settings identically for selection and frontier confirmation. */
function compareMeasuredCandidateQualityThenSize(left: MeasuredCandidate, right: MeasuredCandidate): number {
  const bytes = measuredBytesPerSecond(left) - measuredBytesPerSecond(right)
  const effort = (measuredEncodeMillisecondsPerSecond(left) ?? Number.POSITIVE_INFINITY) -
    (measuredEncodeMillisecondsPerSecond(right) ?? Number.POSITIVE_INFINITY)
  const leftKey = candidateEncodingKey(left)
  const rightKey = candidateEncodingKey(right)
  return right.vmafP5 - left.vmafP5 || right.vmafMean - left.vmafMean || bytes || effort || (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0)
}

export function structuralVmafForRanking(row: MeasuredCandidate) {
  const windows = row.grainDiagnostics
  if (row.incompleteMeasurement || row.metricBasis?.model !== SDR_VMAF_V1_MODEL || !windows?.length) return
  let frames = 0, mean = 0, worstSceneP5 = 100
  const plan: number[][] = []
  for (const [index, window] of windows.entries()) {
    if (!window || window.sampleIndex !== index || !('structural' in window) || !window.structural) return
    const { structural } = window
    const sourceFrames = window.source.sourceRemoved?.frames
    if (!Number.isSafeInteger(sourceFrames) || sourceFrames <= 0 || !Number.isSafeInteger(structural.frames) ||
        structural.frames !== sourceFrames ||
        ![structural.vmafMean, structural.vmafP5].every(v => Number.isFinite(v) && v >= 0 && v <= 100)) return
    plan.push([structural.frames, sourceFrames])
    frames += structural.frames
    mean += structural.frames * structural.vmafMean
    worstSceneP5 = Math.min(worstSceneP5, structural.vmafP5)
  }
  return { worstSceneP5, mean: mean / frames, plan: JSON.stringify(plan) }
}

function comparableStructuralVmaf(rows: readonly MeasuredCandidate[]) {
  const scores = rows.map(structuralVmafForRanking)
  const [first] = scores
  return first && scores.every(score => score?.plan === first.plan)
    ? new Map(rows.map((row, index) => [row, scores[index]!])) : undefined
}

export function optimStreamGrainRankingBasis(rows: readonly MeasuredCandidate[]) {
  return comparableStructuralVmaf(rows)
    ? { mode: 'symmetric-filtered', reason: 'measured-source-residual-in-all-windows', percentile: 'worst-window-p5', grainSimilarityEvaluated: false } as const
    : { mode: 'primary-reference', reason: 'no-comparable-structural-evidence', grainSimilarityEvaluated: false } as const
}

function measuredCandidateOrder(filtered: ReturnType<typeof comparableStructuralVmaf>) {
  return (left: MeasuredCandidate, right: MeasuredCandidate) => {
    const a = filtered?.get(left), b = filtered?.get(right)
    return (a && b ? b.worstSceneP5 - a.worstSceneP5 || b.mean - a.mean : 0) ||
      compareMeasuredCandidateQualityThenSize(left, right)
  }
}

export function measuredBytesPerSecond(row: MeasuredCandidate): number {
  return row.outputBytes / row.sampledDurationSeconds
}

function measuredEncodeMillisecondsPerSecond(row: MeasuredCandidate): number | undefined {
  const ms = row.encodingDurationMs
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms / row.sampledDurationSeconds : undefined
}

function measuredTradeoffFrontier(rows: readonly MeasuredCandidate[], includeBanding: boolean, filtered: ReturnType<typeof comparableStructuralVmaf>): MeasuredCandidate[] {
  const metrics = rows.map(row => ({
    row, size: measuredBytesPerSecond(row), time: measuredEncodeMillisecondsPerSecond(row), structural: filtered?.get(row),
  }))
  return metrics.filter(candidate => !metrics.some(other => other !== candidate &&
    other.size <= candidate.size &&
    other.row.vmafMean >= candidate.row.vmafMean && other.row.vmafP5 >= candidate.row.vmafP5 &&
    (!candidate.structural || other.structural && other.structural.mean >= candidate.structural.mean &&
      other.structural.worstSceneP5 >= candidate.structural.worstSceneP5) &&
    (!includeBanding || other.row.cambiMean <= candidate.row.cambiMean) &&
    (candidate.time === undefined || other.time !== undefined && other.time <= candidate.time) &&
    (other.size < candidate.size || other.row.vmafMean > candidate.row.vmafMean || other.row.vmafP5 > candidate.row.vmafP5 ||
      includeBanding && other.row.cambiMean < candidate.row.cambiMean ||
      candidate.structural && other.structural && (other.structural.mean > candidate.structural.mean ||
        other.structural.worstSceneP5 > candidate.structural.worstSceneP5) ||
      other.time !== undefined && candidate.time !== undefined && other.time < candidate.time)
  )).map(({ row }) => row)
}

export function isComparableOptimStreamObservation(row: MeasuredCandidate): boolean {
  return row.incompleteMeasurement !== true && !row.qualityRejectedReason && !row.playbackBlockers?.length &&
    hasValidMeasuredCandidateMetrics(row)
}

function inBudgetOptimStreamObservations(
  candidates: readonly MeasuredCandidate[], maximumOutputBytesPerSecond: number | undefined,
): MeasuredCandidate[] {
  if (maximumOutputBytesPerSecond === undefined || !Number.isFinite(maximumOutputBytesPerSecond) ||
    maximumOutputBytesPerSecond <= 0 || new Set(candidates.map(row => row.metricBasis?.model ?? LEGACY_VMAF_MODEL)).size !== 1) return []
  return candidates.filter(row => isComparableOptimStreamObservation(row) &&
    measuredBytesPerSecond(row) <= maximumOutputBytesPerSecond)
}

/** A sample leader is not authorization to encode or replace the original. */
export function bestInBudgetOptimStreamObservation(
  candidates: readonly MeasuredCandidate[], maximumOutputBytesPerSecond: number | undefined,
): MeasuredCandidate | undefined {
  const eligible = inBudgetOptimStreamObservations(candidates, maximumOutputBytesPerSecond)
  return eligible.sort(measuredCandidateOrder(comparableStructuralVmaf(eligible)))[0]
}

/** Discard a point only if another is at least as good on all measured axes and better on one. */
export function inBudgetOptimStreamTradeoffs(
  candidates: readonly MeasuredCandidate[], maximumOutputBytesPerSecond: number | undefined,
): MeasuredCandidate[] {
  const timed = inBudgetOptimStreamObservations(candidates, maximumOutputBytesPerSecond)
    .filter(row => measuredEncodeMillisecondsPerSecond(row) !== undefined)
  const structural = comparableStructuralVmaf(timed)
  return measuredTradeoffFrontier(timed, false, structural).sort(measuredCandidateOrder(structural))
}

/** Economic inputs refer to the whole source, not its tuning sample. An
 * optional exchange rate represents the value of one second of compute in
 * saved bytes. No arbitrary financial or percentage cutoff is assumed. */
/** Explicit byte-equivalent resource valuation; null leaves economic veto disabled. */
export function configuredOptimStreamComputeValue(): number | undefined {
  const value: unknown = APP_CONFIG.transcoding.bytesPerComputeSecond
  if (value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error('Invalid transcoding.bytesPerComputeSecond')
  return value
}

/** The optional valuation uses whole-source duration in both callers. */
export function optimStreamEconomicSearch(sourceDurationSeconds: number) {
  const bytesPerComputeSecond = configuredOptimStreamComputeValue()
  // Null selects the measured opportunity-cost policy; explicit zero
  // retains quality discovery without imposing an economic cutoff.
  return { sourceDurationSeconds, bytesPerComputeSecond }
}

function configuredKneeSensitivity(): number {
  const value = APP_CONFIG.transcoding.kneeSensitivity
  if (!Number.isFinite(value) || value < 0) throw new Error('Invalid transcoding.kneeSensitivity')
  return value
}

export interface OptimStreamEconomics {
  sourceDurationSeconds: number
  sourceSizeBytes?: number
  searchWallSeconds?: number
  verificationSeconds?: number
  bytesPerComputeSecond?: number
}

function measuredEconomics(row: MeasuredCandidate, cap: number, economics: OptimStreamEconomics) {
  const duration = economics.sourceDurationSeconds
  const projectedSavingsBytes = Math.max(0, cap - measuredBytesPerSecond(row)) * duration
  const effort = measuredEncodeMillisecondsPerSecond(row)
  const projectedEncodeSeconds = effort === undefined ? undefined : effort * duration / 1000
  const projectedSavingsPercent = economics.sourceSizeBytes && economics.sourceSizeBytes > 0
    ? 100 * projectedSavingsBytes / economics.sourceSizeBytes : undefined
  const breakEvenBytesPerComputeSecond = projectedEncodeSeconds === undefined ? undefined : projectedSavingsBytes / projectedEncodeSeconds
  const totalSeconds = projectedEncodeSeconds === undefined ? undefined : projectedEncodeSeconds +
    (economics.searchWallSeconds ?? 0) + (economics.verificationSeconds ?? 0)
  const fullOperationBreakEven = totalSeconds === undefined ? undefined : projectedSavingsBytes / totalSeconds
  // Price the complete operation. Search time is real work even when it does
  // not produce a published file, so it cannot disappear inside encode cost.
  const netSavingsBytes = economics.bytesPerComputeSecond === undefined || totalSeconds === undefined ? undefined
    : projectedSavingsBytes - economics.bytesPerComputeSecond * totalSeconds
  return { projectedSavingsBytes, projectedSavingsPercent, projectedEncodeSeconds,
    breakEvenBytesPerComputeSecond, fullOperationBreakEven, netSavingsBytes,
    worthEncoding: netSavingsBytes === undefined ? undefined : netSavingsBytes > 0 }
}

/** Kneedle-style maximum chord deviation on the measured quality/savings
 * skyline. Normalize only within the allowed degradation band. If no
 * positive interior knee exists, retain the higher-quality endpoint.
 * Different configurations with the same response are interchangeable here. */
function measuredKnee(rows: readonly MeasuredCandidate[], quality: (row: MeasuredCandidate) => number,
  order: (left: MeasuredCandidate, right: MeasuredCandidate) => number): MeasuredCandidate {
  const first = [...rows].sort(order)[0]
  const last = [...rows].sort((a, b) => measuredBytesPerSecond(a) - measuredBytesPerSecond(b) || order(a, b))[0]
  const spanQ = quality(first) - quality(last)
  const spanR = measuredBytesPerSecond(first) - measuredBytesPerSecond(last)
  if (!(spanQ > 0) || !(spanR > 0)) return first
  // Use distinct skyline spacing rather than repeated or dominated probes.
  const ordered = [...rows].sort(order)
  let smallestRate = Infinity
  const skyline = ordered.filter(row => {
    const rate = measuredBytesPerSecond(row)
    if (rate >= smallestRate) return false
    smallestRate = rate
    return true
  })
  const qualitySteps = skyline.slice(1).map((row, i) => (quality(skyline[i]) - quality(row)) / spanQ)
    .filter(step => step > 0).sort((a, b) => a - b)
  const middle = Math.floor(qualitySteps.length / 2)
  const resolution = qualitySteps.length ? (qualitySteps[middle] + qualitySteps[Math.floor((qualitySteps.length - 1) / 2)]) / 2 : 0
  const numericalTolerance = Number.EPSILON * (Math.abs(quality(first)) / spanQ + 1) * 16
  const prominence = Math.max(numericalTolerance, configuredKneeSensitivity() * resolution / 2)
  let best = first, deviation = 0
  for (const row of skyline) {
    const gain = (measuredBytesPerSecond(first) - measuredBytesPerSecond(row)) / spanR -
      (quality(first) - quality(row)) / spanQ
    if (gain > deviation + numericalTolerance) { best = row; deviation = gain }
  }
  return deviation > prominence ? best : first
}

/** Derive three nested compromises from one exact feasible quality reference.
 * Existing profile differences are provisional maximum RELATIVE degradation
 * allowances, not new absolute VMAF approval gates. The absolute perceptual
 * publication contract is independent. The first two profiles use knees;
 * maximum savings uses the smallest candidate within the broad allowance.
 * Every later profile is at least as small as its predecessor. */
function measuredProfileWinners(rows: readonly MeasuredCandidate[], cap?: number, economics?: OptimStreamEconomics) {
  const structural = comparableStructuralVmaf(rows)
  const order = measuredCandidateOrder(structural)
  const highest = [...rows].sort(order)[0]
  if (!highest) return undefined
  if (cap === undefined || !Number.isFinite(cap) || cap <= 0)
    return { transparent: highest, balanced: highest, maximum_savings: highest }
  const quality = (row: MeasuredCandidate) => structural?.get(row)?.worstSceneP5 ?? row.vmafP5
  const mean = (row: MeasuredCandidate) => structural?.get(row)?.mean ?? row.vmafMean
  const reference = QUALITY_GATES.transparent
  const allowed = (profile: 'balanced' | 'maximum_savings') => {
    const gates = QUALITY_GATES[profile]
    return rows.filter(row =>
      quality(row) >= quality(highest) - (reference.vmafP5 - gates.vmafP5) &&
      mean(row) >= mean(highest) - (reference.vmafMean - gates.vmafMean) &&
      row.cambiMean <= highest.cambiMean + (gates.cambiMean - reference.cambiMean))
  }
  const worthwhile = (row: MeasuredCandidate) => economics?.bytesPerComputeSecond === undefined ||
    measuredEconomics(row, cap, economics).worthEncoding === true
  // Native metrics are not absolutely perceptually calibrated. Reuse
  // the configured differences between profiles solely as relative loss
  // limits from the measured quality leader. Preserve the full diagnostic
  // Pareto frontier separately; a tiny severely degraded file is not a
  // smaller-file recommendation. Both primary and comparable structural
  // metrics must respect the relative limits.
  if (rows.some(row => row.metricBasis && row.metricBasis.model !== LEGACY_VMAF_MODEL)) {
    const within = (profile: 'balanced' | 'maximum_savings') => allowed(profile).filter(row =>
      row.vmafP5 >= highest.vmafP5 - (reference.vmafP5 - QUALITY_GATES[profile].vmafP5) &&
      row.vmafMean >= highest.vmafMean - (reference.vmafMean - QUALITY_GATES[profile].vmafMean) && worthwhile(row))
    const broad = within('maximum_savings')
    const fidelity = [...within('balanced')].sort(order)[0]
    const feasible = measuredTradeoffFrontier(fidelity ? broad.filter(row => measuredBytesPerSecond(row) <= measuredBytesPerSecond(fidelity)) : broad, true, structural)
    const saver = [...feasible].sort((a,b) => measuredBytesPerSecond(a) - measuredBytesPerSecond(b) || order(a,b))[0]
    const balanced = feasible.length ? measuredKnee(feasible, quality, order) : undefined
    return { transparent: fidelity, balanced, maximum_savings: saver }
  }
  const narrow = allowed('balanced').filter(worthwhile)
  const broad = allowed('maximum_savings').filter(worthwhile)
  // With an explicit cost, every role may keep the original if its allowed
  // domain contains no economically justified encode. Never fabricate timing.
  const fidelity = narrow.length ? measuredKnee(narrow, quality, order) : undefined
  const balancedDomain = fidelity ? broad.filter(row => measuredBytesPerSecond(row) <= measuredBytesPerSecond(fidelity)) : broad
  const balanced = balancedDomain.length ? measuredKnee(balancedDomain, quality, order) : undefined
  const saver = [...broad].sort((a, b) => measuredBytesPerSecond(a) - measuredBytesPerSecond(b) || order(a, b))[0]
  return { transparent: fidelity, balanced, maximum_savings: saver }
}

/** Report three objective roles, merging coincident winners. Diagnostic only. */
export function inBudgetOptimStreamChoices(candidates: readonly MeasuredCandidate[], maximumOutputBytesPerSecond?: number,
  economics?: OptimStreamEconomics) {
  const eligible = inBudgetOptimStreamObservations(candidates, maximumOutputBytesPerSecond)
  const winners = measuredProfileWinners(eligible, maximumOutputBytesPerSecond, economics)
  type Objective = 'highest-quality' | 'smallest-file' | 'balanced'
  const choices: Array<{ objectives: Objective[]; candidate: ReturnType<typeof qualityChoiceCandidate>;
    qualification: 'diagnostic-only'; economics?: ReturnType<typeof measuredEconomics> }> = []
  const add = (objective: Objective, profile: OptimizationQualityProfile) => {
    const row = winners?.[profile]
    if (!row) return
    const existing = choices.find(choice => candidateEncodingKey(choice.candidate) === candidateEncodingKey(row))
    if (existing) existing.objectives.push(objective)
    else choices.push({ objectives: [objective], candidate: qualityChoiceCandidate(row), qualification: 'diagnostic-only',
      ...(economics && maximumOutputBytesPerSecond !== undefined ? { economics: measuredEconomics(row, maximumOutputBytesPerSecond, economics) } : {}) })
  }
  add('highest-quality', 'transparent')
  add('balanced', 'balanced')
  add('smallest-file', 'maximum_savings')
  return choices
}

export function selectMeasuredCandidate(
  profile: OptimizationQualityProfile,
  candidates: MeasuredCandidate[],
  maximumOutputBytesPerSecond?: number,
  economics?: OptimStreamEconomics,
): MeasuredCandidate {
  const observedModels = new Set(candidates.map(candidate => candidate.metricBasis?.model ?? LEGACY_VMAF_MODEL))
  if (observedModels.size > 1) throw new MeasuredQualityError('Measured candidates use different VMAF models and cannot share an acceptance contract.', 'incompatible')
  // Selection is a relative recommendation; output authorization is separate.
  const comparable = candidates.filter(isComparableOptimStreamObservation)
  if (!comparable.length) {
    const qualityRejected = candidates.some(candidate => !candidate.playbackBlockers?.length && candidate.qualityRejectedReason)
    throw new MeasuredQualityError(
      'No complete comparable measured candidate is available.',
      qualityRejected ? 'quality_threshold_unmet' : 'incompatible',
    )
  }
  const eligible = comparable.filter(candidate =>
    maximumOutputBytesPerSecond === undefined || measuredBytesPerSecond(candidate) <= maximumOutputBytesPerSecond)
  const selected = measuredProfileWinners(eligible, maximumOutputBytesPerSecond, economics)?.[profile]
  if (!selected) {
    throw new MeasuredQualityError(
      eligible.length && economics?.bytesPerComputeSecond !== undefined
        ? 'No measured candidate for this profile justifies its estimated encoding cost.'
        : `No complete comparable measured candidate fits the size ceiling of ${maximumOutputBytesPerSecond} output bytes per second.`,
      'no_positive_savings',
    )
  }
  return selected
}

function eligibleMeasuredFinalists(candidates: MeasuredCandidate[], maximumOutputBytesPerSecond?: number): MeasuredCandidate[] {
  if (new Set(candidates.map(candidate => candidate.metricBasis?.model ?? LEGACY_VMAF_MODEL)).size > 1) return []
  return candidates.filter(candidate => isComparableOptimStreamObservation(candidate) &&
    (maximumOutputBytesPerSecond === undefined || measuredBytesPerSecond(candidate) <= maximumOutputBytesPerSecond))
}

function rankedMeasuredFrontier(eligible: MeasuredCandidate[]): MeasuredCandidate[] {
  const structural = comparableStructuralVmaf(eligible)
  return measuredTradeoffFrontier(eligible, true, structural).sort(measuredCandidateOrder(structural))
}

export function getNonDominatedMeasuredCandidates(
  _profile: OptimizationQualityProfile,
  candidates: MeasuredCandidate[],
  maximumOutputBytesPerSecond?: number,
): MeasuredCandidate[] {
  return rankedMeasuredFrontier(eligibleMeasuredFinalists(candidates, maximumOutputBytesPerSecond))
}

/** A tuning-frontier rejection does not rule out eligible observations on independent windows. */
export function rankAlternativeMeasuredFinalists(candidates: MeasuredCandidate[], maximumOutputBytesPerSecond?: number,
  profile?: OptimizationQualityProfile, economics?: OptimStreamEconomics): MeasuredCandidate[] {
  const eligible = eligibleMeasuredFinalists(candidates, maximumOutputBytesPerSecond)
  const winner = profile && measuredProfileWinners(eligible, maximumOutputBytesPerSecond, economics)?.[profile]
  if (profile && !winner) return []
  const frontier = rankedMeasuredFrontier(eligible)
  const first = winner ? [winner, ...frontier.filter(row => candidateEncodingKey(row) !== candidateEncodingKey(winner))] : frontier
  const keys = new Set(first.map(candidateEncodingKey))
  return [...first, ...eligible.filter(candidate => !keys.has(candidateEncodingKey(candidate))).sort(measuredCandidateOrder(comparableStructuralVmaf(eligible)))]
}

function qualityChoiceCandidate(candidate: MeasuredCandidate) {
  const { encoder, gpuId, preset, quality, measuredBitDepth, measuredEncoderControl, measuredRateControlMode,
    outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, encodingDurationMs,
    sourceSelfVmaf, sourceCambiMean, searchSummary } = candidate
  return { encoder, gpuId, preset, quality, measuredBitDepth, measuredEncoderControl, measuredRateControlMode,
    outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, encodingDurationMs,
    sourceSelfVmaf, sourceCambiMean, searchSummary }
}

export interface OptimizationQualityChoice {
  profile: OptimizationQualityProfile
  label: string
  status: 'available' | 'quality_threshold_unmet' | 'no_positive_savings' | 'incompatible' | 'measurement_incomplete'
  reason?: string
  qualification?: 'relative-sample-recommendation'
  estimatedSavingsBytes?: number
  candidate?: ReturnType<typeof qualityChoiceCandidate>
  alternatives?: Array<ReturnType<typeof qualityChoiceCandidate>>
}

/** Three existing TTL choices are views over the same measured evidence, never extra encodes. */
export function summarizeMeasuredOptimizationQualityChoices(options: {
  candidates: MeasuredCandidate[]
  complete: boolean
  sourceSize?: number
  sourceDurationSeconds?: number
  nonVideoBytesPerSecond?: number
  searchedProfile?: OptimizationQualityProfile
  unavailableReason?: string
}): OptimizationQualityChoice[] {
  const { candidates, complete, sourceSize, sourceDurationSeconds, nonVideoBytesPerSecond, searchedProfile } = options
  return OPTIMIZATION_QUALITY_PROFILES.map(profile => {
    const result = { profile, label: OPTIMIZATION_QUALITY_PROFILE_LABELS[profile] }
    if (options.unavailableReason) {
      return { ...result, status: 'measurement_incomplete', reason: options.unavailableReason }
    }
    if (!complete || !candidates.length || searchedProfile && searchedProfile !== profile) {
      return { ...result, status: 'measurement_incomplete', reason: 'insufficient-profile-measurements' }
    }
    if (sourceSize === undefined || !Number.isFinite(sourceSize) || sourceSize <= 0 ||
        sourceDurationSeconds === undefined || !Number.isFinite(sourceDurationSeconds) || sourceDurationSeconds <= 0 ||
        nonVideoBytesPerSecond === undefined || !Number.isFinite(nonVideoBytesPerSecond) || nonVideoBytesPerSecond < 0) {
      return { ...result, status: 'measurement_incomplete', reason: 'unknown-source-size-ceiling' }
    }
    const maximumOutputBytesPerSecond = sourceSize / sourceDurationSeconds - nonVideoBytesPerSecond
    try {
      const candidate = selectMeasuredCandidate(profile, candidates, maximumOutputBytesPerSecond, {
        sourceDurationSeconds, sourceSizeBytes: sourceSize,
        bytesPerComputeSecond: configuredOptimStreamComputeValue(),
      })
      return {
        ...result, status: 'available', qualification: 'relative-sample-recommendation',
        estimatedSavingsBytes: projectMeasuredSavingsBytes(sourceSize, sourceDurationSeconds,
          candidate.outputBytes + nonVideoBytesPerSecond * candidate.sampledDurationSeconds, candidate.sampledDurationSeconds),
        candidate: qualityChoiceCandidate(candidate),
        alternatives: getNonDominatedMeasuredCandidates(profile, candidates, maximumOutputBytesPerSecond).map(qualityChoiceCandidate),
      }
    } catch (error) {
      if (!(error instanceof MeasuredQualityError)) throw error
      return { ...result, status: error.decisionStatus }
    }
  })
}

function evaluateMeasuredCandidates(profile: OptimizationQualityProfile, candidates: MeasuredCandidate[]): MeasuredCandidateEvaluation[] {
  const gates = QUALITY_GATES[profile]
  return candidates.filter(candidate => candidate.metricBasis === undefined || candidate.metricBasis.qualityContract !== 'uncalibrated').map(candidate => {
    const failedGates = [
      ...(!Number.isFinite(candidate.outputBytes) || candidate.outputBytes <= 0 || !Number.isFinite(candidate.sampledDurationSeconds) || candidate.sampledDurationSeconds <= 0 || !Number.isFinite(candidate.vmafMean) || !Number.isFinite(candidate.vmafP5) || !Number.isFinite(candidate.cambiMean) ? ['Incomplete numeric measurement'] : []),
      ...(candidate.qualityRejectedReason ? [candidate.qualityRejectedReason] : []),
      ...(candidate.vmafMean >= gates.vmafMean ? [] : [`VMAF mean < ${gates.vmafMean}`]),
      ...(candidate.vmafP5 >= gates.vmafP5 ? [] : [`VMAF p5 < ${gates.vmafP5}`]),
      ...(candidate.cambiMean <= gates.cambiMean ? [] : [`CAMBI > ${gates.cambiMean}`]),
    ]
    const qualityPassed = failedGates.length === 0
    if (candidate.incompleteMeasurement) failedGates.push('Measurement did not cover all sample segments')
    failedGates.push(...candidate.playbackBlockers ?? [])
    return { candidate, passed: failedGates.length === 0, qualityPassed, failedGates }
  })
}

/** Cross-title measurements may guide new probes without defining an approval floor. */
function supportsHoldoutSearchPrior(candidate: MeasuredCandidate): boolean {
  if (candidate.measuredEncoderControl !== undefined) return false
  if (candidate.metricBasis?.qualityContract !== 'uncalibrated') return isMeasuredCandidateValidForCalibration(candidate, 'maximum_savings')
  return isOptimizationMetricBasis(candidate.metricBasis) && candidate.measuredRateControlMode === undefined &&
    candidate.incompleteMeasurement === false && isComparableOptimStreamObservation(candidate)
}

/** Returns whether a measured candidate has complete, quality-passing, playback-compatible evidence. */
export function isMeasuredCandidateValidForCalibration(candidate: MeasuredCandidate, profile: OptimizationQualityProfile = 'balanced'): boolean {
  if (candidate.metricBasis?.qualityContract === 'uncalibrated') return false
  return candidate.measuredRateControlMode === undefined && evaluateMeasuredCandidates(profile, [candidate])[0].passed
}
