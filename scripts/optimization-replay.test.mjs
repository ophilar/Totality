import { resolveBenchmarkCapturePoints, packReplayCatalogue, unpackReplayCatalogue, summarizeSolverDomains, withComparisonCheckpoint, compactComparisonReport } from './optimization-measure-synthetic.mjs'
import { candidateDeviceKey, candidateFamilyKey, candidateEncodingKey, optimStreamMeasurementKey, optimStreamMeasurementScope, optimStreamCommandFingerprint, optimStreamObservationMatches, hashOptimStreamSourceIdentity, sameOptimStreamSourceStat } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'
import { summarizeSoftwareDecodeChecks } from './optimization-measure-synthetic.mjs'
import { auditRankedFinalists, independentComparisonPlan, independentValidationPlan, finalistValidationReserveMs, createOptimizationTimeBudget, estimateFinalistPanelMs, evaluateFinalistMeasurement, createIndependentFinalistPanel, selectIndependentPanelFinalist } from '../src/main/services/OptimizationFinalistValidation.mjs'
import { optimStreamReportBinding } from './optimization-measure-synthetic.mjs'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replayOptimizationEvidence, replayOptimizationFixture, replayOptimStreamBenchmark, replayOptimStreamCapture, replaySingleFamilyBenchmark, replayOptimStreamStopping, replayOptimStreamSeed, compareOptimStreamSeedPolicies, optimizationResultExitCode } from './optimization-replay.mjs'

let fixtureResultPromise
const loadFixtureResult = () => (fixtureResultPromise ??= replayOptimizationFixture())

test('external benchmark requires distinct tools, pinned revisions and content identities', async () => {
  const { parseExternalComparison, upstreamRevisions } = await import('./optimstream-external-comparison.mjs')
  const artifact = (name, hash) => ({ path: path.resolve(name), sha256: hash.repeat(64) })
  const source = artifact('source.mkv', 'a')
  const contender = (tool, hash) => ({ tool, revision: upstreamRevisions[tool], executable: artifact(tool, 'b'),
    nativeReceipt: artifact(tool + '.log', 'c'), output: artifact(tool + '.mkv', hash) })
  const ab = contender('ab-av1', 'd'), enc = contender('encbench', 'e')
  const valid = { source, contenders: [ab, enc] }
  assert.deepEqual(parseExternalComparison(valid), valid)
  assert.throws(() => parseExternalComparison({ ...valid, contenders: [ab, ab] }), /distinct tools/)
  assert.throws(() => parseExternalComparison({ ...valid, contenders: [ab, { ...enc, revision: 'f'.repeat(40) }] }), /pinned comparison/)
  assert.throws(() => parseExternalComparison({ ...valid, contenders: [ab, { ...enc, output: source }] }), /source copy/)
})

test('content SHA-256 binds exact bytes across identical copies and rejects stale stat', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'optimstream-source-bytes-'))
  try {
    const a = path.join(directory, 'one.bin'), b = path.join(directory, 'different.bin'), c = path.join(directory, 'copy.bin')
    writeFileSync(a, 'abc123'); writeFileSync(b, 'abc124'); writeFileSync(c, 'abc123')
    const [first, different, copied] = await Promise.all([a, b, c].map(file => hashOptimStreamSourceIdentity(file)))
    const stat = statSync(a, { bigint: true })
    assert.deepEqual(await hashOptimStreamSourceIdentity(a, stat), first)
    assert.equal(first.sha256, '6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090')
    await assert.rejects(hashOptimStreamSourceIdentity(a, { ...stat, isFile: () => true, mtimeNs: stat.mtimeNs + 1n }), /Source changed/)
    assert.equal(sameOptimStreamSourceStat(stat, statSync(a, { bigint: true })), true)
    assert.equal(sameOptimStreamSourceStat(stat, { ...stat, isFile: () => true, mtimeNs: stat.mtimeNs + 1n }), false)
    assert.equal(first.bytes, different.bytes)
    assert.notEqual(first.sha256, different.sha256)
    assert.deepEqual(first, copied)
    const report = { sourceIdentity: first, measurementScope: optimStreamMeasurementKey([first.sha256, 'scope']) }
    assert.equal(optimStreamReportBinding(report, { ...report, sourceIdentity: copied }), 'exact')
    assert.equal(optimStreamReportBinding(report, { ...report, sourceIdentity: different }), 'mismatch')
    assert.equal(optimStreamReportBinding(report, { sourcePath: a, sourceSize: 6, measurementScope: report.measurementScope }), 'unbound')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('pinned capture matches depth and control against the live catalogue and starts on GPU', () => {
  const policy = { candidateEncodingKey: p => JSON.stringify([p.encoder, p.gpuId, p.preset, p.quality, p.measuredBitDepth, p.measuredEncoderControl]) }
  const sw = { encoder: 'x265', preset: 'medium', quality: 20, measuredBitDepth: 8 }
  const hw = { encoder: 'nvenc_h265', gpuId: 'fixture', preset: 'p7', quality: 20, measuredBitDepth: 10, measuredEncoderControl: 'spatial-aq-on' }
  assert.deepEqual(resolveBenchmarkCapturePoints(policy, [sw, hw], [sw, hw], 8), [hw, sw])
  assert.throws(() => resolveBenchmarkCapturePoints(policy, [sw, hw], [{ ...hw, measuredEncoderControl: 'unknown' }], 8), /verified encoder catalogue/)
  assert.throws(() => resolveBenchmarkCapturePoints(policy, [sw, hw], [{ ...hw, measuredBitDepth: 8 }], 8), /verified encoder catalogue/)
  assert.throws(() => resolveBenchmarkCapturePoints(policy, [sw, hw], [hw, hw], 8), /unique settings/)
})

test('chronological economic replay uses recorded coordinates without treating future scores as observations', async () => {
  const sourceIdentity = { sha256: 'a'.repeat(64), bytes: '10000' }
  const measurementScope = 'b'.repeat(64)
  const report = { sourceIdentity, measurementScope, maximumOutputBytesPerSecond: 100,
    samplePlan: { durationMs: 100000 }, executionMode: 'isolated-search' }
  const start = { event: 'search-start', sourceIdentity, measurementScope, catalogueSize: 1000 }
  const point = quality => ({ encoder: 'x265', preset: 'medium', quality })
  const event = (quality, p5, size) => ({ event: 'probe-result', phase: 'tuning', point: point(quality), dispatchWallMs: 100,
    scores: [{ ...point(quality), sampledDurationSeconds: 1, outputBytes: size, encodingDurationMs: 20,
      vmafP5: p5, vmafMean: p5, cambiMean: 0 }] })
  const events = [start, event(18, 90, 60), event(20, 95, 70), event(22, 99, 85)]
  const result = await replayOptimStreamStopping(report, events)
  assert.equal(result.sourceBinding, 'exact')
  assert.equal(result.recordedCoordinates, 3)
  assert.equal(result.fullCatalogueSize, 1000)
  assert.equal(result.productionStoppingReproduced, false)
  assert.equal(result.optimalityCertified, false)
  assert.equal(result.trace[0].choices[0].candidate.quality, 18)
  assert.equal(result.trace[0].recordedProbeMs, 100)
  assert.equal(result.trace[2].stopping.reason, 'catalogue-exhausted')
  assert.equal(result.trace[2].choices[0].candidate.quality, 22)
  await assert.rejects(replayOptimStreamStopping({ ...report, measurementScope: 'c'.repeat(64) }, events), /source-bound/)
  await assert.rejects(replayOptimStreamStopping(report, [...events, events[1]]), /Duplicate/)
})

test('comparison checkpoints persist completed arms before a later failure and never overwrite evidence', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'optimstream-comparison-checkpoint-'))
  const file = path.join(dir, 'comparison.jsonl')
  const start = { event: 'comparison-start', sourceVerification: 'provisional' }
  const arm = { event: 'comparison-arm-completed', sourceVerification: 'provisional', report: { measurements: [1] } }
  try {
    await assert.rejects(() => withComparisonCheckpoint(file, async append => {
      await append(start)
      await append(arm)
      assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse), [start, arm])
      throw new Error('later arm failed')
    }), /later arm failed/)
    assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse), [start, arm])
    await assert.rejects(() => withComparisonCheckpoint(file, async () => {}), { code: 'EEXIST' })
    assert.equal(await withComparisonCheckpoint(undefined, async append => { await append(start); return 42 }), 42)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('comparison checkpoint projection keeps scores and removes run-local diagnostic payloads', () => {
  const report = compactComparisonReport({
    measurements: [{ quality: 42, vmafMean: 95, vmafP5: 93, outputBytes: 10,
      samplePaths: ['D:/scratch/frame.png'], grainDiagnostics: [{ sampleIndex: 0,
        source: { status: 'measured', sourceRemoved: false, signalledFrames: 1 },
        structural: { noise: 0.1 }, nativeNoise: [1, 2, 3] }] }],
    sampleSoftwareDecode: { summary: { checked: 1 }, byProbe: [{ windows: [{ path: 'D:/scratch' }] }] },
    finalistValidation: { frames: [1, 2, 3] }, selected: { quality: 42 }, measurementCache: { saved: 1 },
  })
  assert.equal(report.measurements[0].vmafMean, 95)
  assert.equal('samplePaths' in report.measurements[0], false)
  assert.equal('finalistValidation' in report, false)
  assert.equal('byProbe' in report.sampleSoftwareDecode, false)
  assert.equal(report.measurementCache.saved, 1)
})

