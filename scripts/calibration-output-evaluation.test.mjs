import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertAcceptedBenchmarkSample, classifyBenchmarkArm, compareBenchmarkMeasurements, compareBenchmarkSearch, compareBenchmarkApplicability, independentWindows, summarizeBenchmarkArms } from './calibration-output-evaluation.mjs'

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

test('benchmark coverage distinguishes policy outcomes from failed or unavailable evidence', () => {
  const completed = decision => ({ taskStatus: 'completed', decision })
  const arms = [completed('sample_required'), completed('actionable'), completed('already_optimized'),
    completed('incompatible'), completed('quality_threshold_unmet'), completed('no_positive_savings'), completed('no_savings'),
    completed('measurement_failed'), { taskStatus: 'failed', decision: 'sample_required' }, completed('insufficient_evidence'), completed(undefined)]
  assert.deepEqual(summarizeBenchmarkArms(arms), { arms: 11, accepted: 1, nonEncoding: 1, preserved: 1, rejected: 4, failed: 2, unavailable: 2 })
  assert.equal(classifyBenchmarkArm({ taskStatus: 'cancelled' }), 'failed')
})

test('paired measurement deltas require independent complete evidence, stable capabilities and intended calibration snapshots', () => {
  const empty = { taskStatus: 'completed', decision: 'sample_required', complete: true, cacheKey: 'empty', capabilityFingerprint: 'gpu',
    expectedCalibrationFingerprint: 'empty-profile', calibrationFingerprint: 'empty-profile', candidateCount: 5, elapsedMs: 100 }
  const learned = { ...empty, cacheKey: 'learned', expectedCalibrationFingerprint: 'learned-profile', calibrationFingerprint: 'learned-profile', candidateCount: 3, elapsedMs: 70 }
  assert.deepEqual(compareBenchmarkMeasurements(empty, learned), { comparable: true, candidates: -2, elapsedMs: -30 })
  for (const change of [{ complete: false }, { cacheKey: undefined }, { cacheKey: 'empty' }, { capabilityFingerprint: undefined },
    { capabilityFingerprint: 'other' }, { taskStatus: 'failed' }, { decision: 'measurement_failed' }, { decision: 'insufficient_evidence' },
    { expectedCalibrationFingerprint: undefined }, { calibrationFingerprint: undefined }, { calibrationFingerprint: 'empty-profile' },
    { expectedCalibrationFingerprint: 'empty-profile', calibrationFingerprint: 'empty-profile' }]) {
    assert.deepEqual(compareBenchmarkMeasurements(empty, { ...learned, ...change }), { comparable: false, candidates: null, elapsedMs: null })
  }
})

test('compares observed search identities including order, device, preset and interior qualities', () => {
  const candidates = [18, 22, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
  const empty = { taskStatus: 'completed', decision: 'sample_required', complete: true, cacheKey: 'empty', capabilityFingerprint: 'gpu',
    expectedCalibrationFingerprint: 'empty-profile', calibrationFingerprint: 'empty-profile', measurementSourceSha256: 'source', candidates, candidateCount: 3 }
  const learned = { ...empty, cacheKey: 'learned', expectedCalibrationFingerprint: 'learned-profile', calibrationFingerprint: 'learned-profile' }
  const compare = change => compareBenchmarkSearch(empty, { ...learned, ...change }, 'source')
  assert.deepEqual(compare({}), { status: 'unchanged', firstProbeChanged: false, firstDifferenceIndex: null })
  assert.deepEqual(compare({ candidates: [candidates[1], candidates[0], candidates[2]] }), { status: 'changed', firstProbeChanged: true, firstDifferenceIndex: 0 })
  for (const change of [{ gpuId: 'other' }, { preset: 'slow' }, { quality: 23 }, { encoder: 'other' }]) {
    assert.deepEqual(compare({ candidates: [candidates[0], { ...candidates[1], ...change }, candidates[2]] }), { status: 'changed', firstProbeChanged: false, firstDifferenceIndex: 1 })
  }
  assert.deepEqual(compare({ candidates: candidates.slice(0, 2), candidateCount: 2 }), { status: 'changed', firstProbeChanged: false, firstDifferenceIndex: 2 })
  assert.deepEqual(compare({ candidates: [...candidates, { ...candidates[2], quality: 27 }], candidateCount: 4 }), { status: 'changed', firstProbeChanged: false, firstDifferenceIndex: 3 })
  for (const change of [{ complete: false }, { measurementSourceSha256: 'other' }, { calibrationFingerprint: 'empty-profile' },
    { candidates: [] }, { candidateCount: 1 }, { candidates: [candidates[0], null, candidates[2]] },
    { candidates: [candidates[0], { ...candidates[1], quality: NaN }, candidates[2]] }]) {
    assert.deepEqual(compare(change), { status: 'unavailable' })
  }
})

test('reports exact applicability separately from observed calibrated probes', () => {
  const seed = { encoder: 'x265', preset: 'slow', quality: 23 }
  const evidence = { scopeFingerprint: 'a'.repeat(64), scopeMatchedCount: 0, scopedPriorCount: 0,
    rateLimits: { x265: 2000000 }, maximumOutputBytesPerSecond: 500000, eligibleSeeds: [] }
  const empty = { taskStatus: 'completed', decision: 'sample_required', complete: true, cacheKey: 'empty', capabilityFingerprint: 'gpu',
    expectedCalibrationFingerprint: 'empty-profile', calibrationFingerprint: 'empty-profile', measurementSourceSha256: 'source',
    candidates: [{ ...seed, quality: 22 }], candidateCount: 1, calibrationApplicability: evidence }
  const learned = { ...empty, cacheKey: 'learned', expectedCalibrationFingerprint: 'learned-profile', calibrationFingerprint: 'learned-profile',
    candidates: [seed], calibrationApplicability: { ...evidence, scopeMatchedCount: 3, scopedPriorCount: 2, eligibleSeeds: [seed] } }
  const compare = (change = {}, armChange = {}) => compareBenchmarkApplicability(empty,
    { ...learned, ...armChange, calibrationApplicability: { ...learned.calibrationApplicability, ...change } }, 'source')
  assert.deepEqual(compare(), { status: 'applicable', scopeMatchedCount: 3, scopedPriorCount: 2, eligibleSeedCount: 1, observedSeedCount: 1 })
  assert.equal(compare({}, { candidates: [{ ...seed, quality: 22 }] }).observedSeedCount, 0)
  assert.equal(compare({ scopeMatchedCount: 0, scopedPriorCount: 0, eligibleSeeds: [] }).status, 'no_exact_scope')
  assert.equal(compare({ scopedPriorCount: 0, eligibleSeeds: [] }).status, 'outside_rate_envelope')
  assert.equal(compare({ eligibleSeeds: [] }).status, 'no_eligible_seed')
  for (const change of [{ scopeFingerprint: 'b'.repeat(64) }, { rateLimits: { x265: 3000000 } },
    { maximumOutputBytesPerSecond: 400000 }, { scopedPriorCount: 4 }, { eligibleSeeds: [seed, seed] },
    { eligibleSeeds: [null] }, { scopeFingerprint: undefined }]) assert.deepEqual(compare(change), { status: 'unavailable' })
  assert.deepEqual(compare({}, { measurementSourceSha256: 'other' }), { status: 'unavailable' })
  assert.deepEqual(compareBenchmarkApplicability(empty, { ...learned, calibrationApplicability: undefined }, 'source'), { status: 'unavailable' })
  assert.deepEqual(compareBenchmarkApplicability({ ...empty, calibrationApplicability: learned.calibrationApplicability }, learned, 'source'), { status: 'unavailable' })
})
