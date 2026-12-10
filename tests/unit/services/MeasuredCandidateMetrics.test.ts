import { describe, expect, it } from 'vitest'
import { hasValidMeasuredCandidateMetrics } from '@main/services/OptimizationMetricBasis'
import { isComparableOptimStreamObservation, type MeasuredCandidate } from '@main/services/MeasuredOptimizationPolicy'

describe('shared aggregate measurement evidence', () => {
  const candidate: MeasuredCandidate = {
    encoder: 'x265', preset: 'medium', quality: 22,
    outputBytes: 1024, sampledDurationSeconds: 1,
    vmafMean: 100, vmafP5: 0, cambiMean: 0,
    incompleteMeasurement: false,
  }

  it('accepts finite scores at the domain boundaries', () => {
    expect(hasValidMeasuredCandidateMetrics(candidate)).toBe(true)
    expect(isComparableOptimStreamObservation(candidate)).toBe(true)
  })

  it.each([
    ['outputBytes', 0], ['outputBytes', Infinity], ['sampledDurationSeconds', -1],
    ['vmafMean', 101], ['vmafP5', -1], ['vmafP5', NaN], ['cambiMean', -1],
    ['cambiMean', Infinity], ['vmafMean', undefined], ['outputBytes', '1024'],
  ] as const)('rejects invalid %s (%s) consistently', (field, value) => {
    const invalid = { ...candidate, [field]: value }
    expect(hasValidMeasuredCandidateMetrics(invalid)).toBe(false)
    expect(isComparableOptimStreamObservation(invalid as MeasuredCandidate)).toBe(false)
  })

  it('keeps numeric validity separate from observation qualification', () => {
    for (const row of [
      { ...candidate, incompleteMeasurement: true },
      { ...candidate, qualityRejectedReason: 'rejected' },
      { ...candidate, playbackBlockers: ['unsupported'] },
    ]) {
      expect(hasValidMeasuredCandidateMetrics(row)).toBe(true)
      expect(isComparableOptimStreamObservation(row)).toBe(false)
    }
  })
})