test('resume preserves the completed prefix and rejects mixed budgets, duplicate arms and terminal files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'optimstream-resume-'))
  const file = path.join(dir, 'comparison.jsonl')
  const arm = { solverKind: 'lexicographic', sampling: 'native' }
  const contract = { plannedArms: [arm], sourceIdentity: { sha256: 'a'.repeat(64), bytes: '42' },
    searchBudgetMs: 300000, searchVersion: 71, measurementVersion: 25 }
  const report = { ...contract, solverKind: arm.solverKind, experiment: arm, measurementScope: 'b'.repeat(64),
    comparisonCatalogueKey: 'c'.repeat(64), comparisonCatalogue: [{ encoder: 'x265', preset: 'medium', quality: 20 }],
    comparisonSeed: { measured: [], sizeLowerBounds: [], costs: [], warmStarts: [], transferHistory: [], cache: {} } }
  const row = { event: 'comparison-arm-completed', ...arm, report }
  try {
    await withComparisonCheckpoint(file, append => append(row), contract)
    const before = readFileSync(file)
    await assert.rejects(withComparisonCheckpoint(file, assert.fail, { ...contract, searchBudgetMs: 900000 }), /Incompatible/)
    assert.deepEqual(readFileSync(file), before)
    await withComparisonCheckpoint(file, async (append, results) => {
      assert.deepEqual(results, [{ ...arm, report }])
      await append({ event: 'comparison-end' })
    }, contract)
    assert.deepEqual(readFileSync(file).subarray(0, before.length), before)
    await assert.rejects(withComparisonCheckpoint(file, assert.fail, contract), /terminal/)
    const duplicate = path.join(dir, 'duplicate.jsonl')
    await withComparisonCheckpoint(duplicate, async append => { await append(row); await append(row) }, contract)
    await assert.rejects(withComparisonCheckpoint(duplicate, assert.fail, contract), /Invalid/)
    const changed = path.join(dir, 'changed.jsonl')
    await withComparisonCheckpoint(changed, async append => { await append(row); await append(row) }, contract)
    const changedRecords = readFileSync(changed, 'utf8').trim().split('\n').map(JSON.parse)
    changedRecords[2].report.comparisonCatalogue[0].quality = 21
    writeFileSync(changed, changedRecords.map(record => JSON.stringify(record) + '\n').join(''))
    await assert.rejects(withComparisonCheckpoint(changed, assert.fail, contract), /Invalid/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('grouped solver domains retain measured, censored, unsupported and unscored coordinates', () => {
  const point = { encoder: 'x265', preset: 'medium' }
  const rows = [1,2,3,4].map(quality => ({ ...point, quality }))
  const result = summarizeSolverDomains({ candidateEncodingKey, candidateFamilyKey }, { x265: { codec: 'hevc' } },
    new Map([[candidateFamilyKey(rows[0]), rows]]), [rows[0]], [rows[1]], new Set([candidateEncodingKey(rows[2])]))
  assert.deepEqual(result, [{ targetCodec: 'hevc', ...point, gpuId: undefined, measuredRateControlMode: undefined,
    measuredBitDepth: undefined, measuredEncoderControl: undefined, measuredQualities: [1], sampledSavingsRejectedQualities: [2],
    unsupportedQualityCoordinates: [3], unmeasuredQualityCoordinates: [4], stop: 'unscored-coordinates' }])
})

test('compact replay catalogue preserves interleaved coordinate order and rejects corrupt receipts', () => {
  const settings = Array.from({ length: 40 }, (_, i) => ({ encoder: 'nvenc_h265', gpuId: 'test-device',
    preset: 'p6', measuredBitDepth: 10, measuredEncoderControl: 'control-' + i }))
  const catalogue = Array.from({ length: 91 }, (_, i) => i / 2 + 10)
    .flatMap(quality => settings.map(point => ({ ...point, quality })))
  const receipt = packReplayCatalogue(catalogue)
  assert.equal(receipt.catalogueRuns.length, settings.length)
  assert.deepEqual(unpackReplayCatalogue(JSON.parse(JSON.stringify(receipt))), catalogue)
  const previous = { catalogueRuns: catalogue.map(({ quality, ...point }) => ({ point, qualities: [quality] })) }
  assert.deepEqual(unpackReplayCatalogue(previous), catalogue)
  assert.ok(JSON.stringify(receipt).length < JSON.stringify(previous).length / 10)
  assert.throws(() => unpackReplayCatalogue({ ...receipt, catalogueOrder: receipt.catalogueOrder.slice(1) }), /omits/)
  assert.throws(() => unpackReplayCatalogue({ ...receipt, catalogueOrder: [...receipt.catalogueOrder, 0] }), /exceeds/)
  assert.throws(() => unpackReplayCatalogue({ ...receipt, catalogueOrder: [settings.length] }), /index/)
})

test('seeded replay uses the full domain and reports the first missing observation', async () => {
  const sourceIdentity = { sha256: 'a'.repeat(64), bytes: '10000' }
  const measurementScope = 'b'.repeat(64)
  const p = { encoder: 'x265', preset: 'medium', quality: 20 }
  const observation = { ...p, sampledDurationSeconds: 1, outputBytes: 50, encodingDurationMs: 100,
    vmafP5: 95, vmafMean: 97, cambiMean: 0 }
  const start = { event: 'search-start', sourceIdentity, measurementScope, catalogueSize: 2 }
  const { policy: fixturePolicy } = await loadFixtureResult()
  const seed = { event: 'search-replay-seed', sourceIdentity, measurementScope, measurementVersion: fixturePolicy.measurementVersion,
    searchVersion: fixturePolicy.searchVersion, timingMode: 'isolated', ordered: false, solverKind: 'current-adaptive',
    searchBudgetMs: null, maximumOutputBytesPerSecond: 100, sourceDurationSeconds: 100,
    bytesPerComputeSecond: 0, qualityProfile: 'balanced', catalogueRuns: [{point: {encoder: p.encoder, preset: p.preset}, qualities: [20,21]}],
    measurements: [observation], attempted: [candidateEncodingKey(p)], probeWallMs: [[candidateEncodingKey(p), 100]],
    warmStarts: [], transferHistory: [], sizeLowerBounds: [] }
  const incomplete = await replayOptimStreamSeed([start, seed])
  assert.equal(incomplete.replayStop, 'missing-recorded-outcome')
  assert.equal(incomplete.replayComplete, false)
  assert.equal(optimizationResultExitCode(incomplete), 2)
  assert.equal(incomplete.missing.quality, 21)
  assert.equal(incomplete.consumedOutcomes, 0)
  assert.equal(incomplete.lookaheadRefinement, undefined)
  const compact = await replayOptimStreamSeed([start, { ...seed, ...packReplayCatalogue([p, { ...p, quality: 21 }]) }])
  assert.deepEqual(compact.missing, incomplete.missing)
  assert.equal(compact.replayStop, incomplete.replayStop)
  const options = { initialFantasyCount: 16, maxFantasyCount: 64, absoluteTolerance: .001 }
  const refined = await replayOptimStreamSeed([start, seed], options)
  assert.deepEqual(refined.lookaheadRefinement, options)
  const strict = await replayOptimStreamSeed([start, seed], { ...options, requireCoverage: true })
  assert.deepEqual(strict.lookaheadRefinement, { ...options, requireCoverage: true })
  assert.equal(refined.replayStop, 'missing-recorded-outcome')
  const coverageOnly = await replayOptimStreamSeed([start, seed], { requireCoverage: true })
  assert.deepEqual(coverageOnly.lookaheadRefinement, { requireCoverage: true })
  assert.equal(coverageOnly.replayStop, 'missing-recorded-outcome')
  await assert.rejects(replayOptimStreamSeed([start, seed], { requireCoverage: true, initialFantasyCount: 16 }), /Invalid explicit lookahead/)
  const comparison = await compareOptimStreamSeedPolicies([start, seed], { ...options, requireCoverage: true })
  assert.equal(comparison.comparisonComplete, false)
  assert.equal(comparison.baseline.missing.quality, 21)
  assert.equal(comparison.experimental.missing.quality, 21)
  assert.equal(comparison.firstDivergence, null)
  assert.equal(optimizationResultExitCode(comparison), 2)
  await assert.rejects(replayOptimStreamSeed([start, seed], { ...options, maxFantasyCount: 80 }), /Invalid explicit lookahead/)
  const complete = await replayOptimStreamSeed([start, seed, { event: 'probe-result', phase: 'tuning',
    point: {...p, quality: 21}, scores: [{...observation, quality: 21}], dispatchWallMs: 100 }])
  assert.equal(complete.replayStop, 'catalogue-exhausted')
  assert.equal(complete.replayComplete, true)
  assert.equal(optimizationResultExitCode(complete), 0)
  assert.equal(optimizationResultExitCode({ replayComplete: false, replayStop: 'no-predicted-feasible-coordinate' }), 2)
  assert.equal(optimizationResultExitCode({ replayComplete: false, replayStop: 'unresolved-measurements' }), 2)
  assert.equal(complete.consumedOutcomes, 1)
  await assert.rejects(replayOptimStreamSeed([start]), /replay seed/)
})

test('OptimStream replay separates missing observations from quality failures under a common budget', async () => {
  const p = quality => ({ encoder: 'x265', preset: 'medium', quality })
  const measured = quality => ({ ...p(quality), outputBytes: 100 - quality, sampledDurationSeconds: 1,
    encodingDurationMs: 5, vmafMean: 97, vmafP5: 96, cambiMean: 1 })
  const base = { catalogue: [18, 19, 20].map(p), qualityProfile: 'balanced', maximumOutputBytesPerSecond: 200, probeLimit: 3, encodeBudgetMs: 30 }
  const missing = await replayOptimStreamBenchmark({ ...base, measurements: [measured(19)] })
  assert.equal(missing.oracleScope, 'recorded-points-only')
  assert.equal(missing.legacy.stop, 'missing-measurement')
  assert.equal(missing.optimStream.stop, 'missing-measurement')
  assert.equal(missing.optimStream.best.quality, 19)
  const complete = await replayOptimStreamBenchmark({ ...base, measurements: [18, 19, 20].map(measured) })
  assert.equal(complete.oracleScope, 'entire-pinned-catalogue')
  assert.equal(complete.bestKnown.quality, 20)
  assert.ok(complete.optimStream.firstBestProbe > 0)
  assert.equal(complete.optimStream.best.quality, 20)
})

test('replay selects registered solvers and records complete coordinates and separate proposal time', async () => {
  const point = quality => ({ encoder: 'x265', preset: 'medium', quality })
  const catalogue = [18, 19, 20].map(point)
  const measurements = catalogue.map(p => ({ ...p, outputBytes: 100 - p.quality, sampledDurationSeconds: 1,
    encodingDurationMs: 5, vmafMean: 97, vmafP5: 96, cambiMean: 1 }))
  const input = { catalogue, measurements, qualityProfile: 'balanced', maximumOutputBytesPerSecond: 200,
    probeLimit: 3, encodeBudgetMs: 30, solverKinds: ['lexicographic', 'current-adaptive'] }
  const result = await replayOptimStreamBenchmark(input)
  assert.deepEqual(Object.keys(result.strategies), ['lexicographic', 'currentAdaptive'])
  assert.equal(result.legacy, undefined)
  assert.equal(result.optimStream, undefined)
  for (const run of Object.values(result.strategies)) {
    assert.ok(run.trace.length > 0)
    assert.equal(run.encodeMs, run.trace.length * 5)
    assert.ok(Number.isFinite(run.selectionMs) && run.selectionMs >= 0)
    assert.ok(run.trace.every(row => typeof row.candidateKey === 'string' && row.selectionMs <= run.selectionMs))
    assert.equal(new Set(run.trace.map(row => row.candidateKey)).size, run.trace.length)
  }
  await assert.rejects(replayOptimStreamBenchmark({ ...input, solverKinds: ['unknown'] }), /distinct registered solver kinds/)
  await assert.rejects(replayOptimStreamBenchmark({ ...input, solverKinds: ['lexicographic', 'lexicographic'] }), /distinct registered solver kinds/)
})

const solverKinds = ['lexicographic', 'current-adaptive', 'constrained-pareto', 'hierarchical-family',
  'size-bracket-linear', 'size-bracket-quadratic', 'hybrid-adaptive-lexicographic']

test('all registered solvers share one finite oracle and recorded probe-wall budget', async () => {
  const catalogue = Array.from({ length: 11 }, (_, i) => ({ encoder: 'x265', preset: 'medium', quality: 20 + i }))
  const measurements = catalogue.map(point => ({ ...point, outputBytes: 150 - 2 * point.quality,
    sampledDurationSeconds: 1, encodingDurationMs: 5, probeWallMs: 10,
    vmafMean: 100 - point.quality / 10, vmafP5: 99 - point.quality / 10, cambiMean: 1 }))
  const result = await replayOptimStreamBenchmark({ catalogue, measurements, qualityProfile: 'balanced',
    maximumOutputBytesPerSecond: 100, probeLimit: 11, encodeBudgetMs: 50, costBasis: 'probe-wall', solverKinds })
  assert.equal(result.oracleScope, 'entire-pinned-catalogue')
  assert.deepEqual(Object.keys(result.strategies), ['lexicographic', 'currentAdaptive', 'constrainedPareto',
    'hierarchicalFamily', 'sizeBracketLinear', 'sizeBracketQuadratic', 'hybridAdaptiveLexicographic'])
  for (const run of Object.values(result.strategies)) {
    assert.ok(run.trace.length > 0)
    assert.ok(run.encodeMs <= 50)
    assert.equal(run.encodeMs, run.trace.length * 10)
    assert.equal(new Set(run.trace.map(row => row.candidateKey)).size, run.trace.length)
    assert.ok(run.trace.every(row => catalogue.some(point => candidateEncodingKey(point) === row.candidateKey)))
    if (run.best) assert.ok(run.best.outputBytes / run.best.sampledDurationSeconds <= 100)
  }
})

test('capture replay binds source, exact recorded observations and a sparse fixed catalogue', async () => {
  const catalogue = [20, 21, 22].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
  const row = { ...catalogue[1], outputBytes: 90, sampledDurationSeconds: 1, encodingDurationMs: 5,
    probeWallMs: 10, vmafMean: 97, vmafP5: 96, cambiMean: 1,
    grainDiagnostics: [{ sampleIndex: 0, source: { status: 'unavailable', reason: 'unsupported-filter' }, acceptanceEvaluated: false }] }
  // Synthetic protocol fixture: this tests binding, not media measurement.
  const binding = { sourceIdentity: { sha256: 'a'.repeat(64), bytes: '12345' }, measurementScope: 'b'.repeat(64) }
  const report = { ...binding, evidenceKind: 'local-file-sample', runtimeMeasured: true,
    executionMode: 'isolated-search', benchmarkCaptureMetric: 'v1', benchmarkCapture: catalogue,
    measurements: [row], qualityProfile: 'balanced', maximumOutputBytesPerSecond: 100 }
  const events = [{ ...binding, event: 'search-start' },
    { event: 'probe-result', phase: 'tuning', point: catalogue[1], scores: [row], probeWallMs: 10 }]
  const budget = { probeLimit: 3, encodeBudgetMs: 30, costBasis: 'probe-wall', solverKinds: ['lexicographic'] }
  const result = await replayOptimStreamCapture(report, events, budget)
  assert.equal(result.sourceBinding, 'exact')
  assert.equal(result.oracleScope, 'recorded-points-only')
  assert.equal(result.recordedCount, 1)
  assert.equal(result.strategies.lexicographic.stop, 'missing-measurement')
  assert.equal(result.replayComplete, false)
  await assert.rejects(replayOptimStreamCapture({ ...report, measurementScope: 'c'.repeat(64) }, events, budget), /source-bound/)
  await assert.rejects(replayOptimStreamCapture({ ...report, measurements: [{ ...row, outputBytes: 91 }] }, events, budget), /disagree/)
  await assert.rejects(replayOptimStreamCapture(report, [...events, events[1]], budget), /Duplicate or mismatched/)
  await assert.rejects(replayOptimStreamCapture({ ...report, executionMode: 'throughput-capture' }, events, budget), /isolated v1/)
  await assert.rejects(replayOptimStreamCapture({ ...report, measurements: [{ ...row, grainDiagnostics: [] }] }, events, budget), /disagree/)
  const bound = { ...catalogue[0], reason: 'sampled-projection-proven-no-savings', prefixOutputBytes: 101,
    plannedSampleDurationSeconds: 1, maximumSampleOutputBytesPerSecond: 100, encodedWindows: 1, scoredWindows: 0 }
  const boundEvents = [...events, { event: 'probe-result', phase: 'tuning', point: catalogue[0], scores: [], savingsRejections: [bound], probeWallMs: 7 }]
  const boundReport = { ...report, sampledSavingsRejections: [bound] }
  const withBound = await replayOptimStreamCapture(boundReport, boundEvents, budget)
  assert.equal(withBound.censoredCount, 1)
  await assert.rejects(replayOptimStreamCapture({ ...boundReport, sampledSavingsRejections: [{ ...bound, prefixOutputBytes: 102 }] }, boundEvents, budget), /disagree/)
  const onlyBound = await replayOptimStreamCapture({ ...boundReport, benchmarkCapture: [catalogue[0]], measurements: [] }, [events[0], boundEvents[2]], budget)
  assert.equal(onlyBound.strategies.lexicographic.trace[0].outcome, 'size-censored')
  assert.equal(onlyBound.strategies.lexicographic.encodeMs, 7)
  assert.equal(onlyBound.strategies.lexicographic.best, undefined)
  assert.equal(onlyBound.oracleScope, 'entire-pinned-catalogue')
  assert.equal(onlyBound.qualityAcceptanceEvaluated, false)
  const unknownEncodeCost = await replayOptimStreamCapture({ ...boundReport, benchmarkCapture: [catalogue[0]], measurements: [] }, [events[0], boundEvents[2]], { ...budget, costBasis: 'encode' })
  assert.equal(unknownEncodeCost.strategies.lexicographic.stop, 'missing-encode-time')
  assert.equal(unknownEncodeCost.replayComplete, false)
  const structural = { ...row, metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100,
    qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' },
    grainDiagnostics: [{ sampleIndex: 0, acceptanceEvaluated: false, source: { status: 'measured', signalledFrames: 12,
      sourceRemoved: { frames: 12, bitDepth: 8, normalizedRms: { y: 0.02, u: 0.01, v: 0.01 } } },
      structural: { frames: 12, vmafMean: 99, vmafP5: 98, cambiMean: 1 } }] }
  const structuralRun = await replayOptimStreamCapture({ ...report, benchmarkCapture: [catalogue[1]], measurements: [structural] },
    [events[0], { ...events[1], scores: [structural] }], budget)
  assert.deepEqual(structuralRun.bestKnown.grainDiagnostics, structural.grainDiagnostics)
  assert.equal(structuralRun.qualityAcceptanceEvaluated, false)
})

test('capture replay accepts compact schema-2 probe evidence', async () => {
  const point = { encoder: 'x265', preset: 'medium', quality: 20 }
  const row = { ...point, outputBytes: 90, sampledDurationSeconds: 1, encodingDurationMs: 5,
    probeWallMs: 10, vmafMean: 97, vmafP5: 96, cambiMean: 1, metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100,
      qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } }
  const binding = { sourceIdentity: { sha256: 'd'.repeat(64), bytes: '12345' }, measurementScope: 'e'.repeat(64) }
  const report = { ...binding, evidenceKind: 'local-file-sample', runtimeMeasured: true, executionMode: 'isolated-search',
    benchmarkCaptureMetric: 'v1', benchmarkCapture: [point], measurements: [{ ...row,
      grainDiagnostics: [{ sampleIndex: 0, source: { status: 'unavailable', reason: 'unsupported-filter' }, acceptanceEvaluated: false }] }],
    qualityProfile: 'balanced', maximumOutputBytesPerSecond: 100 }
  const events = [{ ...binding, event: 'search-start', traceSchema: 2 },
    { event: 'probe-result', traceSchema: 2, phase: 'tuning', point, scores: [row], probeWallMs: 10 }]
  const result = await replayOptimStreamCapture(report, events, { probeLimit: 1, encodeBudgetMs: 30, costBasis: 'probe-wall', solverKinds: ['lexicographic'] })
  assert.equal(result.recordedCount, 1)
  assert.equal(result.sourceBinding, 'exact')
})

test('OS benchmark replays the production first probe and keeps current-model results observational', async () => {
  const catalogue = [10, 11, 20, 30].map(quality => ({
    encoder: 'nvenc_h265', gpuId: 'fixture', preset: 'p7', quality,
    measuredBitDepth: quality === 30 ? 10 : 8, measuredEncoderControl: 'spatial-aq-on',
  }))
  const metricBasis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }
  // Keep the distance geometry identical to the live regression for the first three points.
  const measurements = catalogue.map(point => ({ ...point, metricBasis, outputBytes: 50,
    sampledDurationSeconds: 1, encodingDurationMs: 10, probeWallMs: 12, vmafMean: 97, vmafP5: 96, cambiMean: 1, incompleteMeasurement: false }))
  const result = await replayOptimStreamBenchmark({ catalogue, measurements, qualityProfile: 'balanced',
    maximumOutputBytesPerSecond: 100, probeLimit: 1, encodeBudgetMs: 100, costBasis: 'probe-wall' })
  assert.equal(result.optimStream.trace[0].quality, 20)
  assert.equal(result.qualityAcceptanceEvaluated, false)
  assert.equal(result.optimStream.trace[0].feasible, undefined)
  assert.equal(result.optimStream.best.metricBasis.model, metricBasis.model)
})

test('quality-first replay reports a better candidate at the same capped probe count', async () => {
  const result = await loadFixtureResult()
  assert.equal(result.evidenceKind, 'synthetic-fixture')
  assert.equal(result.runtimeMeasured, false)
  assert.equal(result.calibrationPriors, 1)
  assert.equal(result.baseline.decision, 'qualified-in-replay')
  assert.equal(result.calibrated.decision, 'qualified-in-replay')
  assert.deepEqual(result.baseline.sequence.map(point => point.quality), [18, 30, 24, 27, 25])
  assert.deepEqual(result.calibrated.sequence.map(point => point.quality), [24, 30, 27, 25, 1])
  assert.deepEqual(result.comparison, { candidateCountChange: 0, sameSelectedCandidate: false })
  assert.equal(result.baseline.selected.quality, 18)
  assert.equal(result.calibrated.selected.quality, 1)
  assert.ok(result.calibrated.selected.vmafP5 > result.baseline.selected.vmafP5)
})

const hardware = { encoder: 'nvenc_h265', gpuId: 'fixture-hardware' }
const measurement = (quality, other = {}) => ({
  ...hardware, preset: 'p6', quality, outputBytes: 22000, sampledDurationSeconds: 30,
  vmafMean: 98, vmafP5: 95, cambiMean: 2, incompleteMeasurement: false, playbackBlockers: [], ...other,
})
const input = async measurements => ({
  ...(await loadFixtureResult()).policy, evidenceKind: 'synthetic-fixture', scopeKey: 'fixture-scope', measuredAt: '2026-12-03T00:00:00Z',
  targetCodec: 'hevc', qualityProfile: 'balanced', maximumOutputBytesPerSecond: 1000,
  hardwareDevices: [hardware], calibrationEvidence: [], measurements,
})

test('a missing requested observation stops the arm instead of implicitly dropping work', async () => {
  const result = await replayOptimizationEvidence(await input([measurement(18)]))
  assert.equal(result.baseline.decision, 'missing-replay-evidence')
  assert.equal(result.baseline.missing.quality, 30)
  assert.equal(result.calibrated.decision, 'missing-replay-evidence')
  assert.equal(result.comparison, null)
})

test('canonical playback and positive savings gates still reject nonqualifying outputs', async () => {
  const values = Array.from({ length: 30 }, (_, index) => index + 1)
  const blocked = await replayOptimizationEvidence(await input(values.map(quality =>
    measurement(quality, { playbackBlockers: ['fixture: incompatible playback'] }))))
  assert.equal(blocked.baseline.decision, 'incompatible')
  const tooLarge = await replayOptimizationEvidence(await input(values.map(quality => measurement(quality, { outputBytes: 30001 }))))
  assert.equal(tooLarge.baseline.decision, 'no_positive_savings')
})

test('old or duplicate evidence is rejected rather than silently reused', async () => {
  await assert.rejects(async () => replayOptimizationEvidence({ ...await input([measurement(18)]), searchVersion: 0 }), /versions do not match/)
  await assert.rejects(async () => replayOptimizationEvidence(await input([measurement(18), measurement(18)])), /Duplicate measurement candidate identity/)
})

const allEncoderDevices = [
  { encoder: 'x265', preset: 'slow', seed: 22, low: 18, high: 26 },
  { encoder: 'nvenc_h265', gpuId: 'nvidia', preset: 'p6', seed: 18, low: 1, high: 30 },
  { encoder: 'qsv_h265', gpuId: 'intel', preset: 'slow', seed: 14, low: 6, high: 26 },
  { encoder: 'hevc_amf', gpuId: 'amd', preset: 'balanced', seed: 24, low: 18, high: 30 },
]
const snapshotInput = async () => {
  const { hardwareDevices: _, ...evidence } = await input([])
  return {
    ...evidence,
    capabilitySnapshot: {
      gpus: [
        { id: 'nvidia', vendor: 'NVIDIA' }, { id: 'intel', vendor: 'Intel' },
        { id: 'amd', vendor: 'AMD' }, { id: 'apple', vendor: 'Apple' }, { id: 'untested', vendor: 'NVIDIA' },
      ],
      deviceEncoders: {
        software: ['x265'], nvidia: ['nvenc_h265'], intel: ['qsv_h265'], amd: ['hevc_amf'], apple: ['vt_h265'],
        untested: ['nvenc_av1'],
      },
    },
    measurements: allEncoderDevices.flatMap(({ seed, low, high, ...device }, index) =>
      Array.from({ length: high - low + 1 }, (_, offset) => {
        const quality = low + offset
        const extra = quality === seed ? 0 : 1000
        return measurement(quality, { gpuId: undefined, ...device,
          outputBytes: 23000 - index * 1500 + extra, encodingDurationMs: 500 + index * 800 + extra })
      })),
  }
}

test('all eligible hardware and software seed before any refinement; no raw quality comparison', async () => {
  const result = await replayOptimizationEvidence(await snapshotInput())
  assert.equal(result.mode, 'all-eligible-encoders-replay')
  assert.equal(result.runtimeMeasured, false)
  assert.deepEqual(result.eligibleDevices.map(row => row.encoder), allEncoderDevices.map(row => row.encoder))
  assert.deepEqual(result.baseline.sequence.slice(0, 4).map(row => row.quality), [22, 18, 14, 24])
  assert.equal(result.baseline.eligibleFamilies, 4)
  assert.equal(result.baseline.sampledFamilies, 4)
  assert.equal(result.baseline.sequence.length, 20)
  assert.equal(result.baseline.selected.encoder, 'hevc_amf')
  assert.deepEqual(result.baseline.measuredFrontier.map(row => row.encoder), allEncoderDevices.map(row => row.encoder).reverse())
})

test('missing timings leave the timed frontier unknown but do not invent a work estimate', async () => {
  const evidence = await snapshotInput()
  delete evidence.measurements.find(row => row.encoder === 'x265' && row.quality === 22).encodingDurationMs
  const result = await replayOptimizationEvidence(evidence)
  assert.equal(result.baseline.decision, 'qualified-in-replay')
  assert.equal(result.baseline.evidenceEncodingMs, null)
  assert.equal(result.baseline.measuredFrontier, null)
})


const sameFamilyBenchmark = (observations, dense = false) => replaySingleFamilyBenchmark({
  observations, dense, preset: 'medium', qualityProfile: 'transparent', maximumOutputBytesPerSecond: 1000,
})
const cpuPoint = (quality, other = {}) => measurement(quality, {
  encoder: 'x265', gpuId: undefined, preset: 'medium', encodingDurationMs: 100 + quality, ...other,
})

const denseCpuFixture = point => Array.from({ length: 9 }, (_, offset) => point(18 + offset))

test('same-family binary and adaptive references use pinned observations and canonical gates', async () => {
  const result = await sameFamilyBenchmark(denseCpuFixture(quality => cpuPoint(quality, {
    outputBytes: quality === 22 ? 24000 : quality === 26 ? 22000 : 26000,
    encodingDurationMs: quality < 22 ? 145 : 100 + quality,
    playbackBlockers: quality === 18 ? ['fixture playback failure'] : [],
  })), true)
  assert.deepEqual(result.exhaustive.sequence, [18, 19, 20, 21, 22, 23, 24, 25, 26])
  assert.deepEqual(result.fixedBinary.sequence, [22, 24, 25, 26])
  assert.deepEqual(result.adaptive.sequence, [22, 26, 18, 20, 24])
  assert.deepEqual(result.comparison, { binaryMatchesDense: true, adaptiveMatchesDense: true })
  assert.equal(result.exhaustive.selected.quality, 26)
  assert.deepEqual(result.observedFrontier.map(point => point.quality), [26, 22])
  assert.equal(result.fixedBinary.observedEncodeMs, 497)
})

test('equal scores do not fill unmeasured gaps or establish a complete dense baseline', async () => {
  const result = await sameFamilyBenchmark([cpuPoint(22), cpuPoint(26)])
  assert.equal(result.fixedBinary.selected.quality, 22)
  assert.equal(result.exhaustive.decision, 'missing-catalogue-evidence')
  assert.equal(result.exhaustive.missing[0].quality, 18)
  assert.equal(result.comparison, null)
  assert.equal(result.observedFrontier.some(point => point.quality === 18), false)
  assert.equal(result.exploratoryBudgetComparison, null)
})

test('a production midpoint not in the pinned catalogue triggers explicit abstention', async () => {
  const result = await sameFamilyBenchmark([
    cpuPoint(18), cpuPoint(22), cpuPoint(26, { vmafMean: 93, vmafP5: 89 }),
  ])
  assert.equal(result.exhaustive.decision, 'qualified-in-sampled-evidence')
  assert.equal(result.adaptive.decision, 'missing-catalogue-evidence')
  assert.equal(result.adaptive.missing[0].quality, 24)
  assert.equal(result.comparison, null)
})


test('dense plateau fixture finds an ignored endpoint and a cheaper interior point within five probes', async () => {
  for (const wanted of [18, 20]) {
    const result = await sameFamilyBenchmark(denseCpuFixture(quality => cpuPoint(quality, {
      vmafMean: 98, vmafP5: 95, cambiMean: 2,
      outputBytes: quality === wanted ? 18000 : 22000,
      encodingDurationMs: quality === wanted ? 100 : 150,
    })), true)
    assert.deepEqual(result.fixedBinary.sequence, [22, 24, 25, 26])
    assert.deepEqual(result.adaptive.sequence, [22, 26, 18, 20, 24])
    assert.equal(result.adaptive.selected.quality, wanted)
    assert.equal(result.exhaustive.selected.quality, wanted)
    assert.deepEqual(result.observedFrontier.map(point => point.quality), [wanted])
    assert.deepEqual(result.comparison, { binaryMatchesDense: false, adaptiveMatchesDense: true })
    const { reduced, current } = result.exploratoryBudgetComparison
    assert.deepEqual(reduced.sequence, [22, 26, 18])
    assert.equal(reduced.matchesDense, wanted === 18)
    assert.deepEqual(reduced.unseenNonDominated, wanted === 18 ? [] : [20])
    assert.equal(current.matchesDense, true)
    assert.deepEqual(current.unseenNonDominated, [])
    assert.ok(reduced.observedEncodeMs < current.observedEncodeMs)
    assert.deepEqual(result.responseAdaptiveComparison.experimental.sequence, current.sequence)
  }
})

test('response-adaptive scout tests one improving neighborhood without calling the search complete', async () => {
  const result = await sameFamilyBenchmark(denseCpuFixture(quality => cpuPoint(quality, {
    vmafMean: 100 - (quality - 18) * 0.2, vmafP5: 98 - (quality - 18) * 0.2,
    outputBytes: quality === 25 ? 18000 : 28000 - (quality - 18) * 900,
    encodingDurationMs: quality === 25 ? 165 : 125,
  })), true)
  const { experimental, current } = result.responseAdaptiveComparison
  assert.deepEqual(experimental.sequence, [22, 26, 18, 25, 20])
  assert.deepEqual(current.sequence, [22, 26, 18, 20, 24])
  assert.equal(experimental.selected.quality, 18)
  assert.equal(experimental.matchesDense, true)
  assert.equal(current.matchesDense, true)
  assert.equal(experimental.horizonComplete, false)
  assert.equal(experimental.stop, 'candidate-budget-incomplete')
  assert.equal(experimental.observedEncodeMs - current.observedEncodeMs, 40)
})


function runStandalone(args, options = {}) {
  return spawnSync(process.execPath, [path.resolve(import.meta.dirname, 'optimization-replay.mjs'), ...args], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 45_000, killSignal: 'SIGKILL', ...options,
  })
}

