import path from 'node:path'
import { measuredSampleStem } from '../MeasuredOptimizationService'
import { candidateEncodingKey, type CachedMeasurement, type CandidateEncodingParameters, type MeasuredCandidate } from '../MeasuredOptimizationPolicy'
import { resolveOptimizationMetricBasis, type OptimizationMetricBasis } from '../OptimizationMetricBasis'

const sameBasis = (left: OptimizationMetricBasis | undefined, right: OptimizationMetricBasis) =>
  left?.model === right.model && left.domain === right.domain && left.vmafMaximum === right.vmafMaximum && left.qualityContract === right.qualityContract
const bounded = (value: number, maximum: number) => Number.isFinite(value) && value >= 0 && value <= maximum
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0
const isDigest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const matchesSampleFilename = (file: string, candidate: CandidateEncodingParameters, index: number) =>
  path.basename(file, path.extname(file)) === measuredSampleStem(candidate, index)

/** Semantic receipt check for the current desktop automatic model only.
 * Paths and current file contents are checked separately by the cache reader.
 */
export function assertCurrentMeasurementCacheEvidence(cached: CachedMeasurement, plannedWindows: number): void {
  const preparation = cached.sourcePreparation
  const basis = preparation?.metricBasis
  if (!preparation || !basis || basis.qualityContract !== 'calibrated' || preparation.samples.length !== plannedWindows) {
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
