import path from 'node:path'
import { measuredSampleStem, type MeasurementSourcePreparation } from '../MeasuredOptimizationService'
import { candidateEncodingKey, matchesCurrentMeasurementCacheScope, type CachedMeasurement, type CandidateEncodingParameters, type MeasuredCandidate } from '../MeasuredOptimizationPolicy'
import { resolveOptimizationMetricBasis, sameOptimizationMetricContract } from '../OptimizationMetricBasis'

const sameBasis = (left: unknown, right: Parameters<typeof sameOptimizationMetricContract>[0]) =>
  sameOptimizationMetricContract(right, left)
const bounded = (value: number, maximum: number) => Number.isFinite(value) && value >= 0 && value <= maximum
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0
const isDigest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const matchesSampleFilename = (file: string, candidate: CandidateEncodingParameters, index: number) =>
  path.basename(file, path.extname(file)) === measuredSampleStem(candidate, index)

/** Semantic receipt check for the current desktop automatic model only.
 * Includes record shape, scope, path containment and metric semantics. The reader separately verifies current file contents.
 */
export function assertCurrentMeasurementCacheEvidence(
  cached: CachedMeasurement, plannedWindows: number, sampleDirectory: string, cacheKey: string, sourceSha256: string,
): void {
  const hasValidTimingEvidence = (evidence: MeasurementSourcePreparation['samples'][number]['source']) =>
    Number.isInteger(evidence.frames) && evidence.frames > 0 && Array.isArray(evidence.timestamps) && evidence.timestamps.length === evidence.frames &&
    evidence.timestamps.every((timestamp, index) => Number.isFinite(timestamp) && (index === 0 || timestamp > evidence.timestamps[index - 1])) && Number.isFinite(evidence.timestampPrecisionSeconds) && evidence.timestampPrecisionSeconds > 0 &&
    Number.isFinite(evidence.durationSeconds) && evidence.durationSeconds > 0 &&
    ['width', 'height'].every(key => evidence[key as 'width' | 'height'] === undefined || Number.isFinite(evidence[key as 'width' | 'height'])) &&
    ['pixelFormat', 'colorRange', 'colorSpace', 'colorTransfer', 'colorPrimaries'].every(key => evidence[key as 'pixelFormat' | 'colorRange' | 'colorSpace' | 'colorTransfer' | 'colorPrimaries'] === undefined || typeof evidence[key as 'pixelFormat' | 'colorRange' | 'colorSpace' | 'colorTransfer' | 'colorPrimaries'] === 'string')
  const isWithinSampleDirectory = (samplePath: string) => {
    const relative = path.relative(path.resolve(sampleDirectory), path.resolve(samplePath))
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  const validSourcePreparation = cached.sourcePreparation === undefined ||
    Array.isArray(cached.sourcePreparation.samples) && cached.sourcePreparation.samples.length === plannedWindows && cached.sourcePreparation.samples.every(sample =>
      hasValidTimingEvidence(sample.source) && hasValidTimingEvidence(sample.reference))
  const valid = matchesCurrentMeasurementCacheScope(cached, cacheKey, sourceSha256) &&
    Array.isArray(cached.sampleHashes) && Array.isArray(cached.partialSamples) && Array.isArray(cached.partialSampleHashes) &&
    validSourcePreparation &&
    cached.candidates.every(candidate => Number.isFinite(candidate.outputBytes) && candidate.outputBytes > 0 &&
      Number.isFinite(candidate.sampledDurationSeconds) && candidate.sampledDurationSeconds > 0 &&
      Number.isFinite(candidate.encodingDurationMs) && candidate.encodingDurationMs! >= 0 &&
      Array.isArray(candidate.samplePaths)) &&
    cached.partialSamples.every(sample => typeof sample.encoder === 'string' && typeof sample.preset === 'string' && Number.isFinite(sample.quality) && Number.isInteger(sample.sampleIndex) && sample.sampleIndex >= 0 &&
      (sample.screeningOnly === undefined || typeof sample.screeningOnly === 'boolean') &&
      Number.isFinite(sample.outputBytes) && sample.outputBytes > 0 && Number.isFinite(sample.sampledDurationSeconds) && sample.sampledDurationSeconds > 0 &&
      Number.isFinite(sample.encodingDurationMs) && sample.encodingDurationMs >= 0 && Array.isArray(sample.vmafScores) && Array.isArray(sample.cambiScores) &&
      typeof sample.samplePath === 'string') &&
    (cached.candidates.length > 0 || cached.partialSamples.length > 0 || (cached.sourcePreparation?.samples.length ?? 0) > 0) && cached.candidates.every((candidate, candidateIndex) => {
      const paths = candidate.samplePaths ?? []
      return cached.sampleHashes[candidateIndex]?.length === paths.length && paths.every(isWithinSampleDirectory)
    }) && cached.sampleHashes.length === cached.candidates.length &&
    cached.partialSamples.length === cached.partialSampleHashes.length && cached.partialSamples.every(sample => {
      return isWithinSampleDirectory(sample.samplePath)
    })
  if (!valid) throw new Error('Cached measurement record does not match its source or cache directory')
  const preparation = cached.sourcePreparation
  const basis = preparation?.metricBasis
  if (!preparation || !basis || preparation.samples.length !== plannedWindows) {
    throw new Error('Measured cache is missing current model source-window evidence')
  }
  const windows = preparation.samples
  for (const window of windows) {
    if (!sameBasis(basis, resolveOptimizationMetricBasis(window.source)) ||
        !sameBasis(basis, resolveOptimizationMetricBasis(window.reference)) ||
        !bounded(window.sourceSelfVmaf, basis.vmafMaximum) || !nonnegative(window.sourceCambiMean)) {
      throw new Error('Measured cache source-window evidence differs from its model')
    }
  }
  const seen = new Set<string>()
  for (const [candidateIndex, candidate] of cached.candidates.entries()) {
    const paths = candidate.samplePaths!
    const key = candidateEncodingKey(candidate)
    const count = paths.length
    if (seen.has(key) || !sameBasis(candidate.metricBasis, basis) ||
        !bounded(candidate.vmafMean, basis.vmafMaximum) || !bounded(candidate.vmafP5, basis.vmafMaximum) || !nonnegative(candidate.cambiMean) ||
        (candidate.sourceSelfVmaf !== undefined && !bounded(candidate.sourceSelfVmaf, basis.vmafMaximum)) ||
        (candidate.sourceCambiMean !== undefined && !nonnegative(candidate.sourceCambiMean)) ||
        count < 1 || count > plannedWindows || (candidate.incompleteMeasurement !== true && count !== plannedWindows) ||
        candidate.sampledDurationSeconds !== windows.slice(0, count).reduce((total, window) => total + window.source.durationSeconds, 0) ||
        !isDigest(candidate.sampleResponseFingerprint) || !cached.sampleHashes[candidateIndex].every(isDigest) ||
        !paths.every((file, index) => matchesSampleFilename(file, candidate, index))) {
      throw new Error('Measured cache candidate differs from its model or planned sample receipt')
    }
    seen.add(key)
  }
  const seenPartial = new Set<string>()
  for (const [index, sample] of cached.partialSamples.entries()) {
    const window = windows[sample.sampleIndex]
    const key = JSON.stringify([candidateEncodingKey(sample), sample.sampleIndex])
    if (!window || seenPartial.has(key) || !sameBasis(sample.metricBasis, basis) ||
        sample.screeningOnly === true || sample.sampledDurationSeconds !== window.source.durationSeconds ||
        sample.vmafScores.length !== window.reference.frames || sample.cambiScores.length !== window.reference.frames ||
        !sample.vmafScores.every(score => bounded(score, basis.vmafMaximum)) || !sample.cambiScores.every(nonnegative) ||
        !bounded(sample.sourceSelfVmaf, basis.vmafMaximum) || !nonnegative(sample.sourceCambiMean) ||
        !isDigest(cached.partialSampleHashes[index]) || !matchesSampleFilename(sample.samplePath, sample, sample.sampleIndex)) {
      throw new Error('Measured cache partial sample differs from its planned window')
    }
    seenPartial.add(key)
  }
}

/** Search completion is catalogue coverage, not completeness of a candidate.
 * A bounded search can retain a reviewed candidate with independent validation.
 * Representative reuse still requires a completed catalogue at its own boundary.
 * The caller separately verifies current sample bytes against these hashes. */
export function hasQualifiedCachedCandidate(
  cached: CachedMeasurement | undefined, index: number, selected: MeasuredCandidate, paths: readonly string[],
): boolean {
  const row = cached?.candidates[index]
  if (!row || !paths.length || cached?.sampleHashes[index]?.length !== paths.length ||
      row.incompleteMeasurement === true || row.qualityRejectedReason || row.playbackBlockers?.length ||
      candidateEncodingKey(row) !== candidateEncodingKey(selected) ||
      JSON.stringify(row.samplePaths) !== JSON.stringify(paths)) return false
  if (cached?.complete) return true
  const audit = selected.finalistValidation
  return Boolean(row.incompleteMeasurement === false && isDigest(row.sampleResponseFingerprint) &&
    row.sampleResponseFingerprint === selected.sampleResponseFingerprint &&
    cached?.sourcePreparation?.samples.length === paths.length &&
    cached?.sampleHashes[index].every(isDigest) && audit?.plan.independent &&
    audit.plan.windows.length > 0 && audit.plan.overlaps.length === 0 &&
    audit.measurement.incompleteMeasurement === false && !audit.measurement.qualityRejectedReason &&
    !audit.measurement.playbackBlockers?.length &&
    isDigest(audit.measurement.sampleResponseFingerprint) &&
    candidateEncodingKey(audit.measurement) === candidateEncodingKey(selected) &&
    row.metricBasis && sameBasis(audit.measurement.metricBasis, row.metricBasis))
}