test('standalone CLI separates invalid input, successful replay, and incomplete replay', () => {
  const unknown = runStandalone(['--bogus'])
  assert.equal(unknown.status, 1)
  assert.equal(unknown.stdout, '')
  assert.match(unknown.stderr, /--help/)
  const malformed = runStandalone(['--evidence', '-'], { input: '{bad' })
  assert.equal(malformed.status, 1)
  assert.equal(malformed.stdout, '')
  assert.ok(malformed.stderr.trim())
  const fixture = runStandalone(['--fixture-input'])
  assert.equal(fixture.status, 0)
  const full = runStandalone(['--evidence', '-'], { input: fixture.stdout })
  assert.equal(full.status, 0)
  assert.equal(full.stderr, '')
  assert.equal(JSON.parse(full.stdout).runtimeMeasured, false)
  const evidence = JSON.parse(fixture.stdout)
  evidence.measurements = evidence.measurements.slice(0, 1)
  const sparse = runStandalone(['--evidence', '-'], { input: JSON.stringify(evidence) })
  assert.equal(sparse.status, 2)
  assert.equal(sparse.stderr, '')
  assert.equal(JSON.parse(sparse.stdout).baseline.decision, 'missing-replay-evidence')
})

test('versioned OptimStream requests reject incompatible contracts before running media work', () => {
  const version = runStandalone(['--version'])
  assert.equal(version.status, 0)
  assert.deepEqual(JSON.parse(version.stdout), { name: 'OptimStream', protocolVersion: 1 })
  const request = { protocolVersion: 1, sourcePath: path.resolve('missing.mkv') }
  for (const bad of [
    { ...request, protocolVersion: 2 },
    { ...request, unexpected: true },
    { ...request, ffmpegPath: path.resolve('ffmpeg') },
    { ...request, outputPath: path.resolve('output.mkv'), videoRateCeiling: 100 },
    { ...request, targetCodec: 'h264' },
    { ...request, qualityProfile: 'unknown' },
  ]) {
    const result = runStandalone(['--request', '-'], { input: JSON.stringify(bad) })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.trim())
  }
})

