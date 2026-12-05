import { setImmediate } from 'node:timers/promises'
import { optimStreamObjectiveSteps, type OptimStreamTimeBudget } from './OptimStreamObjective'
import { isOptimizationMetricBasis, LEGACY_VMAF_MODEL, type OptimizationMetricBasis } from './OptimizationMetricBasis'
import type { OptimizationEncoderPolicy } from '../../shared/optimizationEncoderPolicies'
import { candidateControlApplies, enumerateMeasuredEncoderControlCombinations, measuredEncoderControlNeedsProbe, optimStreamQualityStep, optimStreamUsesNvenc, measuredOptimizationEncoderSpec, NVENC_HEVC_CONSTQP, type MeasuredRateControlMode, type MeasuredEncoderControl } from './transcoding/OptimizationEncoderPolicy'

import { APP_CONFIG } from '@main/config'
import { getOptimizationVideoCodec, isSameVideoCodec, type OptimizationVideoCodec } from './transcoding/OptimizationCodecPolicy'
import type { MeasurementSourcePreparation } from './MeasuredOptimizationService'
import type { MediaItem } from '@main/types/database'
import { normalizeVideoCodec } from './MediaNormalizer'
import { ENCODER_PROBES } from './TranscodingCapabilities'

export { isOptimizationMetricBasis } from './OptimizationMetricBasis'

export type OptimizationQualityProfile = 'transparent' | 'balanced' | 'maximum_savings'

export const MEASUREMENT_VERSION = 22
export const OPTIMIZATION_SEARCH_VERSION = 30
export const OPTIMSTREAM_DEFAULT_SEARCH_BUDGET_MS = 15 * 60 * 1000
/** Hard bound on expensive full-sample evaluations in each encoder/preset domain. */
export const MAX_MEASURED_CANDIDATES_PER_PRESET = 5
export const VMAF_LOW_PERCENTILE = 0.05
export const SHOW_PREFLIGHT_SETTING_PREFIX = 'transcoding.preflight.'
export const MEASUREMENT_SETTING_PREFIX = 'transcoding.measurement.'
export const OPTIMIZATION_CALIBRATION_VERSION = 4
export const OPTIMIZATION_QUALITY_PROFILES = ['transparent', 'balanced', 'maximum_savings'] as const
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

