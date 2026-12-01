import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertAcceptedBenchmarkSample, independentWindows } from './calibration-output-evaluation.mjs'

test('independent windows remain outside every production interval', () => {
  for (const duration of [5, 18, 90, 100, 300, 600, 7200]) {
    const positions = [0.1, 0.5, 0.9], sampleDuration = 30
    const length = Math.min(sampleDuration, duration / positions.length)
    const occupied = positions.map(position => {
      const start = Math.max(0, Math.min(duration - length, duration * position - length / 2))
      return [start, start + length]
    })
    const windows = independentWindows(duration, positions, sampleDuration)
    assert.ok(windows.length <= 2)
    for (const window of windows) {
      assert.ok(window.startSeconds >= 0 && window.startSeconds + window.durationSeconds <= duration)
      assert.ok(occupied.every(([start, stop]) => window.startSeconds >= stop || window.startSeconds + window.durationSeconds <= start))
    }
    if (duration === 18) assert.equal(windows.length, 0)
    if (duration === 600) assert.equal(windows.length, 2)
  }
})

test('every accepted sample requires complete matching evidence and positive savings', () => {
  const gate = { vmafMean: 95, vmafP5: 90, cambiMean: 5 }
  const selected = { vmafMean: 97, vmafP5: 93, cambiMean: 4, playbackBlockers: [] }
  const plan = { decisionStatus: 'sample_required', estimatedSavingsBytes: 100, params: { measuredCandidate: selected } }
  const cache = { complete: true, sourceSha256: 'source' }
  const check = (candidatePlan, candidateCache = cache) => assertAcceptedBenchmarkSample(candidatePlan, candidateCache, 'source', gate)
  assert.doesNotThrow(() => check(plan))
  for (const invalid of [
    { ...plan, params: {} },
    { ...plan, estimatedSavingsBytes: 0 },
    ...[{ vmafMean: 94 }, { vmafP5: 89 }, { cambiMean: 6 }, { incompleteMeasurement: true },
      { qualityRejectedReason: 'rejected' }, { playbackBlockers: ['incompatible'] }].map(change =>
      ({ ...plan, params: { measuredCandidate: { ...selected, ...change } } })),
  ]) assert.throws(() => check(invalid), /Accepted sample lacks/)
  assert.throws(() => check(plan, { ...cache, complete: false }), /Accepted sample lacks/)
  assert.throws(() => check(plan, { ...cache, sourceSha256: 'other' }), /Accepted sample lacks/)
  assert.doesNotThrow(() => check({ decisionStatus: 'incompatible' }, null))
})