test('standalone help does not require a switch to explore encoder controls', () => {
  const result = runStandalone(['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /--(?:explore-controls|software|codec|solver)\b/)
  assert.match(result.stdout, /--noise-diagnostics/)
  assert.match(result.stdout, /--assess-grain/)
  assert.match(result.stdout, /--assess-output/)
})

test('experiment manifests reject unknown components, unbounded search and output publication', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'optimstream-experiment-'))
  const input = path.join(temp, 'input.mkv'), manifest = path.join(temp, 'experiment.json')
  try {
    writeFileSync(manifest, JSON.stringify({ sampling: 'equal-gap', unexpected: true }))
    const malformed = runStandalone(['--measure-file', input, '--experiment', manifest, '--timeout-seconds', '10'])
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /unexpected/)
    writeFileSync(manifest, JSON.stringify({ sampling: 'equal-gap' }))
    const unbounded = runStandalone(['--measure-file', input, '--experiment', manifest])
    assert.equal(unbounded.status, 1)
    assert.match(unbounded.stderr, /requires bounded measurement-only search/)
    const publish = runStandalone(['--measure-file', input, '--experiment', manifest, '--timeout-seconds', '10',
      '--encode-to', path.join(temp, 'output.mkv')])
    assert.equal(publish.status, 1)
    assert.match(publish.stderr, /requires bounded measurement-only search/)
    assert.equal(existsSync(path.join(temp, 'output.mkv')), false)
    writeFileSync(manifest, JSON.stringify({ sampling: 'native', solverKind: 'lexicographic' }))
    const conflict = runStandalone(['--measure-file', input, '--experiment', manifest, '--timeout-seconds', '10'])
    assert.equal(conflict.status, 1)
    assert.match(conflict.stderr, /solverKind/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('standalone rejects an unexpected source digest before media probing', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'totality-source-guard-'))
  const input = path.join(temp, 'input.mkv')
  try {
    writeFileSync(input, 'abc124')
    const expected = '6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090'
    const result = runStandalone(['--measure-file', input, '--expected-source-sha256', expected.toUpperCase(), '--trace-search'])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Source SHA-256 mismatch: expected/)
    assert.doesNotMatch(result.stderr, /"event":"search-start"/)
    assert.equal(readFileSync(input, 'utf8'), 'abc124')
    const malformed = runStandalone(['--measure-file', input, '--expected-source-sha256', 'invalid'])
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /requires a SHA-256 hex digest/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('standalone adaptive search rejects caller-supplied encoding coordinates before media access', () => {
  for (const flags of [[], ['--encode-to', 'unused.mkv']]) {
    const result = runStandalone(['--measure-file', 'nonexistent.mkv', '--first-probe', 'coordinate.json', ...flags])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Unknown or repeated measurement option/)
  }
})

test('standalone --encode-to does not overwrite an existing path even before probing', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'totality-output-guard-'))
  const input = path.join(temp, 'input.mkv'), output = path.join(temp, 'existing.mkv')
  try {
    writeFileSync(input, 'only testing path admission')
    writeFileSync(output, 'keep this output intact')
    const result = runStandalone(['--measure-file', input, '--encode-to', output])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /refusing to overwrite/)
    assert.equal(readFileSync(output, 'utf8'), 'keep this output intact')
    assert.deepEqual(readdirSync(temp).sort(), ['existing.mkv', 'input.mkv'])
  } finally {
    rmSync(input, { force: true })
    rmSync(output, { force: true })
    rmdirSync(temp)
  }
})


test('standalone missing FFmpeg reports a dependency error and cleans up', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'totality-cli-test-'))
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|temp|tmp|tmpdir)$/i.test(key)))
    const result = runStandalone(['--measure-synthetic'], { env: { ...env, PATH: '', TEMP: temp, TMP: temp, TMPDIR: temp } })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /spawn ffmpeg ENOENT/i)
    assert.deepEqual(readdirSync(temp), [])
  } finally {
    rmdirSync(temp)
  }
})