export function scopedCalibrationEntries(entries: OptimizationCalibrationEntry[], scopeKey: string | undefined, rateLimits: EncoderRateLimits = {}): OptimizationCalibrationEntry[] {
  return scopeKey === undefined ? [] : entries.filter(entry => {
    const rateLimit = rateLimits[entry.encoder]
    return entry.scopeKey === scopeKey && (rateLimit === undefined ? entry.rateLimitMin === undefined && entry.rateLimitMax === undefined :
      entry.rateLimitMin !== undefined && entry.rateLimitMax !== undefined && rateLimit >= entry.rateLimitMin && rateLimit <= entry.rateLimitMax)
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
    const aggregated: Array<{ candidate: MeasuredCandidate; rateLimitMin?: number; rateLimitMax?: number }> = []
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
      aggregated.push({ rateLimitMin, rateLimitMax, candidate: {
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
        ? measuredTradeoffFrontier(candidates, true)
        : getNonDominatedMeasuredCandidates('maximum_savings', candidates)
      for (const candidate of frontier) {
        const { encoder, gpuId, preset, quality, outputBytes, vmafMean, vmafP5, cambiMean, encodingDurationMs } = candidate
        result.push({ scopeKey, rateLimitMin, rateLimitMax, sourceCodec: observations[0].sourceCodec, targetCodec: observations[0].targetCodec,
          metricBasis: candidate.metricBasis, encoder, gpuId, preset, quality, outputBytesPerSecond: outputBytes, vmafMean, vmafP5, cambiMean,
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

export interface MeasuredCandidateSample {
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

export interface MeasuredCandidate {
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
  /** Exact observed metric/size response, not encoded-packet identity or proof for unseen windows. */
  sampleResponseFingerprint?: string
  /** Bounded search selects the best tested candidate, not a proven global optimum. */
  searchSummary?: { measuredCount: number; maximumCandidates: number; budgetReached: boolean }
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

/** Structured identity prevents delimiter collisions between devices, presets and qualities. */
export function candidateDeviceKey(candidate: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId'>): string {
  return JSON.stringify([candidate.encoder, candidate.gpuId ?? null])
}

export function candidateFamilyKey(candidate: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId' | 'preset' | 'measuredRateControlMode' | 'measuredBitDepth' | 'measuredEncoderControl'>): string {
  return JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset, ...(candidate.measuredRateControlMode ? [candidate.measuredRateControlMode] : []), ...(candidate.measuredBitDepth === undefined ? [] : [candidate.measuredBitDepth]), ...(candidate.measuredEncoderControl ? [candidate.measuredEncoderControl] : [])])
}

export function candidateEncodingKey(candidate: CandidateEncodingParameters): string {
  return JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset, candidate.quality, ...(candidate.measuredRateControlMode ? [candidate.measuredRateControlMode] : []), ...(candidate.measuredBitDepth === undefined ? [] : [candidate.measuredBitDepth]), ...(candidate.measuredEncoderControl ? [candidate.measuredEncoderControl] : [])])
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

function hasRepeatedMeasuredResponse(observations: readonly MeasuredCandidate[]): boolean {
  const latest = observations.at(-1)
  return Boolean(latest?.sampleResponseFingerprint && observations.slice(0, -1).some(previous =>
    previous.quality !== latest.quality && previous.sampleResponseFingerprint === latest.sampleResponseFingerprint))
}

/** Returns the next measurement batch for adaptive search across the configured encoder and preset domain. */
export function nextCandidateSearch(
  domainCatalogue: CandidateEncodingParameters[],
  measuredCandidates: MeasuredCandidate[],
  profile: OptimizationQualityProfile,
  maxCandidatesPerPreset = MAX_MEASURED_CANDIDATES_PER_PRESET,
  calibrationPrior?: { entries: readonly OptimizationCalibrationEntry[]; targetCodec: OptimizationVideoCodec; maximumOutputBytesPerSecond: number },
): CandidateEncodingParameters[] {
  const presets = [...new Map(domainCatalogue.map(candidate => [candidateFamilyKey(candidate), candidate])).values()]
  const evaluation = (candidate: MeasuredCandidate) => evaluateMeasuredCandidates(profile, [candidate])[0]
  const qualityPasses = (candidate: MeasuredCandidate) => !candidate.incompleteMeasurement && evaluation(candidate).qualityPassed
  const measuredFamilyKeys = new Set(measuredCandidates.map(candidateFamilyKey))
  // Seed each verified hardware family before refining one. Preserve order within each tier.
  const encoderKeys = [...new Set(presets.map(candidateDeviceKey))]
  const orderedPresets = encoderKeys.flatMap(key => presets.filter(candidate => candidateDeviceKey(candidate) === key))
  const needsHardwareSeed = (candidate: CandidateEncodingParameters) =>
    candidate.gpuId !== undefined && !measuredFamilyKeys.has(candidateFamilyKey(candidate))
  const hasStalledResponse = (family: CandidateEncodingParameters) => hasRepeatedMeasuredResponse(measuredCandidates.filter(candidate => candidateFamilyKey(candidate) === candidateFamilyKey(family)))
  const seededPresets = orderedPresets.filter(candidate => !needsHardwareSeed(candidate))
  // Repeated observed responses are evidence to spend the next probe elsewhere,
  // not proof that another quality or any unobserved window will behave the same.
  const stalled = new Set(seededPresets.filter(hasStalledResponse).map(candidateFamilyKey))
  for (const presetCandidate of [
    ...orderedPresets.filter(needsHardwareSeed),
    ...seededPresets.filter(candidate => !stalled.has(candidateFamilyKey(candidate))),
    ...seededPresets.filter(candidate => stalled.has(candidateFamilyKey(candidate))),
  ]) {
    const familyKey = candidateFamilyKey(presetCandidate)
    const domain = domainCatalogue.filter(candidate => candidateFamilyKey(candidate) === familyKey)
    const measured = measuredCandidates.filter(candidate => candidateFamilyKey(candidate) === familyKey)
    const qualities = [...new Set(domain.map(candidate => candidate.quality))].sort((a, b) => a - b)
    const tested = new Set(measured.map(candidate => candidate.quality))
    const untested = (values: number[]) => values.filter(quality => !tested.has(quality)).map(quality => ({ ...presetCandidate, quality }))
    if (measured.length >= maxCandidatesPerPreset) continue
    if (presetCandidate.measuredRateControlMode) {
      // Only documented native QPs, with the near-fit observed center first.
      // Seek a stronger setting after a miss, or a cheaper setting after a pass.
      // Untested neighbors remain unknown even when both endpoints fail.
      const strong = qualities[0], weak = qualities[qualities.length - 1]
      const seed = qualities[Math.floor((qualities.length - 1) / 2)]
      const passing = measured.filter(qualityPasses)
      if (measured.length === 0) return untested([seed])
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
      const middle = qualities[Math.floor((qualities.length - 1) / 2)]
      return untested([prior?.quality ?? middle])
    }
    const ordered = [...measured].sort((a, b) => a.quality - b.quality)
    const gateObservations = ordered.filter(candidate => !candidate.incompleteMeasurement || candidate.qualityRejectedReason)
    const passFlags = gateObservations.map(qualityPasses)
    if (!passFlags.some(Boolean) && !tested.has(qualities[0])) return untested([qualities[0]])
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
      if (strongerRegion !== undefined) return untested([strongerRegion])
    }
    if (contradictory) {
      const midpoint = widestGap()
      if (midpoint !== undefined) return untested([midpoint])
    }
    const next = new Set<number>()
    if (measured.length === 1) {
      const direction = qualityPasses(measured[0]) ? qualities[qualities.length - 1] : qualities[0]
      if (!tested.has(direction)) next.add(direction)
      else {
        const middle = qualities[Math.floor((qualities.length - 1) / 2)]
        if (!tested.has(middle)) next.add(middle)
      }
    }
    for (let index = 1; index < ordered.length; index += 1) {
      if (passFlags[index] !== passFlags[index - 1]) {
        const midpoint = Math.floor((gateObservations[index].quality + gateObservations[index - 1].quality) / 2)
        if (!tested.has(midpoint)) next.add(midpoint)
      }
    }
    if (next.size) return untested([...next].sort((a, b) => a - b)).slice(0, maxCandidatesPerPreset - measured.length)
    const endpoint = untested([qualities[0], qualities[qualities.length - 1]])[0]
    if (endpoint) return [endpoint]
    const midpoint = widestGap()
    if (midpoint !== undefined) return untested([midpoint])
  }
  return []
}

export function buildCandidateLadder(targetCodec: OptimizationVideoCodec, encoderPolicy: OptimizationEncoderPolicy, hardwareEncoder?: string, hardwareCandidates?: Array<{ encoder: string; gpuId: string }>, automaticPrior?: { entries: readonly OptimizationCalibrationEntry[]; profile: OptimizationQualityProfile; maximumOutputBytesPerSecond: number }): CandidateEncodingParameters[] {
  const softwareEncoder = getOptimizationVideoCodec(targetCodec).softwareEncoder
  const hardware = hardwareEncoder ?? ''
  const encoders = encoderPolicy === 'hardware' ? [{ encoder: hardware, gpuId: undefined }]
    : encoderPolicy === 'software' ? [{ encoder: softwareEncoder, gpuId: undefined }]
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

/** Admission proves a representative depth/control command, not its quality or safety to publish. */
export async function verifyOptimStreamControlLanes(
  catalogue: CandidateEncodingParameters[],
  nativeBitDepth: 8 | 10,
  allowSdrDepthChange: boolean,
  verify: (point: CandidateEncodingParameters, signal: AbortSignal) => Promise<void>,
  report: (outcome: { point: CandidateEncodingParameters; status: 'verified-encode' | 'unverified'; reason?: string }) => void,
  signal?: AbortSignal,
): Promise<CandidateEncodingParameters[]> {
  const result = [...catalogue]
  const deadline = performance.now() + 45_000
  const devices = groupMeasurementsBy(catalogue.filter(point => !point.measuredRateControlMode), candidateDeviceKey)
  for (const rows of devices.values()) {
    // Preserve the existing experimentally evaluated control lane. The base catalogue retains every configured preset.
    const preset = rows.find(point => point.gpuId && point.preset === 'p7')?.preset ?? rows[0].preset
    const baseline = rows.filter(point => point.preset === preset)
    const midpoint = baseline[Math.floor((baseline.length - 1) / 2)]
    const alternateDepth = nativeBitDepth === 8 ? 10 : 8
    const crossDepth = allowSdrDepthChange && ['nvenc_h265', 'nvenc_av1', 'x265', 'svt_av1'].includes(midpoint.encoder)
    const controls = candidateControlApplies(midpoint.encoder)
    const depths: (8 | 10)[] = crossDepth ? [alternateDepth, nativeBitDepth] : [nativeBitDepth]
    for (const measuredBitDepth of depths) {
      const verified: MeasuredEncoderControl[] = []
      let verifiedBase = measuredBitDepth === nativeBitDepth
      const singleControls = controls.filter(control => !measuredEncoderControlNeedsProbe(control))
      const variants = [...(verifiedBase ? [] : [undefined]), ...singleControls]
      for (const measuredEncoderControl of variants) {
        signal?.throwIfAborted()
        const point = { ...midpoint, measuredBitDepth, measuredEncoderControl }
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          report({ point, status: 'unverified', reason: 'control-preflight-budget' })
          continue
        }
        const localSignal = AbortSignal.timeout(Math.ceil(Math.min(remaining, 12_000)))
        try {
          await verify(point, signal ? AbortSignal.any([signal, localSignal]) : localSignal)
        } catch (error) {
          signal?.throwIfAborted()
          report({ point, status: 'unverified', reason: localSignal.aborted ? 'control-preflight-timeout'
            : error instanceof Error ? error.message : String(error) })
          continue
        }
        result.push(...baseline.map(row => ({ ...row, measuredBitDepth, measuredEncoderControl })))
        if (measuredEncoderControl) verified.push(measuredEncoderControl)
        else verifiedBase = true
        report({ point, status: 'verified-encode' })
      }
      const eligible = [...verified, ...(verifiedBase ? controls.filter(measuredEncoderControlNeedsProbe) : [])]
      for (const measuredEncoderControl of enumerateMeasuredEncoderControlCombinations(midpoint.encoder, eligible, Math.max(2, verified.length))) {
        if (measuredEncoderControlNeedsProbe(measuredEncoderControl)) {
          result.push(...baseline.map(row => ({ ...row, measuredBitDepth, measuredEncoderControl })))
        }
      }
    }
  }
  return result
}

export function createOptimStreamControlVerification(
  verify: (point: CandidateEncodingParameters, signal: AbortSignal) => Promise<void>,
  observed: readonly MeasuredCandidate[],
  report: (result: { point: CandidateEncodingParameters; status: 'verified-encode' | 'unverified'; reason?: string }) => void,
) {
  const checked = new Set(observed.filter(isComparableOptimStreamObservation).map(candidateFamilyKey))
  return async (point: CandidateEncodingParameters, signal: AbortSignal | undefined): Promise<boolean> => {
    if (!point.measuredEncoderControl || !measuredEncoderControlNeedsProbe(point.measuredEncoderControl)) return true
    const family = candidateFamilyKey(point)
    if (checked.has(family)) return true
    const timeout = AbortSignal.timeout(12_000)
    try {
      await verify(point, signal ? AbortSignal.any([signal, timeout]) : timeout)
    } catch (error) {
      signal?.throwIfAborted()
      report({ point, status: 'unverified', reason: timeout.aborted ? 'control-verification-timeout'
        : error instanceof Error ? error.message : String(error) })
      return false
    }
    checked.add(family)
    report({ point, status: 'verified-encode' })
    return true
  }
}

type OptimStreamProbeArgs = Parameters<typeof optimStreamProbeSteps>

/** Offline deterministic replay; production callers must use the cancellable planner. */
export function nextOptimStreamProbe(...args: OptimStreamProbeArgs): CandidateEncodingParameters | undefined {
  const steps = optimStreamProbeSteps(...args)
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value
}

export async function nextOptimStreamProbeAsync(signal: AbortSignal | undefined, ...args: OptimStreamProbeArgs): Promise<CandidateEncodingParameters | undefined> {
  signal?.throwIfAborted()
  const steps = optimStreamProbeSteps(...args)
  const deadline = args[4]?.timeBudget === undefined ? Infinity : performance.now() + args[4].timeBudget.remainingMs
  // Yield to timers and IPC without changing the mathematical probe ordering.
  const sliceMs = 8
  let yieldAt = performance.now() + sliceMs
  for (let step = steps.next(); ; step = steps.next()) {
    const now = performance.now()
    if (now >= deadline) return undefined
    if (step.done) return step.value
    if (now < yieldAt) continue
    await setImmediate(undefined, { signal })
    signal?.throwIfAborted()
    yieldAt = performance.now() + sliceMs
  }
}

type OptimStreamProbeReason = 'validated-calibration' | 'objective-coverage' | 'objective-improvement' | 'objective-no-time-fit' | 'codec-seed' | 'hardware-depth' | 'paired-control' | 'family-seed' | 'observed-frontier' | 'frontier-neighbor' | 'measured-response' | 'coverage-gap' | 'no-eligible-coordinate'

/** Adaptive proposal order cannot remove an unresolved legal point from the catalogue. */
function* optimStreamProbeSteps(
  catalogue: CandidateEncodingParameters[],
  measurements: MeasuredCandidate[],
  attempted: ReadonlySet<string>,
  profile: OptimizationQualityProfile,
  budget: { maxPerFamily?: number; calibrationSeeds?: readonly CandidateEncodingParameters[]; maximumOutputBytesPerSecond?: number
    probeWallMs?: ReadonlyMap<string, number>
    objectiveDriven?: boolean
    timeBudget?: OptimStreamTimeBudget
    onDecision?: (decision: { reason: OptimStreamProbeReason; point?: CandidateEncodingParameters
      pending: number; observations: number; legacyGatesApply: boolean; familyWork?: number
      workUnit?: 'encode-ms' | 'probe-wall-ms' | 'probe-count'; priority?: number
      completionProbability?: number; expectedProbeMs?: number }) => void } = {},
): Generator<void, CandidateEncodingParameters | undefined> {
  const attemptedCounts = new Map<string, number>()
  const attemptedCoordinates = new Set<string>()
  const explored: CandidateEncodingParameters[] = []
  const pending: CandidateEncodingParameters[] = []
  for (const point of catalogue) {
    yield
    const key = candidateEncodingKey(point)
    if (attempted.has(key)) {
      attemptedCoordinates.add(key)
      explored.push(point)
      const family = candidateFamilyKey(point)
      attemptedCounts.set(family, (attemptedCounts.get(family) ?? 0) + 1)
    } else pending.push(point)
  }
  if (budget.maxPerFamily !== undefined) {
    let next = 0
    for (const point of pending) {
      yield
      if ((attemptedCounts.get(candidateFamilyKey(point)) ?? 0) < budget.maxPerFamily) pending[next++] = point
    }
    pending.length = next
  }
  const applicable = measurements.filter(point => attemptedCoordinates.has(candidateEncodingKey(point)))
  const models = new Set(applicable.map(point => point.metricBasis?.model ?? LEGACY_VMAF_MODEL))
  const legacyGatesApply = models.size === 0 || (models.size === 1 && models.has(LEGACY_VMAF_MODEL))
  // Ambiguous duplicates and mixed-model batches provide coverage only.
  const counts = new Map<string, number>()
  for (const point of applicable) {
    const key = candidateEncodingKey(point)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const observations = models.size > 1 ? [] : applicable.filter(point => counts.get(candidateEncodingKey(point)) === 1)
  const choose = (reason: OptimStreamProbeReason, point?: CandidateEncodingParameters, familyWork?: number,
    workUnit?: 'encode-ms' | 'probe-wall-ms' | 'probe-count', priority?: number,
    completion?: { completionProbability?: number; expectedProbeMs?: number }) => {
    budget.onDecision?.({ reason, point, pending: pending.length, observations: observations.length, legacyGatesApply, familyWork, workUnit, priority,
      completionProbability: completion?.completionProbability, expectedProbeMs: completion?.expectedProbeMs })
    return point
  }
  if (!pending.length) return choose('no-eligible-coordinate')
  if (budget.objectiveDriven) {
    if (budget.timeBudget && !(budget.timeBudget.remainingMs > 0)) return choose('objective-no-time-fit')
    const evidence = observations.filter(isComparableOptimStreamObservation)
      .map(point => ({ point, probeMs: budget.probeWallMs?.get(candidateEncodingKey(point)) }))
    if (budget.calibrationSeeds?.length && !evidence.some(({ point, probeMs }) =>
      Number.isFinite(probeMs) && probeMs! > 0 && Number.isFinite(point.encodingDurationMs) && point.encodingDurationMs! > 0)) {
      // Holdout-validated scope can warm-start coverage. It never passes for a
      // measurement on this source or overrides scored evidence.
      const hardwareFirst = !explored.length && pending.some(point => point.gpuId !== undefined)
      const priorKeys = new Set(budget.calibrationSeeds.map(candidateEncodingKey))
      const prior = pending.find(point => (!hardwareFirst || point.gpuId !== undefined) && priorKeys.has(candidateEncodingKey(point)))
      if (prior) return choose('validated-calibration', prior)
    }
    const model = yield* optimStreamObjectiveSteps(catalogue, pending,
      explored, evidence, budget.maximumOutputBytesPerSecond, budget.timeBudget)
    if (!model && budget.timeBudget) return choose('objective-no-time-fit')
    return choose(model?.gainPerSecond === undefined ? 'objective-coverage' : 'objective-improvement',
      model?.point, undefined, undefined, model?.gainPerSecond, model)
  }
  const families = [...groupMeasurementsBy(catalogue, candidateFamilyKey).values()]
  const pendingByFamily = groupMeasurementsBy(pending, candidateFamilyKey)
  const state = families.flatMap(points => {
    const family = candidateFamilyKey(points[0])
    const untested = pendingByFamily.get(family)
    if (!untested) return []
    const visited = points.filter(point => attempted.has(candidateEncodingKey(point)))
    const results = observations.filter(point => candidateFamilyKey(point) === family)
    return [{ points, untested, visited, results }]
  })
  const seed = (points: CandidateEncodingParameters[]) => {
    const prior = budget.calibrationSeeds?.find(candidate => points.some(point => candidateEncodingKey(point) === candidateEncodingKey(candidate)))
    return prior ?? points[Math.floor((points.length - 1) / 2)]
  }
  const codec = (point: CandidateEncodingParameters) => ENCODER_PROBES[point.encoder]?.codec
  const seededCodecs = new Set(catalogue.filter(point => attempted.has(candidateEncodingKey(point))).map(codec))
  const unseededCodecs = state.filter(row => !seededCodecs.has(codec(row.points[0])))
  const codecSeed = unseededCodecs.find(row => row.points[0].gpuId !== undefined && !row.points[0].measuredRateControlMode && !row.points[0].measuredEncoderControl)
    ?? unseededCodecs.find(row => row.points[0].gpuId !== undefined) ?? unseededCodecs[0]
  if (codecSeed) return choose('codec-seed', seed(codecSeed.points))
  const hardwareDepthKey = (point: CandidateEncodingParameters) => JSON.stringify([candidateDeviceKey(point), point.measuredBitDepth])
  const testedHardwareDepths = new Set(catalogue.filter(point => point.gpuId &&
    point.measuredBitDepth !== undefined && attemptedCoordinates.has(candidateEncodingKey(point))).map(hardwareDepthKey))
  const nextHardwareDepth = state.find(({ points: [point] }) => point.gpuId && point.measuredBitDepth !== undefined &&
    !point.measuredEncoderControl && !point.measuredRateControlMode && !testedHardwareDepths.has(hardwareDepthKey(point)))
  if (nextHardwareDepth) return choose('hardware-depth', seed(nextHardwareDepth.points))
  const fresh = state.find(row => !row.visited.length)
  const uncalibrated = models.size === 1 && !legacyGatesApply
  if (uncalibrated) {
    const observed = observations.filter(isComparableOptimStreamObservation)
    const rate = measuredBytesPerSecond
    const documentedLimit = budget.maximumOutputBytesPerSecond
    const rateLimit = documentedLimit !== undefined && Number.isFinite(documentedLimit) && documentedLimit > 0
      ? documentedLimit : Math.max(...observed.map(rate))

    // The observed skyline guides sampling only; uncalibrated quality cannot approve a result.
    const skyline = measuredTradeoffFrontier(observed)
    // Interleave a score-guided step with coverage; neither can remove a legal coordinate.
    const preferMeasured = !fresh || (attemptedCoordinates.size - seededCodecs.size) % 2 === 0
    if (!preferMeasured) {
      // A paired observation isolates one control at a real, promising quality coordinate.
      // Limit early pairing to one control per device/depth so it cannot starve other encoders.
      const paired = new Set(catalogue.filter(point => point.measuredEncoderControl &&
        attemptedCoordinates.has(candidateEncodingKey(point))).map(hardwareDepthKey))
      const anchor = skyline.filter(row => row.gpuId && !row.measuredEncoderControl && !row.measuredRateControlMode &&
        rate(row) <= rateLimit && !paired.has(hardwareDepthKey(row))).sort(compareMeasuredCandidateQualityThenSize)
      const next = anchor.map(row => pending.filter(point => point.measuredEncoderControl &&
        hardwareDepthKey(point) === hardwareDepthKey(row) && point.preset === row.preset && point.quality === row.quality)
        .sort((a, b) => Number(b.measuredEncoderControl === 'spatial-aq-on') - Number(a.measuredEncoderControl === 'spatial-aq-on'))[0]).find(Boolean)
      if (next) return choose('paired-control', next)
    }
    if (preferMeasured) {
      const options = skyline.flatMap(anchor => {
        const family = state.find(row => candidateFamilyKey(row.points[0]) === candidateFamilyKey(anchor))
        if (!family) return []
        const observedRate = rate(anchor)
        const qualityAtMaximum = anchor.vmafP5 === 100 && anchor.vmafMean === 100
        const direction = observedRate <= rateLimit && !qualityAtMaximum ? -1 : 1
        const inDirection = (point: CandidateEncodingParameters) => (point.quality - anchor.quality) * direction > 0
        const inOrder = (a: CandidateEncodingParameters, b: CandidateEncodingParameters) => direction * (a.quality - b.quality)
        const nextVisited = family.visited.filter(inDirection).sort(inOrder)[0]
        const untested = family.untested.filter(point => inDirection(point) && (!nextVisited || inOrder(point, nextVisited) < 0)).sort(inOrder)
        if (!untested.length) return []
        const point = untested[Math.floor((untested.length - 1) / 2)]
        const wallMs = budget.probeWallMs?.get(candidateEncodingKey(anchor))
        const cost = wallMs ?? anchor.encodingDurationMs
        if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return []
        // Prioritize opportunity per measured search second within each size-feasibility class.
        // This orders experiments; it does not predict or prune unmeasured settings.
        const score = direction < 0 ? (1 - observedRate / rateLimit) * (100 - anchor.vmafP5) : anchor.vmafP5
        return [{ point, priority: score / (cost / 1000), cost, unit: wallMs === undefined ? 'encode-ms' as const : 'probe-wall-ms' as const, anchor }]
      }).sort((a, b) => Number(rate(b.anchor) <= rateLimit) - Number(rate(a.anchor) <= rateLimit) ||
        b.priority - a.priority || compareMeasuredCandidateQualityThenSize(a.anchor, b.anchor))
      if (options.length) {
        const { point, cost, unit, priority } = options[0]
        return choose('observed-frontier', point, cost, unit, priority)
      }
    }
  }
  if (fresh) return choose('family-seed', seed(fresh.points))

  // Poll a numeric neighborhood of the observed feasible frontier, and keep
  // surveying under-sampled families. This ranks probes; it is not a bound.
  const frontier = legacyGatesApply ? getNonDominatedMeasuredCandidates(profile, observations) : []
  // Allocate additional exploration by measured work, not by equal probe
  // counts: a slow encoder already consumed more of the shared budget.
  const costs = observations.map(point => point.encodingDurationMs)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b)
  const typicalCost = costs[Math.floor(costs.length / 2)]
  const spent = (row: typeof state[number]) => typicalCost === undefined ? row.visited.length :
    row.results.reduce((time, point) => time + (point.encodingDurationMs !== undefined && Number.isFinite(point.encodingDurationMs) && point.encodingDurationMs > 0 ? point.encodingDurationMs : typicalCost), 0) +
    Math.max(0, row.visited.length - row.results.length) * typicalCost
  const leastVisited = [...state].sort((a, b) => spent(a) - spent(b) || a.visited.length - b.visited.length)[0]
  const champion = frontier[0]
  const owner = champion && state.find(row => candidateFamilyKey(row.points[0]) === candidateFamilyKey(champion))
  const neighbors = owner && owner.untested.filter(point =>
    Math.abs(point.quality - champion.quality) === optimStreamQualityStep(point.encoder, point.measuredRateControlMode))
    .sort((a, b) => b.quality - a.quality)
  // Probe the less expensive-quality direction first after an actual pass.
  // Both directions remain eligible; no monotonicity assumption prunes either.
  const workUnit = typicalCost === undefined ? 'probe-count' : 'encode-ms'
  if (owner && neighbors?.length && spent(owner) <= spent(leastVisited)) {
    return choose('frontier-neighbor', neighbors[0], spent(owner), workUnit)
  }

  const { untested, visited, results } = leastVisited
  const coarse = untested.filter(point => Number.isInteger(point.quality))
  const coverage = coarse.length ? coarse : untested
  const nearest = (point: CandidateEncodingParameters) => Math.min(...visited.map(seen => Math.abs(point.quality - seen.quality)))
  if (legacyGatesApply && !hasRepeatedMeasuredResponse(results)) {
    const [proposal] = nextCandidateSearch(leastVisited.points.filter(point => Number.isInteger(point.quality)),
      results.filter(point => Number.isInteger(point.quality)), profile, Infinity)
    if (proposal && untested.some(point => candidateEncodingKey(point) === candidateEncodingKey(proposal))) {
      return choose('measured-response', proposal, spent(leastVisited), workUnit)
    }
  }
  return choose('coverage-gap', [...coverage].sort((a, b) => nearest(b) - nearest(a))[0], spent(leastVisited), workUnit)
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
  const software = devices.find(device => device.gpuId === undefined)
  const hardware = devices.filter((device): device is { encoder: string; gpuId: string } => device.gpuId !== undefined)
  if (encoderPolicy === 'automatic') {
    if (hardware.length) return buildCandidateLadder(targetCodec, 'automatic', undefined, hardware, prior)
    return software ? buildCandidateLadder(targetCodec, 'automatic', software.encoder, undefined, prior) : []
  }
  const selectedHardware = hardware.find(device => device.gpuId === selectedGpuId)
  if (encoderPolicy === 'software' && !software) return []
  if (encoderPolicy === 'hardware' && !selectedHardware) return []
  return buildCandidateLadder(targetCodec, encoderPolicy, selectedHardware?.encoder)
    .map(candidate => ({ ...candidate, gpuId: candidate.encoder === software?.encoder ? undefined : selectedHardware?.gpuId }))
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

function measuredBytesPerSecond(row: MeasuredCandidate): number {
  return row.outputBytes / row.sampledDurationSeconds
}

function measuredEncodeMillisecondsPerSecond(row: MeasuredCandidate): number | undefined {
  const ms = row.encodingDurationMs
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms / row.sampledDurationSeconds : undefined
}

function measuredTradeoffFrontier(rows: readonly MeasuredCandidate[], includeBanding = false): MeasuredCandidate[] {
  const metrics = rows.map(row => ({
    row, size: measuredBytesPerSecond(row), time: measuredEncodeMillisecondsPerSecond(row),
  }))
  return metrics.filter(candidate => !metrics.some(other => other !== candidate &&
    other.size <= candidate.size &&
    other.row.vmafMean >= candidate.row.vmafMean && other.row.vmafP5 >= candidate.row.vmafP5 &&
    (!includeBanding || other.row.cambiMean <= candidate.row.cambiMean) &&
    (candidate.time === undefined || other.time !== undefined && other.time <= candidate.time) &&
    (other.size < candidate.size || other.row.vmafMean > candidate.row.vmafMean || other.row.vmafP5 > candidate.row.vmafP5 ||
      includeBanding && other.row.cambiMean < candidate.row.cambiMean ||
      other.time !== undefined && candidate.time !== undefined && other.time < candidate.time)
  )).map(({ row }) => row)
}

function isComparableOptimStreamObservation(row: MeasuredCandidate): boolean {
  return row.incompleteMeasurement !== true && !row.qualityRejectedReason && !row.playbackBlockers?.length &&
    Number.isFinite(row.vmafP5) && row.vmafP5 >= 0 && row.vmafP5 <= 100 &&
    Number.isFinite(row.vmafMean) && row.vmafMean >= 0 && row.vmafMean <= 100 &&
    Number.isFinite(row.outputBytes) && row.outputBytes > 0 &&
    Number.isFinite(row.sampledDurationSeconds) && row.sampledDurationSeconds > 0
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
  return inBudgetOptimStreamObservations(candidates, maximumOutputBytesPerSecond)
    .sort(compareMeasuredCandidateQualityThenSize)[0]
}

/** Discard a point only if another is at least as good on all measured axes and better on one. */
export function inBudgetOptimStreamTradeoffs(
  candidates: readonly MeasuredCandidate[], maximumOutputBytesPerSecond: number | undefined,
): MeasuredCandidate[] {
  const timed = inBudgetOptimStreamObservations(candidates, maximumOutputBytesPerSecond)
    .filter(row => measuredEncodeMillisecondsPerSecond(row) !== undefined)
  return measuredTradeoffFrontier(timed).sort(compareMeasuredCandidateQualityThenSize)
}

export function selectMeasuredCandidate(
  profile: OptimizationQualityProfile,
  candidates: MeasuredCandidate[],
  maximumOutputBytesPerSecond?: number,
): MeasuredCandidate {
  const observedModels = new Set(candidates.map(candidate => candidate.metricBasis?.model ?? LEGACY_VMAF_MODEL))
  if (observedModels.size > 1) throw new MeasuredQualityError('Measured candidates use different VMAF models and cannot share an acceptance contract.', 'incompatible')
  if (observedModels.size === 1 && !observedModels.has(LEGACY_VMAF_MODEL)) {
    throw new MeasuredQualityError('The measured VMAF v1 model has no calibrated quality contract; evidence cannot authorize output.', 'incompatible')
  }
  const gates = QUALITY_GATES[profile]
  const evaluations = evaluateMeasuredCandidates(profile, candidates)
  const gatePassing = evaluations.filter(evaluation => evaluation.passed)
  const eligible = evaluations
    .filter(evaluation => evaluation.passed)
    .map(evaluation => evaluation.candidate)
    .filter(candidate => maximumOutputBytesPerSecond === undefined || candidate.outputBytes / candidate.sampledDurationSeconds <= maximumOutputBytesPerSecond)
    .sort(compareMeasuredCandidateQualityThenSize)
  const selected = eligible[0]
  if (!selected) {
    const reports = evaluations.map(({ candidate, failedGates }) =>
      `${candidate.encoder}/${candidate.preset} q${candidate.quality}: output ${candidate.outputBytes} bytes across ${candidate.sampledDurationSeconds}s, ${candidate.outputBytes / candidate.sampledDurationSeconds} bytes/s; ${candidate.incompleteMeasurement ? 'Partial-window metrics (not ranked): ' : ''}VMAF mean ${candidate.vmafMean.toFixed(2)} (min ${gates.vmafMean}), VMAF p5 ${candidate.vmafP5.toFixed(2)} (min ${gates.vmafP5}), CAMBI ${candidate.cambiMean.toFixed(2)} (max ${gates.cambiMean}); failed=${failedGates.join(',')}`
    )
    const qualityPassed = evaluations.some(evaluation => evaluation.qualityPassed)
    const decisionStatus = gatePassing.length > 0 ? 'no_positive_savings' : qualityPassed ? 'incompatible' : 'quality_threshold_unmet'
    const reason = decisionStatus === 'no_positive_savings'
      ? `No measured candidate fits the size ceiling of ${maximumOutputBytesPerSecond} output bytes per second.`
      : `No measured candidate satisfies the ${profile} quality and playback requirements.`
    throw new MeasuredQualityError(`${reason} Candidate results: ${reports.join(' | ')}`, decisionStatus)
  }
  return selected
}

export function getNonDominatedMeasuredCandidates(
  profile: OptimizationQualityProfile,
  candidates: MeasuredCandidate[],
  maximumOutputBytesPerSecond?: number,
): MeasuredCandidate[] {
  if (candidates.some(candidate => candidate.metricBasis && candidate.metricBasis.model !== LEGACY_VMAF_MODEL)) return []
  const eligible = evaluateMeasuredCandidates(profile, candidates)
    .filter(evaluation => evaluation.passed)
    .map(evaluation => evaluation.candidate)
    .filter(candidate => maximumOutputBytesPerSecond === undefined || candidate.outputBytes / candidate.sampledDurationSeconds <= maximumOutputBytesPerSecond)
  return measuredTradeoffFrontier(eligible, true).sort(compareMeasuredCandidateQualityThenSize)
}

function evaluateMeasuredCandidates(profile: OptimizationQualityProfile, candidates: MeasuredCandidate[]): MeasuredCandidateEvaluation[] {
  const gates = QUALITY_GATES[profile]
  return candidates.filter(candidate => candidate.metricBasis === undefined || candidate.metricBasis.model === LEGACY_VMAF_MODEL).map(candidate => {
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
    candidate.incompleteMeasurement === false && isComparableOptimStreamObservation(candidate) &&
    Number.isFinite(candidate.cambiMean) && candidate.cambiMean >= 0
}

/** Returns whether a measured candidate has complete, quality-passing, playback-compatible evidence. */
export function isMeasuredCandidateValidForCalibration(candidate: MeasuredCandidate, profile: OptimizationQualityProfile = 'balanced'): boolean {
  if (candidate.metricBasis && candidate.metricBasis.model !== LEGACY_VMAF_MODEL) return false
  return candidate.measuredRateControlMode === undefined && evaluateMeasuredCandidates(profile, [candidate])[0].passed
}