test('real stand-alone FFmpeg switches fixture and removes generated artifacts', {
  skip: process.env.TOTALITY_FFMPEG_SMOKE !== '1' && 'set TOTALITY_FFMPEG_SMOKE=1 for the CPU-only real FFmpeg smoke',
}, () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'totality-cli-test-'))
  try {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(temp|tmp|tmpdir)$/i.test(key))), TEMP: temp, TMP: temp, TMPDIR: temp }
    const simple = runStandalone(['--measure-synthetic'], { env })
    const mixed = runStandalone(['--measure-mixed'], { env })
    assert.equal(simple.status, 0, simple.stderr)
    assert.equal(mixed.status, 0, mixed.stderr)
    const simpleResult = JSON.parse(simple.stdout)
    const mixedResult = JSON.parse(mixed.stdout)
    assert.equal(simpleResult.syntheticCase, 'simple')
    assert.equal(mixedResult.syntheticCase, 'mixed')
    assert.deepEqual(simpleResult.online.sequence, simpleResult.adaptive.sequence)
    assert.equal(simpleResult.online.sameSelectedCandidate, true)
    assert.equal(simpleResult.online.matchesDenseSampleMetrics, true)
    assert.equal(simpleResult.online.matchesReplayTrace, true)
    assert.equal(simpleResult.online.windows.length, 10)
    assert.deepEqual(simpleResult.pinnedQualities, [18, 19, 20, 21, 22, 23, 24, 25, 26])
    assert.deepEqual(mixedResult.pinnedQualities, [18, 19, 20, 21, 22, 23, 24, 25, 26])
    for (const result of [simpleResult, mixedResult]) {
      assert.equal(result.hardwareMeasured, false)
      assert.equal(result.runtimeMeasured, true)
      assert.match(result.measurementFingerprint, /^[a-f0-9]{64}$/)
      assert.match(result.samplePlan.sourceSha256, /^[a-f0-9]{64}$/)
      assert.deepEqual(result.samplePlan.startsSeconds, [0.5, 2.5])
      const { adaptive, exhaustive } = result
      assert.ok(adaptive.selected && exhaustive.selected)
      const sameWinner = adaptive.selected.quality === exhaustive.selected.quality
      assert.equal(result.comparison.adaptiveMatchesDense, sameWinner)
      // A balanced knee can favor size over raw P5 when the frontier expands.
      assert.deepEqual(exhaustive.sequence, result.pinnedQualities)
      assert.ok(adaptive.sequence.every(quality => exhaustive.sequence.includes(quality)))
      assert.ok(adaptive.sequence.includes(adaptive.selected.quality))
      assert.ok(result.observedFrontier.some(row =>
        candidateEncodingKey(row) === candidateEncodingKey(exhaustive.selected)))
      if (sameWinner) assert.deepEqual(adaptive.selected, exhaustive.selected)
    }
    assert.deepEqual(readdirSync(temp), [])
  } finally {
    rmdirSync(temp)
  }
})

test('public file CLI scans and samples its explicit input without writing media; folder reports skips and failure', {
  skip: process.env.TOTALITY_FFMPEG_SMOKE !== '1' && 'set TOTALITY_FFMPEG_SMOKE=1 for the real FFmpeg smoke',
}, async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'totality-cli-test-'))
  const fixture = path.join(temp, 'a sample.mkv'), bad = path.join(temp, 'z unreadable.mkv')
  const good2 = path.join(temp, 'b clip.mkv')
  const skipFile = path.join(temp, 'readme.txt')
  const nested = path.join(temp, 'nested')
  try {
    const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=4,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '2', '-c:v', 'ffv1', '-threads', '1', fixture], { encoding: 'utf8', timeout: 30000 })
    assert.equal(generated.status, 0, generated.stderr)
    const second = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'smptebars=size=320x240:rate=4,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '2', '-c:v', 'ffv1', '-threads', '1', good2], { encoding: 'utf8', timeout: 30000 })
    assert.equal(second.status, 0, second.stderr)
    const original = readFileSync(fixture)
    writeFileSync(bad, 'not a movie')
    writeFileSync(skipFile, 'ignored')
    mkdirSync(nested)
    const timeout = 90_000
    const isolatedHome = directory => ({ APPDATA: directory, HOME: directory, XDG_CONFIG_HOME: directory })
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(temp|tmp|tmpdir|appdata|home|xdg_config_home)$/i.test(key))),
      ...isolatedHome(nested), TEMP: temp, TMP: temp, TMPDIR: temp, TOTALITY_USER_DATA_DIR: nested }
    const expected = await hashOptimStreamSourceIdentity(fixture)
    const file = runStandalone(['--measure-file', fixture, '--expected-source-sha256', expected.sha256, '--timeout-seconds', '10', '--trace-search'], { env, timeout })
    assert.ok([0, 2].includes(file.status), file.stderr)
    const measured = JSON.parse(file.stdout)
    assert.equal(measured.evidenceKind, 'local-file-sample')
    assert.equal(measured.encoderPolicy, 'automatic')
    assert.deepEqual(measured.targetCodecs.toSorted(), ['av1', 'hevc'])
    assert.equal(measured.hardwareMeasured, measured.measurements.some(row => row.gpuId !== undefined))
    assert.equal(Object.hasOwn(measured, 'sourceNoise'), false)
    assert.ok(['observed-no-qualification', 'insufficient-validation', 'search-incomplete-no-sample-qualifier'].includes(measured.decision))
    assert.equal(measured.scoringEvidence.model, 'vmaf_v1.0.16_3d0h')
    assert.equal(measured.qualityAcceptance.evaluated, false)
    assert.equal(measured.selected, undefined)
    assert.ok(measured.observationChart.length > 0)
    assert.ok(Array.isArray(measured.observedFrontier))
    assert.deepEqual(measured.samplePlan.samplePositions, [0.1, 0.5, 0.9])
    assert.match(measured.playbackScope, /no device/)
    const trace = file.stderr.split(/\r?\n/).filter(line => line.startsWith('{"trace":"optimstream"')).map(line => JSON.parse(line))
    assert.equal(trace[0].event, 'preflight')
    const start = trace.find(row => row.event === 'search-start')
    assert.equal(start.model, measured.scoringEvidence.model)
    // Alternative depths belong to the catalogue; the solver chooses when to probe them.
    const depths = start.families.map(({ key }) => JSON.parse(key)).filter(family => family[0] === 'x265').map(family => family[3])
    assert.deepEqual([...new Set(depths)].sort((a, b) => a - b), [8, 10])
    const controls = trace.filter(row => row.event === 'control-preflight')
    const traceFields = new Set(['trace', 'event', 'file', 'elapsedMs'])
    const observedControls = controls.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !traceFields.has(key))))
    assert.deepEqual(observedControls, measured.controlPreflight)
    const choices = trace.filter(row => row.event === 'search-choice')
    assert.equal(choices[0].reason, 'objective-coverage')
    // A bounded native run need not dispatch a refinement on every machine.
    // Require decision evidence for the probes it actually dispatched.
    const probes = trace.filter(row => row.event === 'probe-start')
    assert.ok(probes.length > 0)
    for (const probe of probes) {
      const choice = trace.slice(0, trace.indexOf(probe)).findLast(row =>
        row.event === 'search-choice' && row.point &&
        candidateEncodingKey(row.point) === candidateEncodingKey(probe.point))
      assert.ok(choice, 'Each dispatched probe must have an earlier choice receipt')
      assert.ok(Number.isFinite(choice.remainingMs))
      if (choice.reason === 'objective-improvement') assert.ok(Number.isFinite(choice.priority))
    }
    const preparations = trace.filter(row => row.event === 'source-preparation' && row.phase === 'tuning')
    assert.equal(preparations.length, 1)
    assert.match(preparations[0].identity, /^[a-f0-9]{64}$/)
    assert.equal(preparations[0].samples, measured.samplePlan.samplePositions.length)
    const scores = trace.filter(row => row.event === 'sample-scores')
    assert.ok(scores.length > 0)
    assert.ok(scores.every(row => row.frames > 0 && Number.isFinite(row.vmafMean) && Number.isFinite(row.vmafP5) && Number.isFinite(row.cambiMean)))
    assert.ok(trace.findIndex(row => row.event === 'sample-scores') < trace.findIndex(row => row.event === 'probe-result'))
    const complete = trace.flatMap(row => row.event === 'probe-result' && row.phase === 'tuning' ? row.scores : [])
    assert.deepEqual(complete, measured.measurements)
    const stop = trace.find(row => row.event === 'search-stop')
    assert.ok(stop?.reason && stop.stopping?.reason, 'A bounded run must explain why it stopped')
    assert.equal(stop.reason, measured.catalogueCoverage.stop)
    assert.equal(stop.attempted, measured.catalogueCoverage.attempted)
    assert.equal(stop.attempted, probes.length)
    assert.equal(trace.at(-1).decision, measured.decision)
    assert.ok(!file.stderr.includes(temp))
    const folder = runStandalone(['--measure-folder', temp, '--timeout-seconds', '8'], { env, timeout })
    assert.equal(folder.status, 2, folder.stderr)
    assert.ok(!folder.stderr.includes('{"trace":"optimstream"'))
    const summary = JSON.parse(folder.stdout)
    assert.equal(summary.hardwareCapabilityQueries, 1)
    const snapshots = summary.results.filter(row => row.status === 'measured').map(row => row.result.hardwareSnapshotFingerprint)
    assert.equal(snapshots.length, 2)
    assert.equal(snapshots[0], snapshots[1])
    assert.deepEqual(summary.results.map(row => [row.name, row.status]), [
      ['a sample.mkv', 'measured'], ['b clip.mkv', 'measured'], ['nested', 'skipped'], ['readme.txt', 'skipped'], ['z unreadable.mkv', 'failed'],
    ])
    // Durable observations are rooted in the canonical home, not the execution profile override.
    // A regular file blocking that root must fail before a new search.
    const withoutCache = runStandalone(['--measure-file', fixture, '--timeout-seconds', '3'],
      { env: { ...env, ...isolatedHome(bad) }, timeout })
    assert.equal(withoutCache.status, 1)
    assert.match(withoutCache.stderr, /Could not read OptimStream observations/)
    assert.equal(withoutCache.stdout.trim(), '')
    assert.deepEqual(readFileSync(fixture), original)
    assert.deepEqual(readdirSync(temp).sort(), ['a sample.mkv', 'b clip.mkv', 'nested', 'readme.txt', 'z unreadable.mkv'])
  } finally {
    for (const file of [fixture, good2, bad, skipFile]) rmSync(file, { force: true })
    rmSync(nested, { recursive: true, force: true })
    rmdirSync(temp)
  }
})

test('OptimStream replay counts recorded probe wall time and preserves playback blockers', async () => {
  const point = quality => ({ encoder: 'x265', preset: 'medium', quality })
  const row = (quality, playbackBlockers = []) => ({
    ...point(quality), outputBytes: 100 - quality, sampledDurationSeconds: 1,
    encodingDurationMs: 1, probeWallMs: 11, vmafMean: 97, vmafP5: 96, cambiMean: 1, playbackBlockers,
  })
  const base = { catalogue: [18, 19, 20].map(point), measurements: [row(18), row(19, ['decode failed']), row(20)],
    qualityProfile: 'balanced', maximumOutputBytesPerSecond: 200, probeLimit: 3, encodeBudgetMs: 11, costBasis: 'probe-wall' }
  const result = await replayOptimStreamBenchmark(base)
  assert.equal(result.optimStream.stop, 'recorded-probe-wall-budget')
  assert.equal(result.optimStream.trace[0].quality, 19)
  assert.equal(result.optimStream.trace[0].encodeMs, 11)
  assert.equal(result.optimStream.best, undefined)
  assert.equal(result.bestKnown.quality, 20)
  const untimed = row(19)
  delete untimed.probeWallMs
  const missing = await replayOptimStreamBenchmark({ ...base, measurements: [row(18), untimed, row(20)] })
  assert.equal(missing.optimStream.stop, 'missing-probe-wall-time')
})

test('sample projection prefix proof matches the inclusive source-size ceiling, including variable durations', () => {
  // Research reference only. Its row is exactly MeasuredCandidateSample's
  // sampleIndex/outputBytes, with total duration from the reference windows.
  function prefixProjection(windows, rows, cap) {
    if (!Array.isArray(windows) || windows.length === 0 ||
        !windows.every(duration => Number.isFinite(duration) && duration > 0) ||
        !Number.isFinite(cap) || cap <= 0) return 'unknown'
    const duration = windows.reduce((sum, seconds) => sum + seconds, 0)
    if (!Number.isFinite(duration)) return 'unknown'
    const indices = new Set()
    let bytes = 0
    for (const { sampleIndex, outputBytes } of rows) {
      if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0 || sampleIndex >= windows.length ||
          indices.has(sampleIndex) || !Number.isSafeInteger(outputBytes) || outputBytes < 0) return 'unknown'
      indices.add(sampleIndex)
      bytes += outputBytes
      if (!Number.isSafeInteger(bytes)) return 'unknown'
    }
    if (rows.length === 0) return 'unknown'
    // Keep float operation and comparator identical to production's
    // final gate; do not round the equivalent cap-times-duration product.
    if (bytes / duration > cap) return 'over-size-ceiling'
    return indices.size === windows.length ? 'sample-projection-passes' : 'unknown'
  }
  const row = (sampleIndex, outputBytes) => ({ sampleIndex, outputBytes })
  const durations = [0.5, 1.5, 2]
  assert.equal(prefixProjection(durations, [row(0, 9)], 2), 'over-size-ceiling')
  assert.equal(prefixProjection(durations, [row(0, 7)], 2), 'unknown')
  assert.equal(prefixProjection(durations, [row(0, 8), row(1, 0), row(2, 0)], 2), 'sample-projection-passes')
  for (const bad of [-1, Infinity, NaN, undefined, 1.5]) {
    assert.equal(prefixProjection(durations, [row(0, bad)], 2), 'unknown')
  }
  assert.equal(prefixProjection(durations, [row(0, 8), row(0, 8)], 2), 'unknown')
  assert.equal(prefixProjection([1, undefined], [row(0, 8)], 2), 'unknown')
  assert.equal(prefixProjection(durations, [row(0, 8)], undefined), 'unknown')
  assert.equal(prefixProjection(durations, [], 2), 'unknown')

  // Exhaustively check the invariant against every completion in the finite
  // test grid and every permutation of the observed window order.
  const orderings = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  for (let a = 0; a <= 4; a++) for (let b = 0; b <= 4; b++) for (let c = 0; c <= 4; c++) {
    const bytes = [a, b, c]
    for (const cap of [0.75, 1.25, 2]) {
      const passes = (a + b + c) / 4 <= cap
      for (const order of orderings) {
        const full = order.map(index => row(index, bytes[index]))
        for (let n = 1; n < full.length; n++) {
          const result = prefixProjection(durations, full.slice(0, n), cap)
          if (result === 'over-size-ceiling') assert.equal(passes, false)
          else assert.equal(result, 'unknown')
        }
        assert.equal(prefixProjection(durations, full, cap), passes ? 'sample-projection-passes' : 'over-size-ceiling')
      }
    }
  }
})

test('shared finalist budget reserves time and classifies only comparable evidence', () => {
  assert.deepEqual([0, 29999, 30000, 300000, 480000, 540000, 600000].map(finalistValidationReserveMs), [0, 0, 6000, 60000, 96000, 108000, 120000])
  const parent = new AbortController()
  const shared = createOptimizationTimeBudget(180_000, { parentSignal: parent.signal })
  assert.equal(shared.totalDeadline - shared.tuningDeadline, shared.reserveMs)
  assert.equal(shared.reserveMs, 36_000)
  assert.notEqual(shared.searchSignal, shared.validationSignal)
  parent.abort()
  assert.equal(shared.searchSignal.aborted, true)
  assert.equal(shared.validationSignal.aborted, true)
  const unlimited = createOptimizationTimeBudget(undefined, { parentSignal: parent.signal })
  assert.equal(unlimited.tuningDeadline, Infinity)
  assert.equal(unlimited.reserveMs, 0)
  assert.equal(unlimited.searchSignal, parent.signal)
  assert.equal(unlimited.validationSignal, parent.signal)
  assert.equal(unlimited.validationSignal.aborted, true)
  const capture = createOptimizationTimeBudget(180_000, { reserveFinalist: false })
  assert.equal(capture.tuningDeadline, capture.totalDeadline)
  assert.equal(capture.searchSignal, capture.validationSignal)
  class MeasuredQualityError extends Error { decisionStatus = 'no_positive_savings' }
  const policy = { MeasuredQualityError, selectMeasuredCandidate: () => { throw new MeasuredQualityError() } }
  assert.equal(evaluateFinalistMeasurement(policy, 'balanced', 100, undefined).status, 'insufficient')
  assert.equal(evaluateFinalistMeasurement(policy, 'balanced', 100, { candidates: [{ incompleteMeasurement: true }] }).status, 'insufficient')
  assert.equal(evaluateFinalistMeasurement(policy, 'balanced', 100, { candidates: [{}] }).reason, 'no_positive_savings')
  assert.equal(evaluateFinalistMeasurement(policy, 'balanced', 100, { candidates: [], sampledSavingsRejections: [{}] }).reason, 'sampled-projection-proven-no-savings')
})

test('observed complete probe costs expand the finalist reserve without moving the total deadline', () => {
  const parent = new AbortController()
  const budget = createOptimizationTimeBudget(480_000, { parentSignal: parent.signal })
  const total = budget.totalDeadline, initial = budget.tuningDeadline
  const estimate = estimateFinalistPanelMs({ completeProbeMs: [17_160, 29_000], coldPreparationMs: 23_000,
    finalistCount: 3, tuningWindowSeconds: 3, auditWindowSeconds: 3 })
  assert.equal(estimate, 110_000)
  assert.equal(budget.reserveForFinalists(estimate), true)
  assert.equal(budget.reserveMs, 110_000)
  assert.equal(budget.totalDeadline, total)
  assert.equal(budget.tuningDeadline, initial - 14_000)
  assert.equal(budget.reserveForFinalists(50_000), false)
  assert.equal(budget.searchSignal.aborted, false)
  assert.equal(budget.reserveForFinalists(480_000), true)
  assert.equal(budget.searchSignal.aborted, true)
  assert.equal(budget.validationSignal.aborted, false)
  parent.abort()
  const capture = createOptimizationTimeBudget(480_000, { reserveFinalist: false })
  assert.equal(capture.reserveForFinalists(110_000), false)
  assert.equal(capture.tuningDeadline, capture.totalDeadline)
  assert.equal(estimateFinalistPanelMs({ completeProbeMs: [], coldPreparationMs: 0,
    finalistCount: 3, tuningWindowSeconds: 3, auditWindowSeconds: 3 }), undefined)
})

test('finalist and final-output panels must avoid tuning and each other', () => {
  // Fixed windows returned by the canonical planner are injected without media.
  const directPlan = { planMeasuredSampleWindows: (_duration, positions) => positions.map(([startSeconds, durationSeconds]) => ({ startSeconds, durationSeconds })) }
  const tuning = [{ label: 'tuning-1', startSeconds: 0, durationSeconds: 1 }]
  const audit = independentValidationPlan(directPlan, 12000, [[1, 1], [4, 1]], 1, tuning)
  assert.equal(audit.independent, true, 'touching endpoints are disjoint')
  const auditEvidence = audit.windows.map((window, i) => ({ ...window, label: `audit-${i + 1}` }))
  const blocked = independentValidationPlan(directPlan, 12000, [[0.5, 1], [4.5, 2], [6, 1]], 2, [...tuning, ...auditEvidence])
  assert.equal(blocked.independent, false)
  assert.deepEqual(blocked.overlaps, [
    { windowIndex: 0, with: 'tuning-1' }, { windowIndex: 0, with: 'audit-1' },
    { windowIndex: 1, with: 'audit-2' }, { windowIndex: 2, with: 'validation-2' },
  ])
})

test('shared Lower Decks holdout excludes both tuning plans before the first arm', async () => {
  const { planMeasuredSampleWindows, EqualGapTuningWindowPlanner } = await import('../src/main/services/transcoding/MeasuredSamplePlan.ts')
  const durationMs = 1639200
  const positions = [.1, .5, .9], windowSeconds = 1
  const native = planMeasuredSampleWindows(durationMs, positions, windowSeconds)
  const equal = new EqualGapTuningWindowPlanner().plan({ inputPath: 'source.mkv', durationMs, positions, windowSeconds })
  const excluded = [...native, ...equal].map((window, i) => ({ ...window, label: 'tuning-' + i }))
  const planner = { planMeasuredSampleWindows }
  const preferred = [.25, .65, .75]
  assert.equal(independentValidationPlan(planner, durationMs, preferred, 1, excluded).independent, false)
  const plan = independentComparisonPlan(planner, durationMs, preferred, 1, excluded)
  assert.equal(plan.independent, true)
  assert.equal(plan.windows.length, 3)
  assert.ok(plan.windows.every(window => window.durationSeconds === 1))
  assert.deepEqual(plan, independentComparisonPlan(planner, durationMs, preferred, 1, [...excluded].reverse()))
  assert.deepEqual(plan.windows, planMeasuredSampleWindows(durationMs, plan.positions, 1))
  assert.deepEqual(independentComparisonPlan(planner, durationMs, preferred, 1, native.map((window, i) => ({ ...window, label: 'native-' + i }))),
    independentValidationPlan(planner, durationMs, preferred, 1, native.map((window, i) => ({ ...window, label: 'native-' + i }))))
})

test('audit rejects both Tears-of-Steel-style candidates that pass quality but lose space; no tuning fallback', async () => {
  // The public pilot's held-out output/source rate ratios exceeded one
  // (1.291, 1.090); positive-savings failures must not become recommendations.
  const candidates = [{ encoder: 'x265', preset: 'medium', quality: 18 }, { encoder: 'svt_av1', preset: '8', quality: 24 }]
  const ratio = [1.291, 1.090], calls = []
  const signal = new AbortController().signal
  const result = await auditRankedFinalists(candidates, signal, async point => {
    calls.push(point)
    assert.ok(ratio[calls.length - 1] > 1)
    return { status: 'rejected', reason: 'no_positive_savings' }
  })
  assert.deepEqual(calls, candidates)
  assert.equal(result.status, 'no-audited-qualifier')
  assert.equal(result.winner, undefined)
})

test('only a definitive rejection allows the next ranked finalist; missing/deadline is not a pass', async () => {
  const candidates = [{ encoder: 'x265', preset: 'medium', quality: 18 }, { encoder: 'svt_av1', preset: '8', quality: 24 }]
  const signal = new AbortController().signal
  const result = await auditRankedFinalists(candidates, signal, async point =>
    point === candidates[0] ? { status: 'rejected', reason: 'quality_threshold_unmet' }
      : { status: 'passed', measurement: { ...point, outputBytes: 123 } })
  assert.equal(result.status, 'validated')
  assert.deepEqual(result.winner, { ...candidates[1], outputBytes: 123 })
  assert.equal(result.observations.length, 2)
  let calls = 0
  const missing = await auditRankedFinalists(candidates, signal, async () => {
    calls++
    return { status: 'insufficient', reason: 'no-comparable-audit-measurement' }
  })
  assert.equal(calls, 1)
  assert.equal(missing.status, 'insufficient-validation')
  assert.equal(missing.winner, undefined)
  const stop = new AbortController()
  stop.abort()
  const deadline = await auditRankedFinalists(candidates, stop.signal, async () => { assert.fail('probe started past deadline') })
  assert.equal(deadline.reason, 'search-deadline')
  const failure = new Error('storage error')
  await assert.rejects(() => auditRankedFinalists(candidates, signal, async () => { throw failure }), error => error === failure)
})

test('finalist audit uses the final canonical order after tuning, including cached candidates', async () => {
  const candidate = { encoder: 'nvenc_av1', gpuId: 'gpu', preset: 'p7', quality: 20, measuredBitDepth: 10, measuredEncoderControl: 'spatial-aq-on' }
  const previousLeader = { ...candidate, quality: 18 }
  const events = ['tune-18', 'tune-20']
  const result = await auditRankedFinalists([candidate, previousLeader], new AbortController().signal, async point => {
    events.push(`audit-${point.quality}`)
    return { status: 'passed', measurement: point }
  })
  assert.deepEqual(events, ['tune-18', 'tune-20', 'audit-20'])
  assert.equal(result.status, 'validated')
  assert.equal(result.winner, candidate)
  assert.equal(result.observations[0].candidate.measuredEncoderControl, 'spatial-aq-on')
})

test('independent profile panel measures distinct choices once and exposes holdout rejections', async () => {
  const metricBasis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }
  const a = { encoder: 'x265', preset: 'medium', quality: 18, metricBasis }
  const b = { ...a, quality: 24 }
  const choices = [{ candidate: a, objectives: ['highest-quality', 'balanced'], qualification: 'diagnostic-only' },
    { candidate: b, objectives: ['smallest-file'], qualification: 'diagnostic-only' }]
  const calls = []
  const panel = createIndependentFinalistPanel(new AbortController().signal, async point => {
    calls.push(point.quality)
    return { candidates: [{ ...point, vmafP5: 95, incompleteMeasurement: false, playbackBlockers: point === b ? ['decode failed'] : [] }] }
  })
  const result = await panel.auditChoices(choices, [a,b])
  assert.deepEqual(calls, [18,24])
  assert.equal(result.status, 'panel-observed')
  assert.deepEqual(result.observations.map(row => row.status), ['observed', 'rejected'])
  assert.equal(result.observations[0].measurement.vmafP5, 95)
  await panel.measure(a)
  assert.deepEqual(calls, [18,24])
})

test('final output allows an independent winner from a partial search, not an unaudited or overlapping one', async () => {
  const { localEncodeEvidenceBlocker } = await import('./optimization-measure-synthetic.mjs')
  const selected = { encoder: 'x265', preset: 'medium', quality: 22 }
  const base = { selected, requiresIndependentValidation: true, partialSearch: true,
    maximumOutputBytesPerSecond: 1200, validation: { status: 'validated', winner: selected },
    finalOutputPlan: { independent: true } }
  assert.equal(localEncodeEvidenceBlocker(base), undefined)
  assert.equal(localEncodeEvidenceBlocker({ ...base, finalOutputPlan: undefined }).reason, 'final-output-validation-plan-unavailable')
  assert.equal(localEncodeEvidenceBlocker({ ...base, validation: { status: 'insufficient-validation', reason: 'search-deadline' } }).reason, 'search-deadline')
  assert.equal(localEncodeEvidenceBlocker({ ...base, validation: undefined }).reason, 'insufficient-validation')
  assert.equal(localEncodeEvidenceBlocker({ ...base, maximumOutputBytesPerSecond: 0 }).reason, 'unknown or nonpositive retained-stream savings ceiling')
  assert.equal(localEncodeEvidenceBlocker({ ...base, finalOutputPlan: { independent: false } }).reason, 'final-output-validation-windows-overlap')
  assert.match(localEncodeEvidenceBlocker({ ...base, requiresIndependentValidation: false }).reason, /search completion/)
})

test('CLI exit status distinguishes complete keep-original, unfinished evidence, and verified output', async () => {
  const { optimizationResultExitCode } = await import('./optimization-replay.mjs')
  const keep = { partial: false, finalistValidation: { status: 'no-audited-qualifier' } }
  assert.equal(optimizationResultExitCode(keep), 0)
  assert.equal(optimizationResultExitCode({ ...keep, partial: true }), 2)
  for (const status of ['not-qualified', 'encoding-incomplete', 'verification-incomplete', 'no-verified-output']) {
    assert.equal(optimizationResultExitCode({ ...keep, encoding: { status } }), 2)
  }
  assert.equal(optimizationResultExitCode({ partial: true, encoding: { status: 'verified-output' } }), 0)
  assert.equal(optimizationResultExitCode({ partial: false, finalistValidation: { status: 'insufficient-validation' } }), 2)
})

test('software decode time divides successful elapsed checks by successful planned duration only', () => {
  const good = [{ status: 'passed', wallMs: 125, plannedSampleSeconds: 0.5 },
    { status: 'passed', wallMs: 250, plannedSampleSeconds: 1.5 }]
  const bad = { status: 'failed', wallMs: 800, plannedSampleSeconds: 1 }
  assert.deepEqual(summarizeSoftwareDecodeChecks([good[0], bad, good[1]]), {
    completed: 3, passed: 2, failed: 1, successfulCheckWallMs: 375,
    successfulPlannedSampleSeconds: 2, wallMsPerPlannedSampleSecond: 187.5,
  })
  assert.equal(summarizeSoftwareDecodeChecks([bad]).wallMsPerPlannedSampleSecond, undefined)
  assert.equal(summarizeSoftwareDecodeChecks([]).completed, 0)
})
test('OptimStream replay preserves explicit same-depth observations but rejects a mixed scoring scope', async () => {
  const eight = { encoder: 'x265', preset: 'medium', quality: 22, measuredBitDepth: 8 }
  const ten = { ...eight, measuredBitDepth: 10 }
  const observation = point => ({ ...point, outputBytes: 80, sampledDurationSeconds: 1,
    encodingDurationMs: 5, vmafMean: 97, vmafP5: 96, cambiMean: 1 })
  const base = { qualityProfile: 'balanced', maximumOutputBytesPerSecond: 200, probeLimit: 2, encodeBudgetMs: 20 }
  const real = await replayOptimStreamBenchmark({ ...base, catalogue: [eight], measurements: [observation(eight)] })
  assert.equal(real.optimStream.best.measuredBitDepth, 8)
  await assert.rejects(() => replayOptimStreamBenchmark({ ...base, catalogue: [eight, ten], measurements: [observation(ten)] }), /cross-depth evidence is not calibrated/)
})

test('uncalibrated output is blocked irrespective of an old winner', async () => {
  const { localEncodeEvidenceBlocker } = await import('./optimization-measure-synthetic.mjs')
  const { optimizationResultExitCode } = await import('./optimization-replay.mjs')
  const block = localEncodeEvidenceBlocker({ metricBasis: { qualityContract: 'uncalibrated' }, selected: { quality: 20 } })
  assert.equal(block.reason, 'missing-independent-native-finalist')
  assert.equal(optimizationResultExitCode({ decision: 'observed-no-qualification', partial: true }), 0)
  assert.equal(optimizationResultExitCode({ decision: 'no-comparable-model-observations' }), 2)
  assert.equal(optimizationResultExitCode({ decision: 'observed-no-qualification', encoding: { status: 'not-qualified' } }), 2)
})

test('OptimStream retains measurements across catalogue edits, not measurement edits', () => {
  const scope = ['source-digest', 21, 'hardware-fingerprint', 'ffmpeg-fingerprint', 'vmaf-v1', [150, 754, 1357], '.mkv']
  const oldCatalogue = new Map([['known', ['-cq', '20', '-spatial-aq', '1']]])
  const newCatalogue = new Map([...oldCatalogue, ['new', ['-cq', '19']]])
  const key = optimStreamMeasurementKey(scope)
  const evidence = new Map([[key, { command: optimStreamCommandFingerprint(oldCatalogue.get('known')), p5: 98.52 }]])
  const cached = evidence.get(optimStreamMeasurementKey([...scope]))
  assert.equal(cached.p5, 98.52)
  assert.equal(optimStreamObservationMatches(cached.command, newCatalogue.get('known')), true)
  assert.equal(optimStreamObservationMatches(cached.command, ['-cq', '20', '-spatial-aq', '0']), false)
  assert.equal(optimStreamObservationMatches(undefined, newCatalogue.get('known')), false)
  for (const [i, changed] of [[0, 'other-source'], [1, 22], [2, 'other-driver'], [3, 'other-ffmpeg'], [4, 'hdr'], [5, [1, 2, 3]], [6, '.mp4']]) {
    const altered = [...scope]; altered[i] = changed
    assert.equal(evidence.get(optimStreamMeasurementKey(altered)), undefined)
  }
})


test('held-out forecast replay separates titles and rejects overlapping scene evidence', async () => {
  const { readForecastEvidence, evaluateHeldOutTitles, calibratePinnedForecastBound } = await import('./optimstream-forecast-replay.mjs')
  const points = [20, 22].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
  const make = (title, startSeconds) => {
    const sourceIdentity = { sha256: title.repeat(64), bytes: '1000' }
    const measurementScope = String(startSeconds + 1).repeat(64).slice(0, 64)
    const contentSha256 = title.repeat(64)
    const report = { sourceIdentity, contentSha256, measurementScope, maximumOutputBytesPerSecond: 100,
      measurementVersion: 24, measurementFingerprint: 'ffmpeg', hardwareSnapshotFingerprint: 'host',
      grainPolicy: 'preserve', benchmarkCaptureMetric: 'v1', benchmarkCapture: points,
      samplePlan: { sampleDurationSeconds: 1 } }
    const events = [{ event: 'search-start', sourceIdentity, contentSha256, measurementScope,
      model: 'vmaf-v1', windows: [{ startSeconds }] },
      ...points.map(point => ({ event: 'probe-result', phase: 'tuning', probeWallMs: 1000,
        scores: [{ ...point, vmafP5: 95, outputBytes: 80, sampledDurationSeconds: 1, encodingDurationMs: 500 }] }))]
    return { title, ...readForecastEvidence(report, events) }
  }
  const captures = ['a', 'b', 'c'].flatMap(title => [make(title, 0), make(title, 2)])
  const result = evaluateHeldOutTitles(captures)
  assert.equal(result.calibration, 'unvalidated')
  assert.equal(result.folds.length, 3)
  assert.equal(result.folds[0].scenes[0].train, 8)
  assert.equal(result.folds[0].scenes[0].test, 2)
  assert.equal(result.folds[0].scenes[0].falseFeasible, 0)
  assert.throws(() => evaluateHeldOutTitles([captures[0], captures[0], ...captures.slice(2)]), /disjoint/)
  const insufficient = calibratePinnedForecastBound(captures, ['a', 'b'], .05)
  assert.equal(insufficient.status, 'insufficient-independent-titles')
  assert.equal(insufficient.upperResidualP5, null)
  const finite = calibratePinnedForecastBound(captures, ['a', 'b'], .5)
  assert.equal(finite.upperResidualP5, 0)
  assert.equal(finite.productionStoppingAuthorized, false)
  assert.throws(() => calibratePinnedForecastBound(captures, ['a', 'a'], .05), /fixed training/)
})

test('real grain diagnostic compares aligned independent noise and self-control with symmetric denoising', {
  skip: process.env.TOTALITY_FFMPEG_SMOKE !== '1' && 'set TOTALITY_FFMPEG_SMOKE=1 for the real FFmpeg smoke',
}, () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'optimstream-structural-vmaf-'))
  const reference = path.join(temp, 'reference.mkv'), encoded = path.join(temp, 'comparison.mkv')
  try {
    for (const [file, seed] of [[reference, 42], [encoded, 43]]) {
      const generated = spawnSync('ffmpeg', ['-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i',
        `testsrc2=size=320x1080:rate=4,noise=alls=12:allf=t+u:all_seed=${seed},setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709`,
        '-t', '2', '-pix_fmt', 'yuv420p', '-c:v', 'ffv1', '-threads', '1', file], { encoding: 'utf8', timeout: 30_000 })
      assert.equal(generated.status, 0, generated.stderr)
    }
    const original = readFileSync(reference), comparison = readFileSync(encoded)
    assert.notDeepEqual(original, comparison)
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(temp|tmp|tmpdir)$/i.test(key))),
      TEMP: temp, TMP: temp, TMPDIR: temp }
    const measure = output => {
      const result = runStandalone(['--assess-grain', reference, output, '0'], { env, timeout: 150_000 })
      assert.equal(result.status, 0, result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.evidenceKind, 'grain-vmaf-diagnostic')
      assert.equal(report.frames, 4)
      assert.equal(report.acceptanceEvaluated, false)
      assert.equal(report.matchedGrain, false)
      assert.ok(report.measurementFingerprint)
      assert.deepEqual(report.scores.map(row => row.comparison),
        ['displayed-vs-original', 'displayed-vs-denoised-reference', 'denoised-vs-denoised'])
      assert.ok(report.scores.every(row => Number.isFinite(row.vmafP5) && row.vmafP5 >= 0 && row.vmafP5 <= 100))
      assert.ok(report.residualEnergy.sourceRemoved.normalizedRms.y > 0)
      assert.ok(report.residualEnergy.displayedRemoved.normalizedRms.y > 0)
      return report
    }
    const control = measure(reference)
    assert.ok(control.scores[0].vmafMean >= 99)
    assert.ok(control.scores[2].vmafMean >= 99)
    const noisy = measure(encoded)
    assert.equal(noisy.residualEnergy.synthesized, undefined)
    const auto = runStandalone(['--assess-grain', reference, encoded, 'auto'], { env, timeout: 390_000 })
    assert.equal(auto.status, 0, auto.stderr)
    const panel = JSON.parse(auto.stdout)
    assert.equal(panel.evidenceKind, 'multi-scene-grain-vmaf-diagnostic')
    assert.equal(panel.acceptanceEvaluated, false)
    assert.ok(panel.windows.length > 0)
    assert.equal(panel.frames, panel.windows.reduce((total, scene) => total + scene.frames, 0))
    assert.ok(panel.scores.every(row => Number.isFinite(row.worstWindowVmafP5)))
    assert.deepEqual(readFileSync(reference), original)
    assert.deepEqual(readFileSync(encoded), comparison)
    assert.deepEqual(readdirSync(temp).sort(), ['comparison.mkv', 'reference.mkv'])
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

test('offline candidate identity retains the persisted live tuple format', () => {
  const baseline = { encoder: 'x265', preset: 'medium', quality: 20 }
  assert.equal(candidateDeviceKey(baseline), '["x265",null]')
  assert.equal(candidateFamilyKey(baseline), '["x265",null,"medium"]')
  assert.equal(candidateEncodingKey(baseline), '["x265",null,"medium",20]')
  assert.equal(candidateEncodingKey({ ...baseline, gpuId: null }), candidateEncodingKey(baseline))
  const controlled = { encoder: 'nvenc_h265', gpuId: 'gpu:0', preset: 'p5', quality: 22,
    measuredRateControlMode: 'nvenc-hevc-constqp', measuredBitDepth: 10, measuredEncoderControl: 'lookahead-off' }
  assert.deepEqual(JSON.parse(candidateEncodingKey(controlled)),
    ['nvenc_h265', 'gpu:0', 'p5', 22, 'nvenc-hevc-constqp', 10, 'lookahead-off'])
  assert.deepEqual(JSON.parse(candidateFamilyKey(controlled)),
    ['nvenc_h265', 'gpu:0', 'p5', 'nvenc-hevc-constqp', 10, 'lookahead-off'])
  assert.notEqual(candidateEncodingKey(controlled), candidateEncodingKey({ ...controlled, measuredBitDepth: 8 }))
})

test('real low-resolution SDR measurement does not manufacture a calibrated quality contract', {
  skip: process.env.TOTALITY_FFMPEG_SMOKE !== '1' && 'set TOTALITY_FFMPEG_SMOKE=1 for the real FFmpeg smoke',
}, () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'optimstream-uncalibrated-'))
  const source = path.join(temp, 'source.mkv')
  try {
    const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x240:rate=8,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '4', '-c:v', 'ffv1', '-threads', '1', source], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(generated.status, 0, generated.stderr)
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(temp|tmp|tmpdir)$/i.test(key))),
      TEMP: temp, TMP: temp, TMPDIR: temp, TOTALITY_USER_DATA_DIR: path.join(temp, 'profile') }
    const result = runStandalone(['--measure-file', source, '--timeout-seconds', '30'], { env, timeout: 90_000 })
    assert.ok([0, 2].includes(result.status), result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.scoringEvidence.qualityContract, 'uncalibrated')
    assert.equal(report.qualityAcceptance.evaluated, false)
    assert.ok(report.measurements.length > 0)
    assert.ok(report.measurements.every(row => row.metricBasis?.qualityContract === 'uncalibrated'))
    assert.notEqual(report.encoding?.status, 'verified-output')
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

test('desktop and standalone use the same scope independently of client and solver', () => {
  const input = { sourceSha256: 'a'.repeat(64), measurementVersion: 27, capabilityFingerprint: 'gpu',
    measurementFingerprint: 'ffmpeg', windows: [{ startSeconds: 2, durationSeconds: 1 }], outputExtension: '.mkv',
    grainPolicy: 'preserve', metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100,
      qualityContract: 'calibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } }
  const key = optimStreamMeasurementScope(input)
  assert.equal(key, optimStreamMeasurementKey([input.sourceSha256, input.measurementVersion, input.capabilityFingerprint,
    input.measurementFingerprint, input.metricBasis, input.windows, input.outputExtension]))
  assert.equal(key, optimStreamMeasurementScope({ ...input, client: 'desktop', solver: 'different' }))
  assert.notEqual(key, optimStreamMeasurementScope({ ...input, grainPolicy: 'remove', referenceFilter: 'vaguedenoiser' }))
  assert.notEqual(key, optimStreamMeasurementScope({ ...input, windows: [{ startSeconds: 3, durationSeconds: 1 }] }))
})


test('independent panel re-ranks finalists and never promotes a winner from an incomplete comparison', async () => {
  const metricBasis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }
  const a = { encoder: 'x265', preset: 'medium', quality: 18, metricBasis }
  const b = { ...a, quality: 24 }
  const choices = [{ candidate: a, objectives: ['highest-quality'], qualification: 'diagnostic-only' },
    { candidate: b, objectives: ['balanced', 'smallest-file'], qualification: 'diagnostic-only' }]
  class MeasuredQualityError extends Error {}
  const policy = { MeasuredQualityError, selectMeasuredCandidate: (_profile, rows) =>
    [...rows].sort((a,b)=>b.vmafP5-a.vmafP5)[0] }
  const panel = createIndependentFinalistPanel(new AbortController().signal, async point => ({
    candidates: [{ ...point, outputBytes: 50, sampledDurationSeconds: 1, vmafMean: point === a ? 90 : 97,
      vmafP5: point === a ? 85 : 97, cambiMean: point === a ? 1 : 0.5, incompleteMeasurement: false }]
  }))
  const measured = await panel.auditChoices(choices,[a,b])
  const outcome = selectIndependentPanelFinalist(policy,'transparent',100,undefined,measured)
  assert.equal(outcome.status,'validated')
  assert.equal(outcome.winner.quality,24)
  const partial = selectIndependentPanelFinalist(policy,'transparent',100,undefined,{...measured,status:'panel-incomplete'})
  assert.equal(partial.status,'insufficient-validation')
  assert.equal(partial.winner,undefined)
})

test('finalist panel rejects identical but missing metric contracts', async () => {
  const candidate = { encoder: 'x265', preset: 'medium', quality: 18 }
  const panel = createIndependentFinalistPanel(new AbortController().signal, async point => ({
    candidates: [{ ...point, incompleteMeasurement: false }],
  }))
  await assert.rejects(panel.auditChoices([{ candidate, objectives: ['highest-quality'], qualification: 'diagnostic-only' }], [candidate]), /metric contract mismatch/)
})

test('shared finalist qualification preserves incomplete panels and reuses previously measured coordinates', async () => {
  const metricBasis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }
  const a = { encoder: 'x265', preset: 'medium', quality: 18, metricBasis }
  const b = { ...a, quality: 24 }
  class MeasuredQualityError extends Error {
    decisionStatus = 'no_positive_savings'
  }
  const policy = { MeasuredQualityError, selectMeasuredCandidate: (_profile, rows) => {
    const row = rows.find(point => point.outputBytes < 100)
    if (!row) throw new MeasuredQualityError()
    return row
  } }
  const calls = []
  const panel = createIndependentFinalistPanel(new AbortController().signal, async point => {
    calls.push(point.quality)
    return { candidates: [{ ...point, outputBytes: point === a ? 150 : 50, sampledDurationSeconds: 1,
      vmafMean: 96, vmafP5: 95, cambiMean: 0, incompleteMeasurement: false }] }
  })
  const diagnostics = await panel.auditChoices([{ candidate: a, objectives: ['highest-quality'], qualification: 'diagnostic-only' }], [a,b])
  const incomplete = await panel.qualify(policy, 'balanced', 100, undefined, { ...diagnostics, status: 'panel-incomplete' },
    () => assert.fail('Incomplete comparison cannot promote a lower-ranked candidate'))
  assert.equal(incomplete.status, 'insufficient-validation')
  const winner = await panel.qualify(policy, 'balanced', 100, undefined, diagnostics, () => [a,b])
  assert.equal(winner.status, 'validated')
  assert.equal(winner.winner.quality, 24)
  assert.deepEqual(calls, [18,24])
  assert.equal(await panel.qualify(policy, 'balanced', 100, undefined, diagnostics, () => undefined), undefined)
  assert.equal((await panel.qualify(policy, 'balanced', 100, undefined, diagnostics, () => [])).status, 'no-audited-qualifier')
})

test('export stage reports completion and rejects a result produced after cancellation', async () => {
  const { runLocalExportStage } = await import('./optimization-measure-synthetic.mjs')
  const events = []
  const trace = (event, details) => events.push({ event, ...details })
  assert.equal(await runLocalExportStage('encoding', new AbortController().signal, trace, async () => 42), 42)
  const timeout = new AbortController()
  const reason = new DOMException('verification deadline', 'TimeoutError')
  await assert.rejects(runLocalExportStage('quality-verification', timeout.signal, trace, async () => {
    timeout.abort(reason)
    return 'late score'
  }), error => error === reason)
  assert.deepEqual(events.map(({ event, stage, status }) => [event, stage, status]), [
    ['export-stage-start', 'encoding', undefined], ['export-stage-end', 'encoding', 'completed'],
    ['export-stage-start', 'quality-verification', undefined], ['export-stage-end', 'quality-verification', 'timed-out'],
  ])
  assert.ok(events.filter(row => row.event === 'export-stage-end').every(row => row.wallMs >= 0))
})

test('standalone export timeout options require output and positive bounded integers', () => {
  for (const flag of ['--encode-timeout-seconds', '--verification-timeout-seconds']) {
    const noOutput = runStandalone(['--measure-file', path.resolve('fixture.mkv'), flag, '600'])
    assert.notEqual(noOutput.status, 0)
    assert.match(noOutput.stderr, /Export timeouts require --encode-to/)
    const invalid = runStandalone(['--measure-file', path.resolve('fixture.mkv'), '--encode-to', path.resolve('output.mkv'), flag, '0'])
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /requires an integer between 1 and 86400/)
  }
})

test('solver comparison requires a bounded isolated measurement-only operation', () => {
  const source = path.resolve('fixture.mkv')
  for (const args of [
    ['--compare-solvers'],
    ['--compare-solvers', '--timeout-seconds', '10', '--grain-policy', 'remove'],
    ['--compare-solvers', '--timeout-seconds', '10', '--encode-to', path.resolve('output.mkv')],
  ]) {
    const result = runStandalone(['--measure-file', source, ...args])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /--compare-solvers requires bounded measurement-only search/)
  }
})

test('live searches reject overrides that restrict the comparison catalogue or solver registry', () => {
  for (const mode of [['--measure-file'], ['--measure-folder'], ['--measure-file', '--compare-solvers', '--timeout-seconds', '10']]) {
    for (const override of [['--software'], ['--codec', 'hevc'], ['--solver', 'lexicographic'], ['--refresh-capabilities']]) {
      const result = runStandalone([mode[0], path.resolve('fixture.mkv'), ...mode.slice(1), ...override])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Unknown or repeated measurement option/)
    }
  }
})

test('real comparison shares the full native catalogue and isolates the sampling control', {
  skip: process.env.TOTALITY_FFMPEG_SMOKE !== '1' && 'set TOTALITY_FFMPEG_SMOKE=1 for the real FFmpeg smoke',
}, () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'optimstream-comparison-'))
  const source = path.join(temp, 'source.mkv')
  try {
    const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x240:rate=4,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '60', '-c:v', 'ffv1', '-threads', '1', source], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(generated.status, 0, generated.stderr)
    const result = runStandalone(['--measure-file', source, '--compare-solvers', '--timeout-seconds', '3'],
      { env: { ...process.env, TOTALITY_USER_DATA_DIR: temp, TEMP: temp, TMP: temp, TMPDIR: temp }, timeout: 120_000 })
    assert.ok([0, 2].includes(result.status), result.error?.message ?? result.stderr)
    const comparison = JSON.parse(result.stdout)
    assert.equal(comparison.failure, undefined)
    assert.equal(comparison.sourceHashReads, 1)
    assert.match(comparison.catalogueKey, /^[a-f0-9]{64}$/)
    const native = comparison.results.filter(row => row.sampling === 'native')
    assert.deepEqual(native.map(row => row.solverKind), solverKinds)
    assert.equal(new Set(native.map(row => row.report.measurementScope)).size, 1)
    assert.match(native[0].report.measurementCache.seedKey, /^[a-f0-9]{64}$/)
    for (const { report } of native) {
      const { saved, ...seedCache } = report.measurementCache
      const { saved: _firstSaved, ...firstSeedCache } = native[0].report.measurementCache
      assert.deepEqual(seedCache, firstSeedCache)
      assert.equal(saved, report.measurements.filter(row => row.incompleteMeasurement === false &&
        !row.qualityRejectedReason && !row.playbackBlockers?.length && row.metricBasis).length - seedCache.reused)
    }
    assert.deepEqual(comparison.results.filter(row => row.sampling === 'equal-gap').map(row => row.solverKind), ['current-adaptive'])
    for (const { solverKind, report } of comparison.results) {
      assert.equal(report.solverKind, solverKind)
      assert.equal(report.searchBudgetMs, 3000)
      assert.equal(report.encoderPolicy, 'automatic')
      assert.deepEqual(report.targetCodecs.toSorted(), ['av1', 'hevc'])
      assert.equal(report.catalogueCoverage.total, native[0].report.catalogueCoverage.total)
    }
  } finally { rmSync(temp, { recursive: true, force: true }) }
})
