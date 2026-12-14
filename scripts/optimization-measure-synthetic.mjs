import { independentComparisonPlan, independentValidationPlan, isAbortFrom, createOptimizationTimeBudget, estimateFinalistPanelMs, FINALIST_VALIDATION_POSITIONS, FINALIST_VALIDATION_WINDOW_SECONDS, COMPLETED_OUTPUT_VALIDATION_POSITIONS, createIndependentFinalistPanel, selectIndependentPanelFinalist } from '../src/main/services/OptimizationFinalistValidation.mjs'
import { link, lstat, mkdtemp, open, readFile, readdir, stat, statfs } from 'node:fs/promises'
import { createOptimStreamScratch, cleanOptimStreamScratch } from '../src/main/services/transcoding/OptimStreamScratch.mjs'
import path from 'node:path'
import { hashOptimStreamSourceIdentity, resolveOptimStreamSourceIdentity, sameOptimStreamSourceStat, optimStreamMeasurementKey, optimStreamMeasurementScope, optimStreamObservationMatches } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'

export function optimStreamReportBinding(report, trace) {
  const complete = record => /^[a-f0-9]{64}$/.test(record?.sourceIdentity?.sha256 ?? '') &&
    /^[1-9]\d*$/.test(record?.sourceIdentity?.bytes ?? '') &&
    /^[a-f0-9]{64}$/.test(record?.measurementScope ?? '')
  if (!complete(report) || !complete(trace)) return 'unbound'
  if (report.sourceIdentity.sha256 !== trace.sourceIdentity.sha256 ||
      report.sourceIdentity.bytes !== trace.sourceIdentity.bytes ||
      report.measurementScope !== trace.measurementScope) return 'mismatch'
  return 'exact'
}

/** Schema-2 traces retain replay metrics while omitting recursive reports and
 * raw per-frame grain vectors. The full candidate remains in the report. */
function compactTraceCandidate(candidate) {
  const { samplePaths: _samplePaths, finalistValidation: _finalistValidation,
    grainDiagnostics: _grainDiagnostics, ...compact } = candidate
  return compact
}

/** Keep comparison checkpoints replayable without copying run-local media
 * paths or recursive per-frame diagnostics into every arm. Scores, timing,
 * provenance and the measured candidate settings remain intact. */
export function compactComparisonReport(report) {
  const compactMeasurements = Array.isArray(report?.measurements)
    ? report.measurements.map(candidate => compactTraceCandidate(candidate))
    : report?.measurements
  const compact = { ...report, ...(compactMeasurements ? { measurements: compactMeasurements } : {}) }
  if (compact.sampleSoftwareDecode?.byProbe) {
    compact.sampleSoftwareDecode = { ...compact.sampleSoftwareDecode }
    delete compact.sampleSoftwareDecode.byProbe
  }
  delete compact.finalistValidation
  delete compact.observedBest
  delete compact.validatedWinner
  return compact
}

function compactComparisonCheckpointReport(report, catalogue) {
  const compact = compactComparisonReport(report)
  if (Array.isArray(catalogue)) {
    compact.comparisonCataloguePacked = packReplayCatalogue(catalogue)
    delete compact.comparisonCatalogue
  }
  return compact
}

import { adaptiveCalibrationScope, adaptiveCatalogueDigest, prepareAdaptiveCalibration } from './optimstream-adaptive-calibration.mjs'

const supportedFileExtensions = new Set(['.mkv', '.mp4', '.webm'])

/** Lossless trace dictionary. Store each non-quality setting once, with
 * the original coordinate order independent of catalogue sort/group order. */
export function packReplayCatalogue(catalogue) {
  const catalogueRuns = [], catalogueOrder = [], byPoint = new Map()
  for (const { quality, ...point } of catalogue) {
    const key = JSON.stringify(point)
    let index = byPoint.get(key)
    if (index === undefined) {
      index = catalogueRuns.length
      byPoint.set(key, index)
      catalogueRuns.push({ point, qualities: [] })
    }
    catalogueRuns[index].qualities.push(quality)
    catalogueOrder.push(index)
  }
  return { catalogueRuns, catalogueOrder }
}

/** Historical replay seeds stored contiguous runs without an order vector.
 * Both representations reconstruct exactly the original coordinate sequence. */
export function unpackReplayCatalogue({ catalogueRuns, catalogueOrder }) {
  if (catalogueOrder === undefined)
    return catalogueRuns.flatMap(({ point, qualities }) => qualities.map(quality => ({ ...point, quality })))
  if (!Array.isArray(catalogueOrder)) throw new Error('Invalid replay catalogue order')
  const cursors = catalogueRuns.map(() => 0)
  const catalogue = catalogueOrder.map(index => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= catalogueRuns.length)
      throw new Error('Invalid replay catalogue order index')
    const { point, qualities } = catalogueRuns[index]
    const cursor = cursors[index]++
    if (cursor >= qualities.length) throw new Error('Replay catalogue order exceeds stored qualities')
    return { ...point, quality: qualities[cursor] }
  })
  if (cursors.some((count, i) => count !== catalogueRuns[i].qualities.length))
    throw new Error('Replay catalogue order omits stored qualities')
  return catalogue
}

export function resolveBenchmarkCapturePoints(policy, catalogue, points, nativeBitDepth) {
  const legal = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
  const requested = points.map(point => policy.candidateEncodingKey({ measuredBitDepth: nativeBitDepth, ...point }))
  if (new Set(requested).size !== requested.length) {
    throw new Error('Benchmark capture requires unique settings in the verified encoder catalogue')
  }
  const unverified = points.filter((_point, index) => !legal.has(requested[index]))
  if (unverified.length) {
    const summary = unverified.slice(0, 4).map(point =>
      [point.encoder, point.preset, 'q' + point.quality, point.measuredEncoderControl].filter(Boolean).join('/'))
    throw new Error('Benchmark capture settings are not in the verified encoder catalogue: ' + summary.join(', '))
  }
  const selected = requested.map(key => legal.get(key))
  const firstGpu = selected.findIndex(point => point.gpuId !== undefined)
  if (firstGpu > 0) selected.unshift(...selected.splice(firstGpu, 1))
  return selected
}

async function readProbeMetadata(measurement, binary, args, signal) {
  const { stdout, stderr } = await measurement.runOptimStreamMediaProcess(binary, args, signal)
  if (stderr.trim()) throw new Error(stderr.trim())
  return JSON.parse(stdout)
}

/** Replay two policies against the same measured points. No outcome is
 * invented for an unrecorded point, and an unavailable timer stays unknown. */
export async function compareOptimStreamReplay(policy, { catalogue, measurements, sizeLowerBounds = [], qualityProfile, maximumOutputBytesPerSecond, probeLimit, encodeBudgetMs, costBasis = 'encode', solverModule, solverKinds }) {
  const kinds = solverKinds ?? solverModule?.optimizationSolverKinds ?? []
  if (solverKinds !== undefined && (!solverModule || !kinds.length ||
      new Set(kinds).size !== kinds.length || kinds.some(kind => !solverModule.optimizationSolverKinds.includes(kind))))
    throw new Error('Replay requires distinct registered solver kinds')
  const byKey = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
  const observed = new Map(measurements.map(point => [policy.candidateEncodingKey(point), point]))
  const censored = new Map(sizeLowerBounds.map(point => [policy.candidateEncodingKey(point), point]))
  if (!catalogue.length || byKey.size !== catalogue.length || observed.size !== measurements.length || censored.size !== sizeLowerBounds.length ||
      [...observed.keys()].some(key => !byKey.has(key)) || [...censored].some(([key, bound]) =>
        !byKey.has(key) || observed.has(key) || bound.maximumSampleOutputBytesPerSecond !== maximumOutputBytesPerSecond ||
        !(bound.prefixOutputBytes / bound.plannedSampleDurationSeconds > maximumOutputBytesPerSecond)))
    throw new Error('Replay requires unique evidence and valid size bounds inside one pinned catalogue')
  const select = rows => {
    try { return policy.selectMeasuredCandidate(qualityProfile, rows, maximumOutputBytesPerSecond) }
    catch (error) { if (!(error instanceof policy.MeasuredQualityError)) throw error }
  }
  const qualityAcceptanceEvaluated = measurements.length > 0 && !measurements.some(row => row.metricBasis?.qualityContract === 'uncalibrated')
  const best = rows => qualityAcceptanceEvaluated ? select(rows) : policy.bestInBudgetOptimStreamObservation(rows, maximumOutputBytesPerSecond)
  const bestKnown = best(measurements)
  const bestKey = bestKnown && policy.candidateEncodingKey(bestKnown)
  const run = async propose => {
    const seen = new Set(), rows = [], bounds = [], trace = []
    const probeWallMs = new Map()
    let encodeMs = 0, selectionMs = 0
    let stop = 'probe-limit'
    let missing
    let firstBestProbe
    while (trace.length < probeLimit) {
      if (encodeMs >= encodeBudgetMs) { stop = costBasis === 'probe-wall' ? 'recorded-probe-wall-budget' : 'recorded-encode-budget'; break }
      const selectionStarted = performance.now()
      const point = await propose(rows, seen, probeWallMs, encodeBudgetMs - encodeMs, bounds)
      selectionMs += performance.now() - selectionStarted
      if (!point) { stop = 'policy-stopped'; break }
      const key = policy.candidateEncodingKey(point)
      if (!byKey.has(key) || seen.has(key)) { stop = 'out-of-catalogue-or-repeat'; missing = point; break }
      const measured = observed.get(key)
      const bound = censored.get(key)
      const outcome = measured ?? bound
      if (!outcome) { stop = 'missing-measurement'; missing = point; break }
      const work = costBasis === 'probe-wall' ? outcome.probeWallMs : measured?.encodingDurationMs
      if (!Number.isFinite(work) || work < 0) {
        stop = costBasis === 'probe-wall' ? 'missing-probe-wall-time' : 'missing-encode-time'; missing = point; break
      }
      if (encodeMs + work > encodeBudgetMs) { stop = costBasis === 'probe-wall' ? 'recorded-probe-wall-budget' : 'recorded-encode-budget'; break }
      seen.add(key)
      if (Number.isFinite(outcome.probeWallMs) && outcome.probeWallMs > 0) probeWallMs.set(key, outcome.probeWallMs)
      if (measured) rows.push(measured)
      else bounds.push(bound)
      encodeMs += work
      if (key === bestKey) firstBestProbe = trace.length + 1
      const leader = best(rows)
      trace.push({ candidateKey: key, encoder: point.encoder, preset: point.preset, quality: point.quality, encodeMs, selectionMs,
        ...(bound ? { outcome: 'size-censored' } : {}), feasible: qualityAcceptanceEvaluated && leader ? policy.candidateEncodingKey(leader) : undefined })
    }
    return { stop, missing, encodeMs, selectionMs, firstBestProbe, trace, best: best(rows) }
  }
  // A solver instance owns its whole trajectory, as in the live engine.
  // Proposal time is separate from the historical encode/probe cost.
  const runSolver = async kind => {
    const solver = solverModule.createOptimizationSolver(kind)
    return run((rows, seen, probeWallMs, remainingMs, bounds) => solver.nextProbe(undefined, {
      catalogue, measurements: rows, attempted: seen, profile: qualityProfile, maximumOutputBytesPerSecond,
      probeOptions: { probeWallMs, sizeLowerBounds: bounds, ...(costBasis === 'probe-wall' ? { timeBudget: { remainingMs } } : {}) },
    }))
  }
  const result = {
    catalogueCount: catalogue.length, recordedCount: measurements.length, censoredCount: sizeLowerBounds.length,
    oracleScope: measurements.length + sizeLowerBounds.length === catalogue.length ? 'entire-pinned-catalogue' : 'recorded-points-only',
    probeLimit, encodeBudgetMs, costBasis, bestKnown, qualityAcceptanceEvaluated,
    ...(solverKinds === undefined ? {
      legacy: await run((rows, seen) => policy.nextCandidateSearch(catalogue, rows, qualityProfile, undefined, undefined, seen)[0]),
      optimStream: await run((rows, seen, probeWallMs, remainingMs, bounds) => policy.nextOptimStreamProbeAsync(
        undefined, catalogue, rows, seen, {
          maximumOutputBytesPerSecond, probeWallMs, sizeLowerBounds: bounds,
          ...(costBasis === 'probe-wall' ? { timeBudget: { remainingMs } } : {}),
        },
      )),
    } : {}),
  }
  if (solverModule) {
    const strategies = {}
    // Serial proposals avoid CPU contention between compared strategies.
    for (const kind of kinds) strategies[kind.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = await runSolver(kind)
    return { ...result, strategies }
  }
  return result
}

/** Counterfactual stopping on a chronological, recorded-coordinate subset.
 * Only coordinate identities are known in advance. Each observation becomes
 * available after its historical dispatch. Never treat this retrospective
 * subset as the complete legal catalogue or an independent-title certificate.
 * Cached and cross-title evidence are omitted when their original timing and
 * arrival provenance cannot be reconstructed. */
export async function replayEconomicStopping(policy, report, events) {
  const starts = events.filter(event => event.event === 'search-start')
  if (starts.length !== 1 || optimStreamReportBinding(report, starts[0]) !== 'exact')
    throw new Error('Economic replay requires one exactly source-bound report and search trace')
  if (report.executionMode === 'throughput-capture' || report.executionMode === 'parallel-device-search')
    throw new Error('Economic replay requires isolated probe timing')
  const cap = report.maximumOutputBytesPerSecond
  const duration = report.samplePlan?.durationMs / 1000
  if (!(Number.isFinite(cap) && cap > 0 && Number.isFinite(duration) && duration > 0))
    throw new Error('Economic replay requires the whole-source duration and sampled video-rate ceiling')
  const catalogue = [], outcomes = [], seenKeys = new Set()
  const positive = value => Number.isFinite(value) && value > 0
  for (const event of events) {
    if (event.event !== 'probe-result' || event.phase !== 'tuning') continue
    const point = event.point
    if (!point) throw new Error('Missing recorded probe coordinate')
    const key = policy.candidateEncodingKey(point)
    if (seenKeys.has(key)) throw new Error('Duplicate recorded probe coordinate')
    seenKeys.add(key)
    const score = event.scores?.length === 1 ? event.scores[0] : undefined
    const bound = event.savingsRejections?.length === 1 ? event.savingsRejections[0] : undefined
    if (score && policy.candidateEncodingKey(score) !== key ||
        bound && policy.candidateEncodingKey(bound) !== key)
      throw new Error('Recorded probe evidence coordinate mismatch')
    const complete = score && !score.incompleteMeasurement && !score.qualityRejectedReason && !score.playbackBlockers?.length &&
      positive(score.outputBytes) && positive(score.sampledDurationSeconds) &&
      [score.vmafP5, score.vmafMean].every(value => Number.isFinite(value) && value >= 0 && value <= 100) &&
      Number.isFinite(score.cambiMean) && score.cambiMean >= 0
    const oversized = bound && positive(bound.prefixOutputBytes) && positive(bound.plannedSampleDurationSeconds) &&
      bound.prefixOutputBytes / bound.plannedSampleDurationSeconds > cap
    catalogue.push(point)
    outcomes.push({ key, score: complete ? score : undefined, bound: oversized ? bound : undefined,
      probeMs: positive(event.dispatchWallMs) ? event.dispatchWallMs : positive(event.probeWallMs) ? event.probeWallMs : undefined })
  }
  if (catalogue.length < 2) throw new Error('Economic replay requires at least two recorded tuning coordinates')
  if (new Set(outcomes.flatMap(row => row.score ? [row.score.metricBasis?.model ?? 'legacy'] : [])).size > 1)
    throw new Error('Economic replay cannot mix scoring models')
  const observed = [], bounds = [], attempted = new Set(), probeWallMs = new Map()
  const economics = policy.optimStreamEconomicSearch(duration)
  const choices = rows => policy.inBudgetOptimStreamChoices(rows, cap, {
    sourceDurationSeconds: duration, sourceSizeBytes: Number(report.sourceIdentity.bytes),
    bytesPerComputeSecond: economics.bytesPerComputeSecond,
  })
  const trace = []
  let firstEconomicStop, firstRecordedStop, cumulativeProbeMs = 0, unknownProbeCosts = 0
  // Keep the original order instead of simulating a different acquisition
  // trajectory for which the next requested measurement may not exist.
  for (const outcome of outcomes) {
    attempted.add(outcome.key)
    if (outcome.score) observed.push(outcome.score)
    if (outcome.bound) bounds.push(outcome.bound)
    if (outcome.probeMs === undefined) unknownProbeCosts++
    else { cumulativeProbeMs += outcome.probeMs; probeWallMs.set(outcome.key, outcome.probeMs) }
    let decision
    if (attempted.size < catalogue.length) await policy.nextOptimStreamProbeAsync(undefined, catalogue, observed, attempted, {
      maximumOutputBytesPerSecond: cap, probeWallMs, sizeLowerBounds: bounds,
      feasibilityPolicy: { history: [], economics },
      firstProbe: false,
      onDecision: value => { decision = value },
    })
    const resolvedCount = policy.countResolvedOptimizationCoordinates(catalogue, observed, bounds)
    const stopping = policy.decideOptimizationStopping({
      catalogueSize: catalogue.length, resolvedCount, searchTimedOut: false, noProbeFitsRemainingBudget: false,
      economicStop: decision?.economicStop,
    })
    const entry = { probes: attempted.size, resolvedCount, recordedProbeMs: cumulativeProbeMs,
      unknownProbeCosts, stopping, economicAssessment: decision?.economicAssessment, choices: choices(observed) }
    trace.push(entry)
    if (stopping.shouldStop && firstRecordedStop === undefined) firstRecordedStop = entry
    if (stopping.reason === 'estimated-economic-stop' && firstEconomicStop === undefined) firstEconomicStop = entry
  }
  const finalChoices = choices(observed)
  const roleKeys = values => Object.fromEntries(values.flatMap(choice => choice.objectives.map(role =>
    [role, policy.candidateEncodingKey(choice.candidate)])))
  const finalKeys = roleKeys(finalChoices)
  const stoppedKeys = firstEconomicStop ? roleKeys(firstEconomicStop.choices) : undefined
  return {
    evidenceKind: 'recorded-evidence', scope: 'chronological; recorded tuning coordinates only',
    sourceBinding: 'exact', sourceDurationSeconds: duration, recordedCoordinates: catalogue.length,
    fullCatalogueSize: starts[0].catalogueSize, recordedCacheReused: events.find(event => event.event === 'measurement-cache')?.reused,
    cachedAndTransferEvidenceIncluded: false, onlineResidualIncluded: false, productionStoppingReproduced: false,
    runtimeMeasured: false, optimalityCertified: false,
    firstEconomicStop, firstRecordedStop, finalChoices,
    sameFinalChoices: stoppedKeys ? ['highest-quality', 'balanced', 'smallest-file'].every(role =>
      stoppedKeys[role] !== undefined && stoppedKeys[role] === finalKeys[role]) : undefined,
    trace,
  }
}

/** Counterfactual replay of the actual production engine. The oracle may
 * reveal a recorded result only after the engine requests that coordinate.
 * An unavailable result stops replay, never becomes a simulated measurement. */
export async function replaySeededSearch(policy, engineModule, events, lookaheadRefinement) {
  if (lookaheadRefinement !== undefined) {
    const keys = ['initialFantasyCount', 'maxFantasyCount', 'absoluteTolerance']
    const coverageOnly = lookaheadRefinement?.requireCoverage === true && Object.keys(lookaheadRefinement).length === 1
    if (!coverageOnly && (!lookaheadRefinement || typeof lookaheadRefinement !== 'object' ||
        Object.keys(lookaheadRefinement).some(key => !keys.includes(key) && key !== 'requireCoverage') ||
        (Object.hasOwn(lookaheadRefinement, 'requireCoverage') && typeof lookaheadRefinement.requireCoverage !== 'boolean') ||
        keys.some(key => !Object.hasOwn(lookaheadRefinement, key)) ||
        !Number.isSafeInteger(lookaheadRefinement.initialFantasyCount) ||
        lookaheadRefinement.initialFantasyCount < 2 || lookaheadRefinement.initialFantasyCount % 2 ||
        !Number.isSafeInteger(lookaheadRefinement.maxFantasyCount) ||
        lookaheadRefinement.maxFantasyCount < 4 * lookaheadRefinement.initialFantasyCount ||
        !Number.isInteger(Math.log2(lookaheadRefinement.maxFantasyCount / lookaheadRefinement.initialFantasyCount)) ||
        !Number.isFinite(lookaheadRefinement.absoluteTolerance) || lookaheadRefinement.absoluteTolerance <= 0))
      throw new Error('Invalid explicit lookahead refinement options')
  }
  const starts = events.filter(row => row.event === 'search-start')
  const seeds = events.filter(row => row.event === 'search-replay-seed')
  const seed = seeds[0], start = starts[0]
  if (starts.length !== 1 || seeds.length !== 1 || optimStreamReportBinding(seed, start) !== 'exact')
    throw new Error('Require one exactly source-bound search replay seed; older interrupted traces lack it')
  if (seed.measurementVersion !== policy.MEASUREMENT_VERSION ||
      seed.timingMode !== 'isolated' || seed.ordered !== false ||
      seed.solverKind !== 'current-adaptive' || seed.searchBudgetMs !== null || seed.explicitFirstProbe)
    throw new Error('Replay requires a compatible ordinary unbounded isolated search seed')
  const cap = seed.maximumOutputBytesPerSecond, duration = seed.sourceDurationSeconds
  if (!(Number.isFinite(cap) && cap > 0 && Number.isFinite(duration) && duration > 0))
    throw new Error('Missing replay source economics')
  const catalogue = unpackReplayCatalogue(seed)
  const keyOf = policy.candidateEncodingKey
  const legal = new Set(catalogue.map(keyOf))
  if (catalogue.length !== start.catalogueSize || legal.size !== catalogue.length)
    throw new Error('Replay catalogue is incomplete or contains duplicate coordinates')
  const measured = [...seed.measurements], attempted = new Set(seed.attempted)
  const bounds = [...seed.sizeLowerBounds], timings = new Map(seed.probeWallMs)
  const initial = [...measured.map(keyOf), ...bounds.map(keyOf)]
  if (attempted.size !== seed.attempted.length || initial.some(key => !attempted.has(key)) ||
      [...attempted].some(key => !legal.has(key)) || new Set(initial).size !== initial.length ||
      attempted.size !== initial.length)
    throw new Error('Replay seed contains unmatched or unresolved initial evidence')
  const economics = { sourceDurationSeconds: duration, bytesPerComputeSecond: seed.bytesPerComputeSecond ?? undefined,
    ...(lookaheadRefinement === undefined ? {} : { lookaheadRefinement }) }
  if (seed.bytesPerComputeSecond !== null && (!Number.isFinite(seed.bytesPerComputeSecond) || seed.bytesPerComputeSecond < 0))
    throw new Error('Missing captured compute valuation')
  const oracle = new Map()
  for (const event of events) {
    if (event.event !== 'probe-result' || event.phase !== 'tuning') continue
    const key = keyOf(event.point)
    if (!legal.has(key) || oracle.has(key) || attempted.has(key)) throw new Error('Duplicate or out-of-domain replay outcome')
    const scores = event.scores ?? [], rejections = event.savingsRejections ?? []
    if ([...scores,...rejections].some(row => keyOf(row) !== key)) throw new Error('Replay outcome coordinate mismatch')
    const ms = event.dispatchWallMs ?? event.probeWallMs
    if (Number.isFinite(ms) && ms > 0 && scores.length + rejections.length === 1 &&
        scores.every(row => !row.incompleteMeasurement && !row.qualityRejectedReason && !row.playbackBlockers?.length) &&
        rejections.every(row => row.prefixOutputBytes / row.plannedSampleDurationSeconds > cap))
      oracle.set(key, { scores, rejections, ms })
  }
  const search = engineModule.createOptimizationEngine(Infinity)
  let liveCount = 0, missing, recordedProbeMs = 0
  const unavailable = new Error('Requested coordinate has no recorded outcome')
  const decisions = []
  const began = performance.now()
  try {
    await search.run({
      catalogue, measurements: measured, attempted, profile: seed.qualityProfile,
      maximumOutputBytesPerSecond: cap, nativeBitDepth: seed.nativeBitDepth,
      ordered: false, enforceBudget: false, probeWallMs: timings, sizeLowerBounds: bounds,
      warmStarts: seed.warmStarts, feasibilityPolicy: { history: seed.transferHistory, economics },
      admission: {
        get firstProbe() { return liveCount === 0 },
        get liveProbeCount() { return liveCount },
        hasMeasurementSlot(limit) { return initial.length + liveCount < limit },
        unsupportedReason() { return undefined },
        async admit(point) {
          if (!oracle.has(keyOf(point))) { missing = point; throw unavailable }
          liveCount++
          return true
        },
      },
      onDecision: decision => decisions.push(decision),
      async measure(point) {
        const outcome = oracle.get(keyOf(point))
        measured.push(...outcome.scores)
        bounds.push(...outcome.rejections)
        timings.set(keyOf(point), outcome.ms)
        recordedProbeMs += outcome.ms
      },
    })
  } catch (error) {
    if (error !== unavailable) throw error
    attempted.delete(keyOf(missing))
  }
  const resolvedCount = policy.countResolvedOptimizationCoordinates(catalogue, measured, bounds)
  const stopping = search.stoppingEvidence(catalogue.length, resolvedCount, false)
  const replayComplete = !missing && (policy.isOptimizationSearchComplete(stopping) || stopping.reason === 'estimated-economic-stop')
  return {
    evidenceKind: 'recorded-evidence', sourceBinding: 'exact', recordedSearchVersion: seed.searchVersion,
    searchVersion: policy.OPTIMIZATION_SEARCH_VERSION, catalogueSize: catalogue.length,
    ...(lookaheadRefinement === undefined ? {} : { lookaheadRefinement }),
    initialMeasurements: seed.measurements.length, availableOutcomes: oracle.size, consumedOutcomes: liveCount,
    replayStop: missing ? 'missing-recorded-outcome' : stopping.reason, replayComplete, missing,
    recordedProbeMs, replayWallMs: performance.now() - began, stopping,
    optimalityCertified: false, independentValidationPerformed: false,
    decisions, choices: policy.inBudgetOptimStreamChoices(measured, cap, economics),
  }
}

/** Compare the same recorded evidence with independent solver state.
 * A common prefix has identical requested actions and revealed outcomes.
 * Beyond divergence the timing and quality are not matched comparisons. */
export async function compareSeededSearchPolicies(policy, engineModule, events, lookaheadRefinement) {
  if (!lookaheadRefinement) throw new Error('Require explicit comparison refinement options')
  const baseline = await replaySeededSearch(policy, engineModule, events)
  const experimental = await replaySeededSearch(policy, engineModule, events, lookaheadRefinement)
  const key = row => row.point ? policy.candidateEncodingKey(row.point) : null
  const a = baseline.decisions, b = experimental.decisions
  let prefix = 0
  while (prefix < Math.min(a.length,b.length) &&
    key(a[prefix]) === key(b[prefix]) && a[prefix].reason === b[prefix].reason) prefix++
  const timing = rows => {
    const timed = rows.filter(row => Number.isFinite(row.selectionTiming?.totalMs))
    return { count: timed.length, totalMs: timed.reduce((sum,row)=>sum+row.selectionTiming.totalMs,0),
      objectiveMs: timed.reduce((sum,row)=>sum+row.selectionTiming.objectiveMs,0) }
  }
  return { evidenceKind: 'matched-recorded-search-comparison', sourceBinding: 'exact',
    comparisonComplete: baseline.replayComplete && experimental.replayComplete,
    commonDecisionPrefix: prefix, commonPrefixTiming: { baseline: timing(a.slice(0,prefix)), experimental: timing(b.slice(0,prefix)) },
    firstDivergence: prefix<a.length || prefix<b.length ? { baseline: a[prefix] ?? null, experimental: b[prefix] ?? null } : null,
    baseline, experimental, optimalityCertified: false, independentValidationPerformed: false }
}

export function compareSameFamilyCatalogue(policy, { catalogue, measurements, qualityProfile, maximumOutputBytesPerSecond }) {
  const familyKeys = new Set(catalogue.map(policy.candidateFamilyKey))
  const sorted = [...catalogue].sort((a, b) => a.quality - b.quality)
  const domainKeys = new Set(sorted.map(policy.candidateEncodingKey))
  const observations = new Map(measurements.map(row => [policy.candidateEncodingKey(row), row]))
  if (familyKeys.size !== 1 || domainKeys.size !== sorted.length || observations.size !== measurements.length ||
      [...observations.keys()].some(key => !domainKeys.has(key))) {
    throw new Error('Comparison requires one exact family and unique observations in its pinned catalogue')
  }
  const qualify = rows => {
    try {
      return { decision: 'qualified-in-sampled-evidence', selected: policy.selectMeasuredCandidate(qualityProfile, rows, maximumOutputBytesPerSecond) }
    } catch (error) {
      if (!(error instanceof policy.MeasuredQualityError)) throw error
      return { decision: error.decisionStatus }
    }
  }
  const maxProbes = policy.MAX_MEASURED_CANDIDATES_PER_PRESET
  const get = point => observations.get(policy.candidateEncodingKey(point))
  const arm = (rows, missing = []) => ({
    sequence: rows.map(row => row.quality),
    observedEncodeMs: rows.length > 0 && rows.every(row => row.encodingDurationMs !== undefined)
      ? rows.reduce((total, row) => total + row.encodingDurationMs, 0) : null,
    ...(missing.length ? { decision: 'missing-catalogue-evidence', missing } : qualify(rows)),
  })

  // Traditional discrete binary boundary baseline only. An assumed ordering
  // guides its next probe, never asserts anything about skipped points.
  const binary = []
  let lower = 0, upper = sorted.length - 1
  let binaryMissing
  while (lower <= upper && binary.length < maxProbes) {
    const middle = Math.floor((lower + upper) / 2)
    const point = get(sorted[middle])
    if (!point) { binaryMissing = sorted[middle]; break }
    binary.push(point)
    if (qualify([point]).selected) lower = middle + 1
    else upper = middle - 1
  }

  const adaptiveAtBudget = (max, choose = proposals => proposals) => {
    const adaptive = []
    let missing
    while (adaptive.length < max) {
      const proposals = choose(policy.nextCandidateSearch(sorted, adaptive, qualityProfile, max), adaptive)
      if (!proposals.length) break
      for (const proposal of proposals) {
        const point = get(proposal)
        if (!point) { missing = proposal; break }
        adaptive.push(point)
      }
      if (missing) break
    }
    return arm(adaptive, missing ? [missing] : [])
  }

  const denseMissing = sorted.filter(point => !get(point))
  const exhaustive = arm(sorted.map(get).filter(Boolean), denseMissing)
  const fixedBinary = arm(binary, binaryMissing ? [binaryMissing] : [])
  const currentAdaptive = adaptiveAtBudget(maxProbes)
  const reducedAdaptive = adaptiveAtBudget(Math.min(3, maxProbes))
  // Experimental, one-proposal replacement only: leave the last probe to
  // canonical range coverage, and never cut the budget based on a trend.
  const responseAdaptive = adaptiveAtBudget(maxProbes, (proposals, observed) => {
    if (observed.length !== 3 || maxProbes < 5 || !proposals.length) return proposals
    const ordered = observed.toSorted((left, right) => left.quality - right.quality)
    if (ordered[0].quality !== sorted[0].quality || ordered.at(-1).quality !== sorted.at(-1).quality ||
        ordered.some(point => !qualify([point]).selected || !(point.encodingDurationMs > 0))) return proposals
    const rate = point => point.outputBytes / point.sampledDurationSeconds
    if (ordered.slice(1).some((row, index) => rate(row) >= rate(ordered[index]) ||
        row.vmafMean >= ordered[index].vmafMean || row.vmafP5 > ordered[index].vmafP5)) return proposals
    const endpoint = ordered.at(-1)
    // A neighbor tests the observed storage/quality trade-off near the current
    // least-byte winner. It is not a prediction about that unmeasured setting.
    const neighbor = sorted.find(row => row.quality === endpoint.quality - 1)
    return neighbor && !observed.some(row => row.quality === neighbor.quality) ? [neighbor] : proposals
  })
  const feasible = measurements.filter(row => qualify([row]).selected)
  const frontier = measurements.every(row => row.encodingDurationMs !== undefined)
    ? policy.getNonDominatedMeasuredCandidates(qualityProfile, measurements, maximumOutputBytesPerSecond) : null
  const coverage = armResult => ({
    unseenFeasible: feasible.filter(row => !armResult.sequence.includes(row.quality)).map(row => row.quality),
    unseenNonDominated: frontier?.filter(row => !armResult.sequence.includes(row.quality)).map(row => row.quality) ?? null,
  })
  const agreement = (left, right) => left.selected && right.selected
    ? policy.candidateEncodingKey(left.selected) === policy.candidateEncodingKey(right.selected) : null
  return {
    family: [...familyKeys][0], pinnedQualities: sorted.map(row => row.quality), maxProbes,
    observedWorkScope: 'sample encode durations only; not separate live arm elapsed time',
    exhaustive, fixedBinary, adaptive: currentAdaptive,
    observedFrontier: frontier,
    exploratoryBudgetComparison: denseMissing.length || currentAdaptive.missing || reducedAdaptive.missing ? null : {
      reduced: { ...reducedAdaptive, ...coverage(reducedAdaptive), matchesDense: agreement(reducedAdaptive, exhaustive) },
      current: { ...currentAdaptive, ...coverage(currentAdaptive), matchesDense: agreement(currentAdaptive, exhaustive) },
    },
    responseAdaptiveComparison: denseMissing.length || responseAdaptive.missing || currentAdaptive.missing ? null : {
      experimental: {
        ...responseAdaptive, ...coverage(responseAdaptive), matchesDense: agreement(responseAdaptive, exhaustive),
        horizonComplete: responseAdaptive.sequence.length === sorted.length,
        stop: responseAdaptive.sequence.length === sorted.length ? 'dense-domain-measured' :
          responseAdaptive.sequence.length === maxProbes ? 'candidate-budget-incomplete' : 'unresolved-policy-stop',
      },
      current: { ...currentAdaptive, ...coverage(currentAdaptive), matchesDense: agreement(currentAdaptive, exhaustive) },
    },
    comparison: denseMissing.length || binaryMissing || currentAdaptive.missing ? null : {
      binaryMatchesDense: agreement(fixedBinary, exhaustive),
      adaptiveMatchesDense: agreement(currentAdaptive, exhaustive),
    },
  }
}


export async function measureSyntheticCatalogue(policy, measurement, fixture = 'simple') {
  if (fixture !== 'simple' && fixture !== 'mixed') throw new Error('Unknown synthetic measurement fixture')
  const mixed = fixture === 'mixed'
  const directory = await createOptimStreamScratch({ mode: 'system' })
  const signal = AbortSignal.timeout(30_000)
  let phase = 'fixture generation'
  const worker = new measurement.ChildProcessMeasurementRunner()
  const run = (binary, args, abortSignal = signal, cwd) => worker.run(binary, args, abortSignal, cwd)
  try {
    const inputPath = path.join(directory, 'synthetic.mkv')
    const generator = mixed ? 'two seconds static color bars, two seconds moving testsrc2 with seeded noise, 320x180 12fps FFV1' : 'four-second testsrc2 320x180 12fps FFV1'
    const inputArgs = mixed ? [
      '-f', 'lavfi', '-i', 'smptebars=size=320x180:rate=12:duration=2',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=2',
      '-filter_complex_threads', '1', '-filter_complex',
      '[1:v]noise=alls=14:allf=t+u:all_seed=1234[n];[0:v][n]concat=n=2:v=1:a=0[v]', '-map', '[v]',
    ] : ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12']
    await run('ffmpeg', ['-v', 'error', ...inputArgs, '-t', '4', '-c:v', 'ffv1', '-threads', '1', inputPath])
    const durationMs = 4000, samplePositions = [0.25, 0.75], sampleDurationSeconds = 1
    const { sha256: sourceSha256 } = await hashOptimStreamSourceIdentity(inputPath, undefined, signal)
    const qualityProfile = 'balanced'
    const maximumOutputBytesPerSecond = (await stat(inputPath)).size / 4
    const ladder = policy.buildCandidateLadder('hevc', 'software')
    const preset = 'medium'
    const domain = ladder.filter(row => row.preset === preset)
    if (!domain.length) throw new Error('Synthetic smoke has no matching production-policy candidates')
    const low = Math.min(...domain.map(row => row.quality)), high = Math.max(...domain.map(row => row.quality))
    if (high - low > 8) throw new Error('Synthetic fixture budget exceeded')
    // The extended catalogue includes canonical search midpoints between the declared anchors.
    const catalogue = Array.from({ length: high - low + 1 }, (_, index) => ({ ...domain[0], quality: low + index }))
    const buildCandidates = rows => rows.map(row => ({ ...row, ffmpegArgs: [
      '-v', 'error', '-filter_threads', '1', '-threads', '1', '-i', '<input>', '-map', '0:v:0',
      '-c:v', 'libx265', '-preset', row.preset, '-crf', String(row.quality), '-pix_fmt', 'yuv420p',
      '-x265-params', 'pools=1:frame-threads=1:log-level=error', '<output>',
    ] }))
    const service = new measurement.MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
      run(binary, args, abortSignal, cwd) {
        return run(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...args], abortSignal, cwd)
      },
    })
    const windows = []
    const denseStartedAt = performance.now()
    const measure = (rows, windowEvidence, sourcePreparation) => service.measure({
      metricMode: 'legacy-audit',
      inputPath, outputDirectory: directory, durationMs, qualityProfile, signal,
      samplePositions, sampleDurationSeconds, retainSamples: false, candidates: buildCandidates(rows), sourcePreparation, sourceSha256,
      async onSampleMeasured(sample) {
        windowEvidence.push({
          quality: sample.quality, sampleIndex: sample.sampleIndex, frames: sample.vmafScores.length, screeningOnly: sample.screeningOnly,
          ...measurement.summarizeFrameScores(sample.vmafScores, sample.cambiScores),
          outputBytes: sample.outputBytes, encodingDurationMs: sample.encodingDurationMs,
        })
      },
      async validateSample(filePath) {
        try {
          await run('ffmpeg', ['-v', 'error', '-xerror', '-threads', '1', '-i', filePath, '-map', '0:v:0', '-f', 'null', '-'])
          return []
        } catch {
          signal.throwIfAborted()
          return ['Synthetic sample failed software decode']
        }
      },
    })
    // Reuse immutable source evidence, not encoded candidates or their scores.
    const sourcePreparation = { samples: [] }
    phase = 'dense catalogue'
    const result = await measure(catalogue, windows, sourcePreparation)
    const catalogueElapsedMs = Math.round(performance.now() - denseStartedAt)
    const arms = compareSameFamilyCatalogue(policy, { catalogue, measurements: result.candidates, qualityProfile, maximumOutputBytesPerSecond })

    let online
    if (!mixed) {
      const measured = [], onlineWindows = []
      phase = 'online search'
      const onlineStartedAt = performance.now()
      await measurement.runMeasuredSearchRounds({
        signal,
        nextRound: () => policy.nextCandidateSearch(catalogue, measured, qualityProfile, policy.MAX_MEASURED_CANDIDATES_PER_PRESET),
        async measureRound(rows) { measured.push(...(await measure(rows, onlineWindows, sourcePreparation)).candidates) },
      })
      const onlineElapsedMs = Math.round(performance.now() - onlineStartedAt)
      const selected = policy.selectMeasuredCandidate(qualityProfile, measured, maximumOutputBytesPerSecond)
      const exactMetrics = ({ outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, playbackBlockers, incompleteMeasurement }) =>
        [outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, playbackBlockers, incompleteMeasurement]
      online = {
        sequence: measured.map(candidate => candidate.quality), selected, onlineElapsedMs,
        matchesReplayTrace: JSON.stringify(measured.map(candidate => candidate.quality)) === JSON.stringify(arms.adaptive.sequence),
        sameSelectedCandidate: !!arms.adaptive.selected && policy.candidateEncodingKey(selected) === policy.candidateEncodingKey(arms.adaptive.selected),
        matchesDenseSampleMetrics: measured.every(candidate => {
          const fromDense = result.candidates.find(row => policy.candidateEncodingKey(row) === policy.candidateEncodingKey(candidate))
          return !!fromDense && JSON.stringify(exactMetrics(candidate)) === JSON.stringify(exactMetrics(fromDense))
        }),
        measurements: measured, windows: onlineWindows,
      }
    }

    phase = 'result fingerprint'
    return {
      evidenceKind: 'measured-synthetic-cpu', syntheticCase: fixture, runtimeMeasured: true, hardwareMeasured: false,
      playbackScope: 'ffmpeg software decode only; no device compatibility measured',
      qualityProfile, source: generator, maximumOutputBytesPerSecond,
      measurementFingerprint: await service.getMeasurementFingerprint(signal),
      catalogueElapsedMs,
      samplePlan: { durationMs, sourceSha256, sourceGenerator: generator, samplePositions, sampleDurationSeconds,
        startsSeconds: measurement.planMeasuredSampleWindows(durationMs, samplePositions, sampleDurationSeconds).map(window => window.startSeconds) },
      policyVersions: { measurement: policy.MEASUREMENT_VERSION, search: policy.OPTIMIZATION_SEARCH_VERSION },
      measurements: result.candidates, windows, ...arms, online,
      sameSelectedCandidate: arms.comparison?.adaptiveMatchesDense ?? null,
    }
  } catch (error) {
    if (isAbortFrom(error, signal)) throw new Error('Synthetic FFmpeg smoke timed out during ' + phase, { cause: error })
    throw error
  } finally {
    await cleanMeasurementDirectory(directory)
  }
}

const cleanMeasurementDirectory = cleanOptimStreamScratch

export async function calibrateLocalVmaf(measurement, modules, reference, distorted, start, hdr = false, grain = false, outputGrainPolicy, hdrGrainRemoval = false) {
  for (const input of [reference, distorted]) {
    if (!path.isAbsolute(input) || /^[/\\]{2}/.test(input) || !supportedFileExtensions.has(path.extname(input).toLowerCase()) || !(await lstat(input)).isFile()) {
      throw new Error('VMAF calibration requires two absolute local regular video paths')
    }
  }
  if (!(grain && start === 'auto') && (!Number.isFinite(start) || start < 0)) throw new Error('Calibration start must be a nonnegative number of seconds or auto for grain assessment')
  const identities = grain || outputGrainPolicy || hdrGrainRemoval ? await Promise.all([reference, distorted].map(input => lstat(input, { bigint: true }))) : undefined
  const dir = await createOptimStreamScratch()
  try {
    const worker = new measurement.ChildProcessMeasurementRunner()
    const service = new measurement.MeasuredOptimizationService({ getFFmpegPath: () => modules.ffmpeg }, {
      run(binary, args, signal, cwd) {
        return worker.run(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...args.flatMap(arg =>
          arg === '-i' ? ['-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2', '-threads', '1', arg] : [arg])], signal, cwd)
      },
    })
    const signal = AbortSignal.timeout(grain && start === 'auto' ? 360_000 : outputGrainPolicy || hdrGrainRemoval || grain ? 120_000 : 20_000)
    if (outputGrainPolicy) {
      const analyses = []
      for (const input of [reference, distorted]) {
        const metadata = await readProbeMetadata(measurement, modules.ffprobe, [
          '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2',
          '-show_streams', '-show_format', '-of', 'json', input,
        ], signal)
        const streams = metadata.streams.filter(stream => stream.codec_type === 'video')
        if (streams.length !== 1 || streams[0].disposition?.attached_pic) throw new Error('Completed-output assessment requires a single video stream')
        analyses.push(modules.parser.parseFFprobeOutput(input, metadata))
      }
      const [source, encoded] = analyses
      if (!source.success || !encoded.success || !source.video || !encoded.video || !Number.isFinite(source.durationMs) || source.durationMs <= 0) {
        throw new Error('Completed-output assessment requires valid media analysis')
      }
      const grainOptions = { grainPolicy: outputGrainPolicy }
      modules.grain.assertGrainPolicySource(grainOptions, source.video)
      const result = await service.assessOutputQuality({
        sourcePath: reference, outputPath: distorted, outputDirectory: dir, durationMs: source.durationMs,
        qualityProfile: 'balanced', referenceFilter: modules.grain.grainReferenceFilter(grainOptions), signal,
      }, 1)
      const finalIdentities = await Promise.all([reference, distorted].map(input => lstat(input, { bigint: true })))
      if (identities.some((identity, index) => !sameOptimStreamSourceStat(identity, finalIdentities[index]))) throw new Error('Completed-output assessment input changed during measurement')
      return { ...result, grainPolicy: outputGrainPolicy,
        sourceIdentity: await hashOptimStreamSourceIdentity(reference, identities[0], signal), encodedIdentity: await hashOptimStreamSourceIdentity(distorted, identities[1], signal),
        sourceBytes: Number(identities[0].size), encodedBytes: Number(identities[1].size) }
    }
    if (grain) {
      let av1 = false, sourceDurationMs
      for (const input of new Set([reference, distorted])) {
        const metadata = await readProbeMetadata(measurement, modules.ffprobe, [
          '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2',
          '-show_streams', '-show_format', '-of', 'json', input,
        ], signal)
        const streams = metadata.streams.filter(stream => stream.codec_type === 'video')
        if (streams.length !== 1 || streams[0].disposition?.attached_pic) {
          throw new Error('Grain assessment requires a single video stream')
        }
        if (input === distorted) av1 = streams[0].codec_name === 'av1'
        if (input === reference && start === 'auto') {
          const analysis = modules.parser.parseFFprobeOutput(input, metadata)
          if (!analysis.success || !Number.isFinite(analysis.durationMs) || analysis.durationMs <= 0) throw new Error('Automatic grain assessment requires known source duration')
          sourceDurationMs = analysis.durationMs
        }
      }
      const result = start === 'auto'
        ? await service.assessGrainWindows(modules.ffmpeg, reference, distorted, dir, sourceDurationMs, signal, av1)
        : await service.compareGrainVmaf(modules.ffmpeg, reference, distorted, dir, start, signal, av1)
      const measurementFingerprint = await service.getMeasurementFingerprint(signal)
      const finalIdentities = await Promise.all([reference, distorted].map(input => lstat(input, { bigint: true })))
      if (identities.some((identity, index) => !sameOptimStreamSourceStat(identity, finalIdentities[index]))) throw new Error('Grain assessment input changed during measurement')
      return { ...result, measurementFingerprint, sourceIdentity: await hashOptimStreamSourceIdentity(reference, identities[0], signal), encodedIdentity: await hashOptimStreamSourceIdentity(distorted, identities[1], signal),
        sourceBytes: Number(identities[0].size), encodedBytes: Number(identities[1].size) }
    }
    if (hdr) {
      for (const input of new Set([reference, distorted])) {
        const metadata = await readProbeMetadata(measurement, modules.ffprobe, [
          '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2',
          '-show_streams', '-show_format', '-of', 'json', input,
        ], signal)
        const videoStreams = metadata.streams.filter(stream => stream.codec_type === 'video')
        const analysis = modules.parser.parseFFprobeOutput(input, metadata)
        if (videoStreams.length !== 1 || videoStreams[0].disposition?.attached_pic ||
          analysis.video?.hdrFormat !== 'HDR10' || analysis.video.dolbyVisionProfile !== undefined) {
          throw new Error('HDR VMAF calibration requires a single HDR10 video stream and excludes Dolby Vision, HDR10+, and HLG')
        }
      }
      const result = await service.measureHdrVmaf(modules.ffmpeg, reference, distorted, dir, start, signal, hdrGrainRemoval)
      if (!hdrGrainRemoval) return result
      const finalIdentities = await Promise.all([reference, distorted].map(input => lstat(input, { bigint: true })))
      if (identities.some((identity, index) => !sameOptimStreamSourceStat(identity, finalIdentities[index]))) throw new Error('HDR grain assessment input changed during measurement')
      return { ...result, sourceIdentity: await hashOptimStreamSourceIdentity(reference, identities[0], signal), encodedIdentity: await hashOptimStreamSourceIdentity(distorted, identities[1], signal) }
    }
    return await service.compareSdrVmafModels(modules.ffmpeg, reference, distorted, dir, start, signal)
  } finally {
    await cleanMeasurementDirectory(dir)
  }
}

/** Time from the existing sample check, not decoder throughput or target playback. */
export function summarizeSoftwareDecodeChecks(checks) {
  const passed = checks.filter(check => check.status === 'passed')
  const successfulCheckWallMs = passed.reduce((total, check) => total + check.wallMs, 0)
  const successfulPlannedSampleSeconds = passed.reduce((total, check) => total + check.plannedSampleSeconds, 0)
  return {
    completed: checks.length, passed: passed.length, failed: checks.length - passed.length,
    successfulCheckWallMs, successfulPlannedSampleSeconds,
    ...(successfulPlannedSampleSeconds > 0 ? { wallMsPerPlannedSampleSecond: successfulCheckWallMs / successfulPlannedSampleSeconds } : {}),
  }
}

/** Trace each export stage separately, without permitting publication after cancellation. */
export async function runLocalExportStage(stage, signal, trace, work) {
  const startedAt = performance.now()
  trace?.('export-stage-start', { stage })
  try {
    signal.throwIfAborted()
    const result = await work()
    signal.throwIfAborted()
    trace?.('export-stage-end', { stage, status: 'completed', wallMs: Math.round(performance.now() - startedAt) })
    return result
  } catch (error) {
    trace?.('export-stage-end', { stage, status: error?.name === 'TimeoutError' ? 'timed-out' : 'failed',
      wallMs: Math.round(performance.now() - startedAt), reason: error?.message ?? String(error) })
    throw error
  }
}

/** Explicit append-only evidence file. Never replace an earlier capture;
 * records are provisional until the final source identity is rechecked.
 * Sync each completed arm before starting the next one. */
export async function withComparisonCheckpoint(file, work, contract) {
  if (file === undefined) return work(async () => {})
  if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file))
    throw new Error('Comparison checkpoint requires an absolute local file')
  let previous
  const handle = await open(file, 'wx').catch(async error => {
    if (!contract || error.code !== 'EEXIST') throw error
    previous = await lstat(file, { bigint: true })
    if (!previous.isFile() || previous.nlink !== 1n) throw new Error('Invalid comparison checkpoint file')
    return open(file, 'r+')
  })
  try {
    let records = []
    if (previous) {
      if (!sameOptimStreamSourceStat(previous, await handle.stat({ bigint: true }))) throw new Error('Checkpoint changed')
      const content = await handle.readFile('utf8')
      if (!content.endsWith('\n')) throw new Error('Incomplete comparison checkpoint record')
      const [start, ...rows] = content.slice(0, -1).split('\n').map(JSON.parse)
      if (start.event !== 'comparison-start' || start.sourceIdentity?.sha256 !== contract.sourceIdentity.sha256 ||
          start.sourceIdentity?.bytes !== contract.sourceIdentity.bytes ||
          JSON.stringify(start.plannedArms) !== JSON.stringify(contract.plannedArms) ||
          (start.searchBudgetMs !== undefined && (start.searchBudgetMs !== contract.searchBudgetMs ||
            start.searchVersion !== contract.searchVersion || start.measurementVersion !== contract.measurementVersion)))
        throw new Error('Incompatible comparison checkpoint')
      const [firstCompleted] = rows.filter(row => row.event === 'comparison-arm-completed')
      records = rows.map(({ event, solverKind, sampling, report }, index) => {
        const arm = contract.plannedArms[index]
        if (event !== 'comparison-arm-completed' || !arm || solverKind !== arm.solverKind || sampling !== arm.sampling ||
            report?.solverKind !== solverKind || report.experiment?.sampling !== sampling ||
            report.searchBudgetMs !== contract.searchBudgetMs || report.searchVersion !== contract.searchVersion ||
            report.measurementVersion !== contract.measurementVersion ||
            optimStreamReportBinding(report, { ...contract, measurementScope: report.measurementScope }) !== 'exact' ||
            (start.searchBudgetMs !== undefined && (!report.comparisonCatalogueKey ||
              report.comparisonCatalogueKey !== firstCompleted?.report.comparisonCatalogueKey)) ||
            (!Array.isArray(report.comparisonCatalogue) && !report.comparisonCataloguePacked) ||
            (report.comparisonCataloguePacked && JSON.stringify(report.comparisonCataloguePacked) !== JSON.stringify(firstCompleted?.report.comparisonCataloguePacked)) ||
            (report.comparisonCatalogue && JSON.stringify(report.comparisonCatalogue) !== JSON.stringify(firstCompleted?.report.comparisonCatalogue)) ||
            !report.comparisonSeed ||
            JSON.stringify(report.comparisonSeed) !== JSON.stringify(firstCompleted?.report.comparisonSeed) ||
            (sampling === 'native' && report.measurementScope !== firstCompleted?.report.measurementScope))
          throw new Error('Invalid or terminal comparison checkpoint receipt')
        const hydratedReport = report.comparisonCataloguePacked && !report.comparisonCatalogue
          ? { ...report, comparisonCatalogue: unpackReplayCatalogue(report.comparisonCataloguePacked) }
          : report
        return { solverKind, sampling, report: hydratedReport }
      })
    }
    let size = previous?.size ?? 0n
    const append = async record => {
      if ((await handle.stat({ bigint: true })).size !== size) throw new Error('Checkpoint changed during comparison')
      const line = JSON.stringify(record) + '\n'
      await handle.writeFile(line, 'utf8')
      await handle.sync()
      size += BigInt(Buffer.byteLength(line))
    }
    if (contract && !previous) await append({ event: 'comparison-start', ...contract, sourceVerification: 'provisional' })
    return await work(append, records)
  } finally {
    await handle.close()
  }
}

/** One comparison operation, not a persistent mutable-file digest cache.
 * Every arm has an independent search budget and isolated observations. */
export async function compareLocalSolvers(policy, measurement, modules, sourcePath) {
  const started = performance.now()
  if (!path.isAbsolute(sourcePath) || !supportedFileExtensions.has(path.extname(sourcePath).toLowerCase()))
    throw new Error('Solver comparison requires an absolute local video path')
  const input = await lstat(sourcePath, { bigint: true })
  if (!input.isFile()) throw new Error('Solver comparison requires a regular source file')
  const hashStarted = performance.now()
  const identity = await resolveOptimStreamSourceIdentity(sourcePath, { expectedStat: input, expectedSha256: modules.options.expectedSourceSha256 })
  const initialHashWallMs = performance.now() - hashStarted
  const session = { sourcePath, input, identity }
  const solverKinds = modules.options.comparisonSolverKinds ?? modules.solver.optimizationSolverKinds
  const arms = [...solverKinds.map(solverKind => ({ solverKind, sampling: 'native' })),
    ...(modules.options.comparisonIncludeEqualGap === false ? [] : [{ solverKind: 'current-adaptive', sampling: 'equal-gap' }])]
  const checkpointFile = modules.options.comparisonCheckpoint
  const contract = { sourceIdentity: identity, plannedArms: arms, searchBudgetMs: modules.options.timeoutSeconds * 1000,
    searchVersion: policy.OPTIMIZATION_SEARCH_VERSION, measurementVersion: policy.MEASUREMENT_VERSION }
  return withComparisonCheckpoint(checkpointFile, async (checkpoint, results = []) => {
    const resumedArms = results.length
    session.nativeScope = results[0]?.report.measurementScope
    session.catalogueKey = results[0]?.report.comparisonCatalogueKey
    session.catalogue = results[0]?.report.comparisonCatalogue
    session.seed = results[0]?.report.comparisonSeed
    session.seedKey = results[0]?.report.measurementCache?.seedKey
    session.cold = results[0]?.report.measurementCache?.status === 'disabled'
    let failure
    for (const arm of arms.slice(resumedArms)) {
      const trace = modules.options.trace && (event => modules.options.trace({ ...event, arm }))
      let report
      try {
        report = await measureLocalVideo(policy, measurement, {
          ...modules, comparisonSession: session,
          options: { ...modules.options, solverKind: arm.solverKind, experiment: arm, trace },
          measurementExperiment: arm.sampling === 'equal-gap' ? { tuningWindowPlanner: modules.equalGapPlanner } : {},
        }, sourcePath)
      } catch (error) {
        failure = { arm, name: error?.name, reason: error?.message ?? String(error),
          ...(error instanceof measurement.MediaProcessExitError ? { code: error.code, signal: error.signal } : {}) }
        await checkpoint({ event: 'comparison-arm-failed', ...failure, sourceVerification: 'provisional' })
        // Do not continue a failed comparison or convert a process failure
        // into candidate-local evidence. Unconfirmed termination and other
        // integrity failures still propagate to the caller.
        if (!(error instanceof measurement.MediaProcessExitError)) throw error
        break
      }
      if (report.decision === 'unsupported-scoring-domain') {
        failure = { arm, reason: report.decision, scoringEligibility: report.scoringEligibility }
        await checkpoint({ event: 'comparison-arm-failed', ...failure, sourceVerification: 'provisional' })
        break
      }
      const row = { ...arm, report: { ...compactComparisonReport(report), comparisonCatalogueKey: session.catalogueKey,
        comparisonCatalogue: session.catalogue, comparisonSeed: session.seed } }
      results.push(row)
      await checkpoint({ event: 'comparison-arm-completed', ...arm,
        report: compactComparisonCheckpointReport(report, session.catalogue), sourceVerification: 'provisional' })
    }
    if (!sameOptimStreamSourceStat(input, await lstat(sourcePath, { bigint: true })))
      throw new Error('Source metadata changed during solver comparison; discard all arm results')
    // The immutable catalogue and seed are comparison-level evidence. Keep one
    // copy in the durable result instead of repeating them in every arm.
    const resultRows = results.map(({ report, ...arm }) => {
      const { comparisonCatalogue: _comparisonCatalogue, comparisonSeed: _comparisonSeed, ...compactReport } = report
      return { ...arm, report: compactReport }
    })
    const result = { evidenceKind: 'live-solver-comparison', sourceIdentity: identity, sourceHashReads: 1,
      initialHashWallMs, resumedArms, totalWallMs: performance.now() - started,
      executionMode: 'serial-independent-searches', catalogueKey: session.catalogueKey, partial: Boolean(failure) || results.some(row => row.report.partial),
      ...(session.catalogue ? { comparisonCatalogue: session.catalogue } : {}),
      ...(session.seed ? { comparisonSeed: session.seed } : {}),
      ...(failure ? { failure } : {}), results: resultRows }
    await checkpoint({ event: 'comparison-end', sourceIdentity: identity, sourceVerification: 'verified-by-stat',
      completedArms: results.length, plannedArms: arms.length, partial: result.partial })
    return result
  }, contract)
}

/** Preserve exact per-family report evidence, using one grouping pass
 * and one coordinate scan instead of rescanning every observation per family. */
export function summarizeSolverDomains(policy, encoders, families, measured, rejections, unsupportedKeys) {
  const group = rows => {
    const result = new Map()
    for (const row of rows) {
      const key = policy.candidateFamilyKey(row)
      const qualities = result.get(key) ?? new Set()
      qualities.add(row.quality)
      result.set(key, qualities)
    }
    return result
  }
  const observed = group(measured), oversized = group(rejections)
  return [...families.values()].map(rows => {
    const { encoder, gpuId, preset, measuredRateControlMode, measuredBitDepth, measuredEncoderControl } = rows[0]
    const family = policy.candidateFamilyKey(rows[0])
    const tested = observed.get(family) ?? new Set(), provenOversized = oversized.get(family) ?? new Set()
    const unsupportedQualityCoordinates = [], unmeasuredQualityCoordinates = []
    for (const point of rows) {
      if (unsupportedKeys.has(policy.candidateEncodingKey(point))) unsupportedQualityCoordinates.push(point.quality)
      else if (!tested.has(point.quality) && !provenOversized.has(point.quality)) unmeasuredQualityCoordinates.push(point.quality)
    }
    return {
      targetCodec: encoders[encoder].codec, encoder, gpuId, preset, measuredRateControlMode, measuredBitDepth, measuredEncoderControl,
      measuredQualities: [...tested],
      ...(provenOversized.size ? { sampledSavingsRejectedQualities: [...provenOversized] } : {}),
      unsupportedQualityCoordinates, unmeasuredQualityCoordinates,
      stop: unmeasuredQualityCoordinates.length ? 'unscored-coordinates' : 'configured-family-exhausted',
    }
  })
}

export async function measureLocalVideo(policy, measurement, modules, sourcePath) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || /^[/\\]{2}/.test(sourcePath)) {
    throw new Error('--measure-file requires an absolute local file path')
  }
  if (!supportedFileExtensions.has(path.extname(sourcePath).toLowerCase())) {
    throw new Error('Standalone measurement supports local MKV, MP4 or WebM files only')
  }
  const traceStarted = performance.now()
  const trace = modules.options.trace && ((event, details) => modules.options.trace({
    traceSchema: 2, event, file: path.basename(sourcePath), elapsedMs: Math.round(performance.now() - traceStarted), ...details,
  }))
  trace?.('preflight', { stage: 'source-probe' })
  const input = await lstat(sourcePath, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('The input file does not exist')
    throw error
  })
  if (!input.isFile()) throw new Error('The input must be an existing regular file, not a link or directory')
  const sourceUnchanged = async () => sameOptimStreamSourceStat(input, await lstat(sourcePath, { bigint: true }))
  const output = modules.options.encodeTo
  const outputExtension = output ? path.extname(output).toLowerCase() : '.mkv'
  if (output) {
    if (!path.isAbsolute(output) || /^[/\\]{2}/.test(output) || !['.mkv', '.mp4'].includes(outputExtension)) {
      throw new Error('--encode-to requires a new absolute local MKV or MP4 file path')
    }
    if (!(await lstat(path.dirname(output))).isDirectory()) throw new Error('Output parent must be an existing directory, not a link')
    const existing = await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (existing) throw new Error('Output already exists; refusing to overwrite')
  }
  trace?.('preflight', { stage: 'source-identity' })
  const identityStartedAt = performance.now()
  const session = modules.comparisonSession
  if (session && (session.sourcePath !== sourcePath || !sameOptimStreamSourceStat(session.input, input)))
    throw new Error('Source changed between solver arms')
  // The expected digest is a verification contract. Compute one actual
  // identity for this process before accepting it.
  const sourceIdentity = await resolveOptimStreamSourceIdentity(sourcePath, {
    expectedStat: input,
    expectedSha256: modules.options.expectedSourceSha256,
    sessionIdentity: session?.identity,
  })
  trace?.('preflight', { stage: 'source-identity-complete', reused: Boolean(session),
    wallMs: Math.round(performance.now() - identityStartedAt), bytes: sourceIdentity.bytes })
  let signal = AbortSignal.timeout(10_000)
  const formats = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2'
  const localInput = ['-protocol_whitelist', 'file', '-format_whitelist', formats]
  const ffmpegRunner = new measurement.ChildProcessMeasurementRunner()
  const probe = file => readProbeMetadata(measurement, modules.ffprobe,
    ['-v', 'error', ...localInput, '-show_format', '-show_streams', '-of', 'json', file], signal)
  const metadataStartedAt = performance.now()
  const metadata = session?.metadata ?? await probe(sourcePath)
  if (session) session.metadata = metadata
  trace?.('preflight', { stage: 'source-metadata-complete', wallMs: Math.round(performance.now() - metadataStartedAt) })
  const videos = metadata.streams.filter(stream => stream.codec_type === 'video')
  const [video] = videos
  if (videos.length !== 1 || video.disposition?.attached_pic || !['yuv420p', 'yuv420p10le'].includes(video.pix_fmt)) {
    throw new Error('Standalone measurement requires one native 8-bit or 10-bit 4:2:0 video stream without attached artwork')
  }
  const analysis = modules.parser.parseFFprobeOutput(sourcePath, metadata)
  const qualityProfile = 'balanced'
  const grainPolicy = modules.grain.grainPolicy(modules.options)
  const referenceFilter = modules.grain.grainReferenceFilter({ grainPolicy })
  modules.grain.assertGrainPolicySource({ grainPolicy }, analysis.video)
  const capture = modules.options.capture
  const legacyCapture = capture?.metric === 'legacy-audit'
  if (legacyCapture && grainPolicy === 'remove') throw new Error('Legacy capture cannot change the original grain reference')
  const metricMode = legacyCapture ? 'legacy-audit' : 'automatic'
  const nativeBitDepth = video.pix_fmt === 'yuv420p' ? 8 : 10
  if (!Number.isFinite(analysis.durationMs) || analysis.durationMs < 2000 || !analysis.video?.frameRate ||
      analysis.video.bitDepth !== nativeBitDepth) {
    throw new Error('Standalone measurement requires at least two seconds, known frame rate, and verified native bit depth')
  }
  if (analysis.video.dolbyVisionProfile !== undefined ||
      (analysis.video.hdrFormat && !['SDR', 'HDR10', 'PQ'].includes(analysis.video.hdrFormat))) {
    throw new Error('Standalone measurement does not encode Dolby Vision, HDR10+, HLG, or unrecognized HDR formats')
  }
  if (legacyCapture && (nativeBitDepth !== 8 || ['smpte2084', 'arib-std-b67'].includes(video.color_transfer))) {
    throw new Error('Legacy benchmark capture is limited to 8-bit SDR evidence')
  }
  // Explicit diagnostics have their own bounded execution, outside search.
  // Native encoder grain estimation is exercised by measured candidates.
  const sourceNoise = modules.options.noiseDiagnostics
    ? await modules.noise.detectSourceNoise(ffmpegRunner, modules.ffmpeg, sourcePath,
      { width: video.width, height: video.height, durationMs: analysis.durationMs,
        pixelFormat: video.pix_fmt, index: video.index }, undefined, modules.options.libaomNoiseModel ? {
        executable: modules.options.libaomNoiseModel, fps: video.avg_frame_rate,
      } : undefined)
    : undefined
  let metricBasis
  if (!legacyCapture) {
    try {
      metricBasis = measurement.resolveOptimizationMetricBasis({
        width: video.width, height: video.height, pixelFormat: video.pix_fmt, colorTransfer: video.color_transfer,
        colorPrimaries: video.color_primaries, colorSpace: video.color_space, colorRange: video.color_range,
      })
    } catch (error) {
      if (error?.name !== 'OptimizationMetricEligibilityError' || !error.reason?.code) throw error
      if (!await sourceUnchanged()) throw new Error('The input changed during source analysis')
      trace?.('source-not-scored', { reason: error.reason })
      return {
        evidenceKind: 'local-file-samples', decision: 'unsupported-scoring-domain', scoringEligibility: error.reason,
      sourceIdentity, ...(sourceNoise ? { sourceNoise } : {}), qualityAcceptance: { evaluated: false }, measurements: [],
        qualityChoices: policy.summarizeMeasuredOptimizationQualityChoices({
          candidates: [], complete: false, unavailableReason: 'unsupported-scoring-domain',
        }),
        ...(output ? { encoding: { status: 'not-qualified' } } : {}),
      }
    }
  }
  if (metricBasis && (metricBasis.domain === 'hdr10') !== (['HDR10', 'PQ'].includes(analysis.video.hdrFormat))) {
    throw new Error('Encoded input HDR signaling and the scoring route disagree')
  }
  const absoluteQualityUnestablished = metricBasis?.qualityContract === 'uncalibrated'
  const targetCodecs = modules.codec.OPTIMIZATION_VIDEO_CODECS.map(codec => codec.value)
    .filter(codec => !modules.codec.isSameVideoCodec(analysis.video.codec, codec))
  trace?.('preflight', { stage: 'encoder-capabilities', targetCodecs })
  const { snapshot, fingerprint } = await modules.capabilities()
  // The catalogue is a pure expansion of the verified device snapshot and the
  // current policy. Only those durable inputs and actual probes need persistence.
  let catalogue = targetCodecs.flatMap(codec => {
    const devices = modules.eligibility.verifiedOptimizationDevices(codec, snapshot)
      .filter(device => modules.grain.supportsGrainPolicyEncoder(device.encoder, grainPolicy))
    const eligible = policy.buildJointComparisonLadder(codec, devices, true)
    return policy.buildMeasuredSearchCatalogue(eligible.map(point => ({ ...point, measuredBitDepth: nativeBitDepth })))
  })
  if (!catalogue.length) throw new Error('No verified encoder supports a legal target codec for this source')
  if (!legacyCapture) {
    catalogue = policy.buildOptimStreamControlCatalogue(catalogue, nativeBitDepth, metricBasis?.domain === 'sdr', grainPolicy)
  }
  if (capture) catalogue = resolveBenchmarkCapturePoints(policy, catalogue, capture.points, nativeBitDepth)
  const qualification = process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION === '1'
  const calibrationPath = process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION
  const experimentalMeasurement = modules.measurementExperiment
  if (experimentalMeasurement && (capture || output || qualification || calibrationPath)) {
    throw new Error('Experimental measurement components are restricted to measurement-only search')
  }
  if (qualification || calibrationPath) {
    if (qualification && calibrationPath || capture || output || modules.deviceScheduler ||
      modules.options.timeoutSeconds !== undefined || modules.options.solverKind || grainPolicy !== 'preserve') {
      throw new Error('Adaptive qualification/calibration requires isolated fresh default CLI search, preserve grain, no output, no time cap or explicit solver/seed')
    }
    // Freeze the candidate order for both qualification replay and live use.
    catalogue.sort((a,b) => policy.candidateEncodingKey(a).localeCompare(policy.candidateEncodingKey(b)))
  }
  // A comparison must use one immutable candidate catalogue across arms and
  // process restarts. Cache growth may otherwise add controls between arms.
  if (session) {
    session.catalogue ??= structuredClone(catalogue)
    catalogue = structuredClone(session.catalogue)
  }
  const controlPreflight = []
  const retainedStreams = metadata.streams.filter(stream => stream.codec_type !== 'video')
  if (output && retainedStreams.some(stream => !['audio', 'subtitle'].includes(stream.codec_type))) {
    throw new Error('CLI encode supports retaining audio and subtitle streams only; other streams require app review')
  }
  const knownRetainedRates = retainedStreams.every(stream => Number(stream.bit_rate) > 0 && Number.isFinite(Number(stream.bit_rate)))
  let retainedBytesPerSecond = knownRetainedRates
    ? retainedStreams.reduce((sum, stream) => sum + Number(stream.bit_rate) / 8, 0) : undefined
  let retainedRateEvidence = knownRetainedRates ? 'stream-metadata' : 'unmeasured'
  // Candidate probes are video-only. When streams are not being retained by
  // this optimization-only run, they must not trigger an O(file-size) scan.
  // Encode-to output remains responsible for exact final-container accounting.
  const maximumOutputBytesPerSecond = Number(input.size) * 1000 / analysis.durationMs -
    (output && retainedBytesPerSecond !== undefined ? retainedBytesPerSecond : 0)
  const searchBudgetMs = modules.options.timeoutSeconds === undefined
    ? capture ? policy.OPTIMSTREAM_DEFAULT_SEARCH_BUDGET_MS : undefined
    : modules.options.timeoutSeconds * 1_000
  const captureBudget = capture ? createOptimizationTimeBudget(searchBudgetMs, { reserveFinalist: false }) : undefined
  signal = captureBudget?.validationSignal ?? AbortSignal.timeout(10_000)
  const contentSha256 = capture && !legacyCapture
    ? sourceIdentity.sha256
    : undefined
  // Solver comparisons use a wider, fixed panel so a title-level result does
  // not depend on the production three-window sample. This is automatic for
  // comparisons and remains part of the measurement scope and cache key.
  const samplePositions = capture?.positions ?? (modules.options.compareSolvers
    ? Object.freeze([0.10, 0.30, 0.50, 0.70, 0.90])
    : modules.config.transcoding.samplePositions)
  const sampleDurationSeconds = capture?.durationSeconds ?? modules.config.transcoding.searchSampleDurationSeconds
  const sourcePreparation = { samples: [] }
  const workspaceMode = capture || qualification || calibrationPath ? 'system' : modules.options.experiment?.workspace ?? 'auto'
  const minimumFreeBytes = Math.ceil(Math.max(0, maximumOutputBytesPerSecond) *
    Math.min(analysis.durationMs / 1000, sampleDurationSeconds * samplePositions.length))
  const directory = await createOptimStreamScratch({ mode: workspaceMode, minimumFreeBytes })
  const workspaceDevice = String((await stat(directory, { bigint: true })).dev)
  trace?.('preflight', { stage: 'scratch-workspace', mode: workspaceMode, device: workspaceDevice })
  const referenceClips = capture ? undefined : measurement.createMeasurementReferenceCache(directory)
  let terminationUnconfirmed = false
  try {
    const runner = {
      run(binary, args, requestSignal, cwd) {
        const scopedArgs = args.flatMap(arg => arg === '-i' ? [...localInput, arg] : [arg])
        // Only fixed captures retain the isolated single-thread experimental
        // configuration. Normal CLI and desktop use the same native CPU budget.
        const executionArgs = capture ? ['-filter_threads', '1', '-filter_complex_threads', '1',
          ...measurement.withSingleThreadX265Pool(scopedArgs.map((arg, index) => scopedArgs[index - 1] === '-threads' ? '1' : arg))] : scopedArgs
        return ffmpegRunner.run(binary, executionArgs, requestSignal ?? signal, cwd)
      },
    }
    // Forward the existing measurement authority's diagnostics to the local trace.
    // Do not collect or serialize them when tracing is disabled.
    const measurementLog = level => (source, message, ...details) =>
      trace('measurement-diagnostic', { level, source, message, details })
    const service = new measurement.MeasuredOptimizationService({ getFFmpegPath: () => modules.ffmpeg,
      ...(trace ? { log: { debug: measurementLog('debug'), info: measurementLog('info'), error: measurementLog('error') } } : {}),
    }, runner, experimentalMeasurement)
    trace?.('preflight', { stage: 'measurement-fingerprint' })
    const { fingerprint: measurementFingerprint, ffmpegVersion } = await service.getMeasurementToolEvidence(signal)
    const optionsFor = row => {
      if (legacyCapture && row.measuredBitDepth !== nativeBitDepth) throw new Error('The candidate depth is outside the verified native-depth lane')
      return modules.command.TranscodeCommandFactory.resolveMeasuredCandidateOptions(row, snapshot.gpus, {
        grainPolicy, targetContainer: outputExtension.slice(1), optimizationMode: 'transcode',
        encoderPolicy: row.gpuId === undefined ? 'software' : 'hardware',
      })
    }
    const planningStarted = performance.now()
    const searchWindows = await service.planTuningWindows({ inputPath: sourcePath, durationMs: analysis.durationMs,
      positions: samplePositions, windowSeconds: sampleDurationSeconds, signal })
    const samplingPlanWallMs = performance.now() - planningStarted
    if (session && !session.auditPlan) {
      const nativeWindows = measurement.planMeasuredSampleWindows(analysis.durationMs, samplePositions, sampleDurationSeconds)
      const equalGapWindows = await modules.equalGapPlanner.plan({ inputPath: sourcePath, durationMs: analysis.durationMs,
        positions: samplePositions, windowSeconds: sampleDurationSeconds, signal })
      const excluded = [...nativeWindows.map((window, i) => ({ ...window, label: `native-tuning-${i + 1}` })),
        ...equalGapWindows.map((window, i) => ({ ...window, label: `equal-gap-tuning-${i + 1}` }))]
      session.auditPlan = independentComparisonPlan(measurement, analysis.durationMs, FINALIST_VALIDATION_POSITIONS,
        FINALIST_VALIDATION_WINDOW_SECONDS, excluded)
      if (!session.auditPlan.independent) throw new Error('No independent common solver-comparison holdout fits the declared sample budget')
    }
    const controlWindow = searchWindows[0]
    const smokeControl = (point, requestSignal) => {
      const options = optionsFor(point)
      return service.verifyEncoderFrameProduction(point,
        modules.command.TranscodeCommandFactory.buildMeasuredAdmissionTemplate(options, analysis),
        sourcePath, controlWindow, requestSignal)
    }
    const families = Map.groupBy(catalogue, policy.candidateFamilyKey)
    const commandFor = row => {
      const options = optionsFor(row)
      return modules.command.TranscodeCommandFactory.buildMeasuredCandidateTemplate(options, analysis, outputExtension)
    }
    const observableCandidate = candidate => {
      const evidence = { ...candidate }
      delete evidence.samplePaths
      return evidence
    }
    if (modules.options.qsvDiagnostic) {
      const { point: requested, startSeconds, durationSeconds } = modules.options.qsvDiagnostic
      const [point] = resolveBenchmarkCapturePoints(policy, catalogue, [requested], nativeBitDepth)
      if (metricBasis?.domain !== 'sdr' || startSeconds + durationSeconds > analysis.durationMs / 1000)
        throw new Error('QSV diagnostic requires an in-bounds SDR sample window')
      const diagnosticSignal = AbortSignal.timeout(searchBudgetMs)
      const windows = [{ startSeconds, durationSeconds }]
      const preparation = { samples: [] }
      const arms = []
      for (const softwareDecode of [false, true]) {
        diagnosticSignal.throwIfAborted()
        const route = softwareDecode ? 'software-decode-upload' : process.platform === 'win32' ? 'd3d11va-hardware-decode-qsv-map' : 'qsv-hardware-decode'
        const template = modules.command.TranscodeCommandFactory.buildMeasuredCandidateTemplate(
          { ...optionsFor(point), qsvDiagnosticSoftwareDecode: softwareDecode }, analysis, outputExtension)
        const decoded = [], samples = []
        const started = performance.now()
        trace?.('qsv-diagnostic-start', { route, point, windows, template })
        const result = await service.measure({
          metricMode: 'automatic', sourceSha256: sourceIdentity.sha256, sourcePreparation: preparation,
          inputPath: sourcePath, outputDirectory: directory, outputExtension, durationMs: analysis.durationMs,
          signal: diagnosticSignal, retainSamples: false, samplePositions: [.5], sampleDurationSeconds: durationSeconds,
          sampleWindows: windows, allowSdrBitDepthChange: true, candidates: [{ ...point, ffmpegArgs: template }],
          onSampleSoftwareDecode: receipt => decoded.push(receipt),
          onSampleScored: ({ sampleIndex, outputBytes, vmafScores, cambiScores, encodingDurationMs, grainDiagnostic }) =>
            samples.push({ sampleIndex, outputBytes, vmafScores, cambiScores, encodingDurationMs, grainDiagnostic }),
        })
        const candidates = result.candidates.map(observableCandidate)
        const arm = { route, template, samples, candidates, decoded, wallMs: performance.now() - started }
        arms.push(arm)
        trace?.('qsv-diagnostic-result', arm)
      }
      if (!await sourceUnchanged()) throw new Error('The input changed during QSV diagnosis')
      return { evidenceKind: 'qsv-decode-route-diagnostic', sourceIdentity, point, windows, measurementFingerprint,
        metricBasis, capabilityFingerprint: fingerprint, referenceRoute: 'direct-source', arms,
        qualityAcceptance: { evaluated: false }, publicationQualified: false }
    }
    const traceScores = (phase, point, result, wallMs, dispatchWallMs) => trace?.('probe-result', { phase, point, probeWallMs: wallMs, dispatchWallMs,
      scores: result.candidates.map(candidate => compactTraceCandidate(observableCandidate(candidate))), savingsRejections: result.sampledSavingsRejections ?? [] })
    const softwareDecodeByProbe = []
    const measureRows = async (rows, { positions, durationSeconds, preparation, requestSignal, maximumSampleRate, onSourcePrepared, phase = 'tuning' }) => {
      // Local search and audit both submit a single coordinate and visit its windows in planner order.
      const windows = phase === 'tuning' ? searchWindows :
        measurement.planMeasuredSampleWindows(analysis.durationMs, positions, durationSeconds)
      const checks = []
      try {
        const result = await service.measure({
          metricMode, referenceFilter, sourceSha256: sourceIdentity.sha256,
          inputPath: sourcePath, outputDirectory: directory, durationMs: analysis.durationMs,
          outputExtension, sourcePreparation: preparation, referenceClips, signal: requestSignal,
          onSourcePrepared: async evidence => {
            trace?.('source-preparation', { phase, identity: evidence.identity, samples: evidence.samples.length })
            await onSourcePrepared?.(evidence)
          },
          onProgress: trace && (stage => trace('probe-stage', { phase, point: policy.candidateEncodingKey(rows[0]), stage })),
          allowSdrBitDepthChange: metricBasis?.domain === 'sdr',
          captureQualityWindows: phase === 'audit',
          onSampleScored: trace && (sample => {
            const { sampleIndex, metricBasis, outputBytes, encodingDurationMs, screeningOnly, vmafScores, cambiScores,
              sourceSelfVmaf, sourceCambiMean, grainDiagnostic } = sample
            const scoreSummary = measurement.summarizeFrameScores(vmafScores, cambiScores)
            trace('sample-scores', { phase, point: policy.candidateEncodingKey(rows[0]), sampleIndex, window: windows[sampleIndex],
              model: metricBasis?.model, outputBytes, encodingDurationMs, screeningOnly, frames: vmafScores.length,
              ...scoreSummary, sourceSelfVmaf, sourceCambiMean,
              ...(grainDiagnostic?.structural ? { structural: grainDiagnostic.structural } : {}) })
          }),
          samplePositions: positions, sampleDurationSeconds: durationSeconds, sampleWindows: windows, qualityProfile, retainSamples: false,
          maximumSampleOutputBytesPerSecond: maximumSampleRate,
          candidates: rows.map(row => ({ ...row, ffmpegArgs: commandFor(row) })),
          onSampleSoftwareDecode: ({ sampleIndex, status, wallMs }) => {
            const window = windows[sampleIndex]
            if (window) checks.push({ status, wallMs, plannedSampleSeconds: window.durationSeconds, mode: 'combined-inspection' })
          },
          /* Historical standalone captures keep their original separate decode timing. */
          ...(capture ? { onSampleSoftwareDecode: undefined, async validateSample(filePath) {
            const started = performance.now()
            const record = status => {
              const window = windows[checks.length]
              if (window) checks.push({ status, wallMs: performance.now() - started, plannedSampleSeconds: window.durationSeconds })
            }
            try {
              await runner.run(modules.ffmpeg, ['-v', 'error', '-xerror', '-threads', '1', '-i', filePath, '-map', '0:v:0', '-f', 'null', '-'], requestSignal)
              record('passed')
              return []
            } catch (error) {
              if (!measurement.isMediaDecodeFailure(error)) throw error
              record('failed')
              return ['Sample failed software decode: ' + error.stderr.trim()]
            }
          } } : {}),
        })
        if (metricBasis && !policy.sameOptimizationMetricContract(metricBasis, result.metricBasis)) {
          throw new Error('Decoded sample measurement basis differs from the expected scoring route')
        }
        return result
      } finally {
        if (checks.length) {
          const { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth } = rows[0]
          softwareDecodeByProbe.push({ phase, candidate: { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth },
            windows: checks, ...summarizeSoftwareDecodeChecks(checks) })
        }
      }
    }
    const measured = []
    const sampledSavingsRejections = []
    const timingMode = modules.deviceScheduler ? 'parallel-devices' : 'isolated'
    const measurementCache = { status: 'disabled', reused: 0, reusedWithoutCompatibleTiming: 0, saved: 0 }
    let measurementKey, warmSource, sizeRejectionSource
    let warmStarts = []
    let transferHistory = []
    const measurementScope = optimStreamMeasurementScope({
      sourceSha256: sourceIdentity.sha256, measurementVersion: policy.MEASUREMENT_VERSION,
      capabilityFingerprint: fingerprint, measurementFingerprint, metricBasis, windows: searchWindows,
      outputExtension, grainPolicy, referenceFilter,
    })
    if (session) {
      const catalogueKey = optimStreamMeasurementKey(catalogue)
      session.catalogueKey ??= catalogueKey
      if (session.catalogueKey !== catalogueKey) throw new Error('Solver comparison candidate catalogue changed')
      if (modules.options.experiment.sampling === 'native') {
        session.nativeScope ??= measurementScope
        if (measurementScope !== session.nativeScope) throw new Error('Native solver measurement scope changed')
      }
    }
    // Compatible cached metrics may seed search and posterior reuse. Finalist
    // selection still requires the independent validation panel below, so a
    // reused observation never approves a published output by itself.
    const nativeComparison = session && modules.options.experiment.sampling === 'native' && !session.cold
    if (!capture && (!experimentalMeasurement || nativeComparison) && modules.observationStore) {
      trace?.('preflight', { stage: 'measurement-cache-identity' })
      try {
        if (!await sourceUnchanged()) throw new Error('source changed after hashing')
        // Keep the source-rate baseline independent of the job's retained-stream cap.
        // Denoised size proofs have their own scope and are not preserve-grain priors.
        sizeRejectionSource = modules.optimStreamWarmSource(sourceIdentity.sha256, analysis.video,
          [policy.MEASUREMENT_VERSION, fingerprint, measurementFingerprint, metricBasis, outputExtension,
            ...(grainPolicy === 'remove' ? [grainPolicy, referenceFilter] : [])],
          Number(input.size) * 1000 / analysis.durationMs)
        warmSource = grainPolicy === 'preserve' ? sizeRejectionSource : undefined
        measurementKey = measurementScope
        measurementCache.status = 'ready'
      } catch (error) {
        throw new Error('Could not establish OptimStream measurement identity: ' + error.message, { cause: error })
      }
    }
    let searchTimedOut = false
    const probeWallMsByCandidate = new Map()
    const attempted = new Set()
    const probeFailures = []
    const codecOf = point => modules.registry.ENCODER_PROBES[point.encoder].codec
    let adaptiveQualification
    let calibratedPolicy
    if (qualification || calibrationPath) {
      if (!warmSource || !measurementKey) throw new Error('Adaptive calibration requires a source-bound compatible observation scope')
      const scope = adaptiveCalibrationScope(warmSource, timingMode, samplePositions, sampleDurationSeconds)
      if (qualification) adaptiveQualification = { scope, catalogueDigest: adaptiveCatalogueDigest(catalogue) }
      else calibratedPolicy = prepareAdaptiveCalibration(JSON.parse(await readFile(calibrationPath, 'utf8')), {
        scope, catalogue, sourceSha256: sourceIdentity.sha256, cap: maximumOutputBytesPerSecond,
      })
    }
    if (nativeComparison && session.seed) {
      const seed = structuredClone(session.seed)
      measured.push(...seed.measured)
      sampledSavingsRejections.push(...seed.sizeLowerBounds)
      for (const row of [...measured, ...sampledSavingsRejections]) attempted.add(policy.candidateEncodingKey(row))
      for (const [key, ms] of seed.costs) probeWallMsByCandidate.set(key, ms)
      warmStarts = seed.warmStarts
      transferHistory = seed.transferHistory
      Object.assign(measurementCache, seed.cache)
    } else if (measurementKey && !qualification && !calibratedPolicy) {
      const byKey = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
      const observations = await modules.observationStore.read(measurementKey).catch(error => {
        throw new Error('Could not read OptimStream observations: ' + error.message, { cause: error })
      })
      // A miss must not build every FFmpeg command just to guess an older
      // catalogue-wide key. Exact-key JSON evidence still imports in the store.
      // Prefer the newest matching cost context; other contexts can still
      // supply exact quality/size when no matching timing exists.
      const preferred = observations.toReversed()
      const sameMode = row => (row.timingMode ?? 'isolated') === timingMode
      for (const { candidate, dispatchWallMs, commandFingerprint, timingMode: recordedMode = 'isolated' } of [
        ...preferred.filter(sameMode), ...preferred.filter(row => !sameMode(row)),
      ]) {
        const key = policy.candidateEncodingKey(candidate)
        const point = byKey.get(key)
        if (!point || attempted.has(key) || !optimStreamObservationMatches(commandFingerprint, commandFor(point)) ||
          !policy.sameOptimizationMetricContract(metricBasis, candidate.metricBasis)) continue
        const compatibleTiming = recordedMode === timingMode
        measured.push({ ...candidate, ...(compatibleTiming ? {} : { encodingDurationMs: undefined }), playbackBlockers: [] })
        attempted.add(key)
        if (compatibleTiming && Number.isFinite(dispatchWallMs) && dispatchWallMs > 0) probeWallMsByCandidate.set(key, dispatchWallMs)
        else measurementCache.reusedWithoutCompatibleTiming++
        measurementCache.reused++
      }
      for (const { bound, commandFingerprint } of await modules.observationStore.readSizeRejections(measurementKey)) {
        const key = policy.candidateEncodingKey(bound)
        const point = byKey.get(key)
        if (!point || attempted.has(key) || !optimStreamObservationMatches(commandFingerprint, commandFor(point)) ||
          !(bound.prefixOutputBytes > maximumOutputBytesPerSecond * bound.plannedSampleDurationSeconds)) continue
        sampledSavingsRejections.push(bound)
        attempted.add(key)
      }
      if (maximumOutputBytesPerSecond > 0) {
        warmStarts = await modules.observationStore.readSameSourceWarmStarts(sourceIdentity.sha256,
          maximumOutputBytesPerSecond)
      }
      // Ordinary adaptive search admits only same-source warm starts.
      // Other titles enter the hierarchical posterior through transfer evidence.
      if (warmSource && maximumOutputBytesPerSecond > 0)
        transferHistory = await modules.observationStore.readTransferObservations(warmSource, timingMode, maximumOutputBytesPerSecond)
      if (nativeComparison) {
        const seed = { measured, sizeLowerBounds: sampledSavingsRejections, costs: [...probeWallMsByCandidate], warmStarts, transferHistory, cache: measurementCache }
        const key = optimStreamMeasurementKey([measurementScope, seed])
        if (session.seedKey && session.seedKey !== key) throw new Error('Comparison starting observations changed')
        measurementCache.seedKey = key
        session.seed = structuredClone(seed)
      }
    }
    if (measurementKey && !qualification && !calibratedPolicy)
      trace?.('measurement-cache', { ...measurementCache, compatibleWarmStarts: warmStarts.length, transferObservations: transferHistory.length, reusedSizeRejections: sampledSavingsRejections.length })
    else if (experimentalMeasurement) trace?.('measurement-cache', { ...measurementCache, readsSkipped: 'isolated-measurement-experiment' })
    const budget = captureBudget ?? createOptimizationTimeBudget(searchBudgetMs)
    const { searchSignal } = budget
    signal = budget.validationSignal
    const startedAt = performance.now()
    trace?.('search-start', { searchBudgetMs: searchBudgetMs ?? null, finalistValidationReserveMs: budget.reserveMs, model: metricBasis?.model ?? measurement.VMAF_MODEL_VERSION,
      sourceIdentity, ...(contentSha256 ? { contentSha256 } : {}), measurementScope, qualityAcceptanceEvaluated: !absoluteQualityUnestablished, catalogueSize: catalogue.length, targetCodecs, windows: searchWindows,
      ...(adaptiveQualification ? { adaptiveQualification } : {}),
      ...(modules.options.experiment ? { experiment: modules.options.experiment, samplingPlanWallMs } : {}),
      families: [...families].map(([key, points]) => ({ key, coordinates: points.length })) })
    // Private trace-only seed: exact chronological replay inputs even if the
    // process is interrupted before the final report is written.
    if (trace) {
      const catalogueReceipt = packReplayCatalogue(catalogue)
      trace('search-replay-seed', {
        measurementVersion: policy.MEASUREMENT_VERSION, searchVersion: policy.OPTIMIZATION_SEARCH_VERSION,
        sourceIdentity, measurementScope, maximumOutputBytesPerSecond, sourceDurationSeconds: analysis.durationMs / 1000,
        qualityProfile, nativeBitDepth, timingMode, ...catalogueReceipt, measurements: measured.map(observableCandidate),
        ordered: Boolean(capture) || qualification, solverKind: modules.options.solverKind ?? 'current-adaptive',
        searchBudgetMs: searchBudgetMs ?? null,
        bytesPerComputeSecond: policy.configuredOptimStreamComputeValue() ?? null,
        attempted: [...attempted], probeWallMs: [...probeWallMsByCandidate],
        warmStarts, transferHistory, sizeLowerBounds: sampledSavingsRejections,
      })
    }
    if (modules.options.replaySeedOnly) return { decision: 'replay-seed-only', catalogueSize: catalogue.length, initialMeasurements: measured.length }
    const requiresIndependentValidation = !capture && !qualification
    const tuningEvidence = searchWindows.map((window, i) => ({ ...window, label: `tuning-${i + 1}` }))
    const auditPlan = !capture && !qualification ? session?.auditPlan ?? independentValidationPlan(
      measurement, analysis.durationMs, FINALIST_VALIDATION_POSITIONS, FINALIST_VALIDATION_WINDOW_SECONDS, tuningEvidence,
    ) : undefined
    const currentFrontier = () => policy.getNonDominatedMeasuredCandidates(qualityProfile, measured, maximumOutputBytesPerSecond)
    const auditPreparation = { samples: [] }
    const measureFinalist = async (candidate, auditSignal) => {
          const measure = () => measureRows([candidate], {
          positions: auditPlan.positions, durationSeconds: FINALIST_VALIDATION_WINDOW_SECONDS, preparation: auditPreparation, requestSignal: auditSignal, phase: 'audit',
          maximumSampleRate: maximumOutputBytesPerSecond,
        })
        const result = await (modules.deviceScheduler
          ? modules.deviceScheduler.run(candidate.gpuId, auditSignal, measure) : measure()).catch(error => {
          if (auditSignal.aborted || !(error instanceof measurement.CandidateMeasurementError)) throw error
          trace?.('probe-end', { phase: 'audit', point: candidate, reason: error.message, outcome: 'candidate-unscored' })
          return undefined
        })
        if (result) traceScores('audit', candidate, result)
        return result
    }
    const finalistPanel = auditPlan?.independent && maximumOutputBytesPerSecond !== undefined
      ? createIndependentFinalistPanel(signal, candidate => measureFinalist(candidate, budget.validationSignal)) : undefined
    const audit = requiresIndependentValidation && Boolean(finalistPanel)
    const probeAdmission = policy.createOptimStreamControlVerification(smokeControl, measured, nativeBitDepth, ({ point, ...outcome }) => {
      const row = { ...point, ...outcome }
      controlPreflight.push(row)
      trace?.('control-preflight', row)
    })
    const search = modules.engine.createOptimizationEngine(() => budget.tuningDeadline, modules.options.solverKind)
    const completeProbeMs = []
    let coldPreparationMs = 0
    await search.run({
      deviceScheduler: modules.deviceScheduler,
      catalogue, measurements: measured, attempted, admission: probeAdmission,
      profile: qualityProfile, maximumOutputBytesPerSecond, nativeBitDepth,
      signal: searchSignal, ordered: Boolean(capture) || qualification, enforceBudget: searchBudgetMs !== undefined,
      probeWallMs: probeWallMsByCandidate, sizeLowerBounds: sampledSavingsRejections, warmStarts,
      // One cost-aware authority governs every solver comparison. Solver
      // strategies may nominate coordinates, while the shared posterior and
      // economic stop decide whether another measurement is worthwhile.
      feasibilityPolicy: calibrationPath
        ? calibratedPolicy
        : { history: transferHistory, economics: qualification || capture ? undefined : policy.optimStreamEconomicSearch(analysis.durationMs / 1000) },
      onOrderedChoice: point => trace?.('search-choice', { reason: point ? 'capture-order' : 'no-eligible-coordinate', point, attempted: attempted.size }),
      onDecision: choice => trace?.('search-choice', { ...choice, attempted: attempted.size, remainingMs: Math.max(0, budget.tuningDeadline - performance.now()) }),
      onDispatchBlocked: (point, reason, remainingMs, dispatchEstimateMs) => trace?.('probe-dispatch-blocked', { reason, point, remainingMs, dispatchEstimateMs }),
      onProbeStart: (point, remainingMs) => trace?.('probe-start', { point, attempt: attempted.size, remainingBudgetMs: Math.floor(remainingMs) }),
      async afterMeasurement() {
        if (!audit || searchBudgetMs === undefined || !completeProbeMs.length) return
        // Reserve all objective roles, even if today's provisional winners
        // coincide: subsequent tuning may separate them. Use the canonical
        // profile enumeration rather than an independent finalist count.
        const estimatedMs = estimateFinalistPanelMs({ completeProbeMs, coldPreparationMs,
          finalistCount: policy.OPTIMIZATION_QUALITY_PROFILES.length,
          tuningWindowSeconds: searchWindows.reduce((sum, window) => sum + window.durationSeconds, 0),
          auditWindowSeconds: auditPlan.windows.reduce((sum, window) => sum + window.durationSeconds, 0) })
        const previousMs = budget.reserveMs
        if (estimatedMs !== undefined && budget.reserveForFinalists(estimatedMs)) trace?.('finalist-reserve-adjusted', {
          previousMs, reserveMs: budget.reserveMs, estimatedMs, coldPreparationMs,
          longestCompleteProbeMs: Math.max(...completeProbeMs), completeProbeCount: completeProbeMs.length,
          remainingTuningMs: Math.max(0, budget.tuningDeadline - performance.now()),
        })
      },
      onAdmissionRejected: (point, status) => {
        trace?.('admission-rejected', { point, status })
        if (status === 'unverified') probeFailures.push({ point, reason: 'encoder-admission-unverified' })
      },
      async measure(point, dispatchStartedAt) {
        const rows = [point]
        try {
          const preparationStarted = performance.now()
          let probeStarted = preparationStarted
          const result = await measureRows(rows, {
            positions: samplePositions, durationSeconds: sampleDurationSeconds, preparation: sourcePreparation, requestSignal: searchSignal,
            maximumSampleRate: !capture ? maximumOutputBytesPerSecond : undefined,
            onSourcePrepared: async () => {
              probeStarted = performance.now()
              // Source preparation is part of the shared finalist reserve even
              // when the probe later fails eligibility or is interrupted.
              if (audit) coldPreparationMs = Math.max(coldPreparationMs, probeStarted - preparationStarted)
            },
          })
          const probeWallMs = performance.now() - probeStarted
          const dispatchWallMs = performance.now() - dispatchStartedAt
          if (audit && result.candidates.some(row => !row.incompleteMeasurement && !row.qualityRejectedReason && !row.playbackBlockers?.length)) {
            completeProbeMs.push(probeWallMs)
          }
          probeWallMsByCandidate.set(policy.candidateEncodingKey(point), dispatchWallMs)
          measured.push(...result.candidates.map(row => capture ? { ...row, probeWallMs } : row))
          sampledSavingsRejections.push(...result.sampledSavingsRejections ?? [])
          if (measurementKey && sizeRejectionSource && result.sampledSavingsRejections?.length) {
            if (!await sourceUnchanged()) throw new Error('Source changed before persisting size rejections')
            for (const rejection of result.sampledSavingsRejections) {
              // A cutoff under a stricter export cap is valid for this job, but
              // may not prove oversize against the shared source-rate baseline.
              if (measurement.isSampledSavingsImpossible(rejection.prefixOutputBytes, rejection.plannedSampleDurationSeconds,
                sizeRejectionSource.maximumVideoRate)) {
                await modules.observationStore.upsertSizeRejection(measurementKey, sizeRejectionSource, rejection, timingMode, commandFor(rejection))
              }
            }
          }
          traceScores('tuning', point, result, probeWallMs, dispatchWallMs)
          if (measurementKey && result.candidates.length && !await sourceUnchanged()) {
            throw new Error('The input changed before OptimStream could store measurements')
          }
          if (measurementKey) for (const candidate of result.candidates) {
            try {
              if (await modules.observationStore.upsertMeasured(measurementKey, candidate, { probeWallMs, dispatchWallMs, timingMode, warmSource },
                () => commandFor(candidate))) measurementCache.saved++
            } catch (error) {
              throw new Error('Could not persist OptimStream observations: ' + error.message, { cause: error })
            }
          }
        } catch (error) {
          if (signal.aborted || !(error instanceof measurement.CandidateMeasurementError)) throw error
          const failure = { point, reason: error.message }
          probeFailures.push(failure)
          trace?.('probe-end', { ...failure, outcome: 'candidate-unscored' })
        }
      },
    }).catch(error => {
      if (!isAbortFrom(error, searchSignal)) throw error
      searchTimedOut = true
    })
    const resolvedCount = policy.countResolvedOptimizationCoordinates(catalogue, measured, sampledSavingsRejections, search.unsupportedKeys)
    searchTimedOut ||= resolvedCount < catalogue.length && performance.now() >= budget.tuningDeadline
    const tuningElapsedMs = Math.round(performance.now() - startedAt)
    const stopping = search.stoppingEvidence(catalogue.length, resolvedCount, searchTimedOut)
    const partialSearch = !policy.isOptimizationSearchComplete(stopping)
    const searchStop = stopping.reason === 'operational-budget' ? 'measurement-deadline'
      : stopping.reason === 'catalogue-exhausted' ? 'configured-catalogue-exhausted' : stopping.reason
    trace?.('search-stop', { reason: searchStop, searchElapsedMs: tuningElapsedMs, finalistValidationReserveMs: budget.reserveMs, attempted: attempted.size, resolved: resolvedCount,
      measured: measured.length, probeFailures, catalogueSize: catalogue.length, stopping, economicStop: search.economicStop,
      unsupportedCount: search.unsupportedKeys.size })
    const economics = { sourceDurationSeconds: analysis.durationMs / 1000, sourceSizeBytes: Number(input.size),
      searchWallSeconds: tuningElapsedMs / 1000, verificationSeconds: budget.reserveMs / 1000,
      bytesPerComputeSecond: policy.configuredOptimStreamComputeValue() }
    // All distinct profile choices share one held-out panel; publication
    // checks reuse the observations rather than encode the same coordinate again.
    const diagnosticChoices = capture ? undefined : policy.inBudgetOptimStreamChoices(measured, maximumOutputBytesPerSecond, economics)
    const diagnostics = finalistPanel && diagnosticChoices ? await finalistPanel.auditProfiles(
      policy, maximumOutputBytesPerSecond, economics, measured, diagnosticChoices) : undefined
    const profileValidation = diagnostics?.panel
    const heldOutChoices = diagnostics?.heldOutChoices
    if (profileValidation) trace?.('profile-validation', { ...profileValidation, heldOutChoices })
    const ranked = audit ? policy.rankAlternativeMeasuredFinalists(measured, maximumOutputBytesPerSecond, qualityProfile, economics) : []
    const auditOutcome = await finalistPanel?.qualify(policy, qualityProfile, maximumOutputBytesPerSecond, economics,
      profileValidation, () => ranked.length ? ranked : undefined)
    const elapsedMs = Math.round(performance.now() - startedAt)
    const after = await lstat(sourcePath, { bigint: true })
    if (!sameOptimStreamSourceStat(input, after)) {
      throw new Error('The input changed during measurement; the result was discarded')
    }
    let selected, decision
    try {
      selected = policy.selectMeasuredCandidate(qualityProfile, measured, maximumOutputBytesPerSecond, economics)
      decision = maximumOutputBytesPerSecond !== undefined ? (absoluteQualityUnestablished ? 'sample-relative-recommendation' : 'sample-qualified-unverified-playback') : 'sample-quality-only-unknown-savings'
    } catch (error) {
      if (!(error instanceof policy.MeasuredQualityError)) throw error
      decision = partialSearch ? 'search-incomplete-no-sample-qualifier'
        : sampledSavingsRejections.length ? 'no-quality-and-savings-qualifier-in-sample' : error.decisionStatus
    }
    const observedFrontier = currentFrontier()
    const observedBest = selected
    const bestInBudgetSample = policy.bestInBudgetOptimStreamObservation(measured, maximumOutputBytesPerSecond)
    let validation
    if (requiresIndependentValidation && auditPlan) {
      validation = !observedBest ? { status: 'not-started-no-observed-qualifier', observations: [] }
        : !auditPlan.independent ? { status: 'insufficient-validation', reason: 'audit-windows-overlap', observations: [] }
        : !audit ? { status: 'insufficient-validation', reason: 'unknown-retained-stream-rate', observations: [] }
        : auditOutcome ?? { status: 'not-started-no-observed-qualifier', observations: [] }
      if (observedBest) {
        selected = validation.winner
        decision = selected ? (absoluteQualityUnestablished ? 'independently-measured-relative-recommendation' : 'audit-qualified-unverified-playback') : validation.status
      }
    }
    const postAuditSource = await lstat(sourcePath, { bigint: true })
    if (!sameOptimStreamSourceStat(input, postAuditSource)) {
      throw new Error('The input changed during validation; the result was discarded')
    }
    const validationSeconds = modules.config.transcoding.sampleDurationSeconds
    const finalOutputPlan = requiresIndependentValidation && output ? independentValidationPlan(measurement, analysis.durationMs,
      COMPLETED_OUTPUT_VALIDATION_POSITIONS, validationSeconds, [...tuningEvidence, ...auditPlan.windows.map((window, i) => ({ ...window, label: `audit-${i + 1}` }))]) : undefined
    let encoding
    const outputRejections = []
    if (output) {
      const block = localEncodeEvidenceBlocker({ finalOutputPlan, requiresIndependentValidation, validation, partialSearch,
        selected, maximumOutputBytesPerSecond, decision, metricBasis })
      if (block) {
        encoding = { status: 'not-qualified', ...block }
      } else {
        const capabilityRecheckStarted = performance.now()
        trace?.('export-capability-recheck-start', {})
        if (await modules.recheckCapabilities() !== fingerprint) {
          throw new Error('Encoder capability snapshot changed since measurement; repeat the search')
        }
        trace?.('export-capability-recheck-end', { wallMs: Math.round(performance.now() - capabilityRecheckStarted) })
        const outputDirectory = path.dirname(output)
        const space = await statfs(outputDirectory, { bigint: true })
        if (space.bavail * space.bsize < input.size) throw new Error('Not enough free space to stage a verified output')
        const encodeTimeoutMs = (modules.options.encodeTimeoutSeconds ?? 600) * 1000
        const verificationTimeoutMs = (modules.options.verificationTimeoutSeconds ?? 600) * 1000
        const remaining = { encoding: encodeTimeoutMs, verification: verificationTimeoutMs }
        let activeBudget
        let timingAnalysis, sourceCopyHash
        let currentValidation = validation
        const auditedRejections = new Set()
        // These are job allowances, not fresh timers per candidate. Selection,
        // extra audit probes and output checks all spend the verification allowance.
        const spend = async (kind, work) => {
          if (remaining[kind] < 1) throw new DOMException(`OptimStream ${kind} budget exhausted`, 'TimeoutError')
          const started = performance.now()
          activeBudget = kind
          signal = AbortSignal.timeout(Math.floor(remaining[kind]))
          trace?.('export-budget', { stage: kind, timeoutMs: Math.floor(remaining[kind]) })
          try { return await work() }
          finally { remaining[kind] -= performance.now() - started }
        }
        const findNext = async () => {
          const rejected = new Set(outputRejections.map(row => row.coordinate))
          const eligible = row => !rejected.has(policy.candidateEncodingKey(row))
          const prior = (profileValidation?.observations ?? []).filter(row => eligible(row.candidate))
          const fromPanel = profileValidation && selectIndependentPanelFinalist(policy, qualityProfile, maximumOutputBytesPerSecond,
            economics, { ...profileValidation, observations: prior })
          if (fromPanel?.status === 'validated' || fromPanel?.status === 'insufficient-validation') return fromPanel
          const known = new Set(prior.map(row => policy.candidateEncodingKey(row.candidate)))
          for (const row of currentValidation?.observations ?? [])
            if (row.status === 'rejected') auditedRejections.add(policy.candidateEncodingKey(row.candidate))
          for (const key of auditedRejections) known.add(key)
          // A fresh audit uses the existing held-out plan, not the rejected
          // output as a reference. Compatible prior probe evidence stays intact.
          return createIndependentFinalistPanel(signal, candidate => measureFinalist(candidate, signal))
            .qualify(policy, qualityProfile, maximumOutputBytesPerSecond, economics, undefined,
              () => ranked.filter(row => eligible(row) && !known.has(policy.candidateEncodingKey(row))))
        }
        while (selected) {
          const coordinate = policy.candidateEncodingKey(selected)
          const stageTimes = {}
          const exportStage = (stage, work) => runLocalExportStage(stage, signal, (event, details) => {
            if (event === 'export-stage-end') stageTimes[stage] = details.wallMs
            trace?.(event, { coordinate, ...details })
          }, work)
          const encodeScratch = await mkdtemp(path.join(outputDirectory, '.totality-encode-'))
          const staged = path.join(encodeScratch, 'candidate' + outputExtension)
          trace?.('export-candidate-start', { coordinate })
          try {
            const options = optionsFor(selected)
            const template = modules.command.TranscodeCommandFactory.buildMeasuredCandidateTemplate(options, analysis, outputExtension)
            await spend('encoding', () => exportStage('encoding', async () => {
              const encoded = await modules.fullFileEncoder.encode({ binary: modules.ffmpeg, inputPath: sourcePath,
                outputPath: staged, template, outputMode: 'new', inputArgs: localInput,
                maxOutputBytes: Number(input.size), durationMs: analysis.durationMs, signal })
              if (!encoded) signal.throwIfAborted()
              if (!encoded) throw new Error('Full-file encoding did not complete')
            }))
            await spend('verification', async () => {
              const stagedStat = await stat(staged, { bigint: true })
              if (stagedStat.size <= 0n || stagedStat.size > input.size) throw new Error('Encoded result is empty or exceeds the original size')
              if (!finalOutputPlan?.independent) throw new Error('Completed output requires independent verification windows')
              const validationPositions = finalOutputPlan.positions
              const heldOutWindows = finalOutputPlan.windows
              const quality = await exportStage('quality-verification', () => service.verifyOutputQuality({
                sourcePath: sourcePath, outputPath: staged, outputDirectory: encodeScratch,
                durationMs: analysis.durationMs, samplePositions: validationPositions, qualityProfile, signal, referenceFilter,
                approvedFinalist: auditPlan && currentValidation?.winner ? { plan: auditPlan, measurement: currentValidation.winner } : undefined,
              }))
              const stagedMetadata = await exportStage('output-metadata', () => probe(staged))
              const outputAnalysis = modules.parser.parseFFprobeOutput(staged, stagedMetadata)
              const completeAnalysis = async (file, metadataAnalysis) => modules.packetScanner.applyPacketMetricsToAnalysis(metadataAnalysis,
                await modules.packetScanner.scanFFprobePacketMetrics(modules.ffprobe, file, { signal, inputArgs: localInput }))
              if (!await sourceUnchanged()) throw new Error('The input changed before packet verification')
              if (!timingAnalysis) {
                const completed = await exportStage('source-packet-timing', () => completeAnalysis(sourcePath, analysis))
                if (!await sourceUnchanged()) throw new Error('The input changed during source packet verification')
                timingAnalysis = completed
              } else trace?.('export-source-packet-evidence-reused', {})
              const completeOutputAnalysis = await exportStage('output-packet-timing', () => completeAnalysis(staged, outputAnalysis))
              await exportStage('stream-and-decode-verification', () => modules.verify.verifyCompletedOutputStreams({
                sourceAnalysis: analysis, timingAnalysis, outputAnalysis: completeOutputAnalysis, options,
                params: { encoder: selected.encoder, expectedAudioCount: analysis.audioTracks.length,
                  expectedSubtitleCount: analysis.subtitleTracks.length, sourceHdrFormat: analysis.video?.hdrFormat },
                runner, binary: modules.ffmpeg, outputPath: staged, signal,
              }))
              if (retainedStreams.length) {
                const dispositionSignature = streams => streams
                  .filter(stream => stream.codec_type === 'audio' || stream.codec_type === 'subtitle')
                  .map(stream => [stream.codec_type, Object.keys(stream.disposition ?? {}).filter(flag => stream.disposition[flag] === 1).sort()])
                if (JSON.stringify(dispositionSignature(metadata.streams)) !== JSON.stringify(dispositionSignature(stagedMetadata.streams))) {
                  throw new Error('Retained audio or subtitle dispositions changed')
                }
                const copyHash = file => runner.run(modules.ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a?', '-map', '0:s?',
                  '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'])
                await exportStage('retained-packet-verification', async () => {
                  if (sourceCopyHash === undefined) {
                    const hash = (await copyHash(sourcePath)).trim()
                    if (!await sourceUnchanged()) throw new Error('The input changed during source packet hashing')
                    sourceCopyHash = hash
                  }
                  if (sourceCopyHash !== (await copyHash(staged)).trim()) throw new Error('Retained audio or subtitle packet payloads changed')
                })
              }
              const finalSource = await lstat(sourcePath, { bigint: true })
              if (!sameOptimStreamSourceStat(input, finalSource)) throw new Error('The input changed during encoding; verification was discarded')
              signal.throwIfAborted()
              await link(staged, output)
              encoding = { status: 'verified-output', encodeTimeoutMs, verificationTimeoutMs, stageTimesMs: stageTimes, output, outputBytes: Number(stagedStat.size), bytesSaved: Number(input.size - stagedStat.size),
                outputQuality: quality, outputQualityPlan: { heldOut: true, windows: heldOutWindows }, retainedAudio: analysis.audioTracks.length, retainedSubtitles: analysis.subtitleTracks.length }
            })
            break
          } catch (error) {
            terminationUnconfirmed = error instanceof measurement.OptimStreamTerminationError
            if (isAbortFrom(error, signal) || error?.name === 'TimeoutError') {
              trace?.('export-candidate-incomplete', { coordinate, reason: error.message, stageTimes })
              encoding = { status: activeBudget === 'encoding' ? 'encoding-incomplete' : 'verification-incomplete', reason: error.message, stageTimesMs: stageTimes }
              break
            }
            if (!(error instanceof measurement.FullOutputQualityRegressionError)) throw error
            outputRejections.push({ coordinate, reason: error.message })
            trace?.('export-candidate-rejected', outputRejections.at(-1))
          } finally {
            if (!terminationUnconfirmed) await cleanMeasurementDirectory(encodeScratch)
          }
          if (remaining.encoding < 1 || remaining.verification < 1) {
            encoding = { status: 'verification-incomplete', reason: 'job-budget-exhausted' }
            break
          }
          try {
            currentValidation = await spend('verification', () => exportStage('next-finalist-audit', findNext))
          } catch (error) {
            if (!isAbortFrom(error, signal) && error?.name !== 'TimeoutError') throw error
            encoding = { status: 'verification-incomplete', reason: 'next-finalist-audit-deadline' }
            break
          }
          if (currentValidation?.status !== 'validated') {
            encoding = { status: currentValidation?.status === 'insufficient-validation' || partialSearch
              ? 'verification-incomplete' : 'no-verified-output', reason: currentValidation?.reason ?? currentValidation?.status ?? 'no-next-finalist' }
            break
          }
          selected = currentValidation.winner
          validation = currentValidation
        }
      }
    }
    if ((measurementKey || contentSha256 || experimentalMeasurement || session) && !await sourceUnchanged()) throw new Error('The input changed during benchmark measurement')
    trace?.('file-result', { decision, qualityAcceptanceEvaluated: !absoluteQualityUnestablished,
      finalistStatus: validation?.status, encodingStatus: encoding?.status, searchComplete: !partialSearch, stopping })
    return {
      evidenceKind: 'local-file-sample', runtimeMeasured: true, hardwareMeasured: measured.some(row => row.gpuId !== undefined),
      executionMode: modules.options.throughputCapture ? 'throughput-capture' : modules.deviceScheduler ? 'parallel-device-search' : 'isolated-search',
      sourceIdentity, ...(contentSha256 ? { contentSha256 } : {}), grainPolicy, ...(referenceFilter ? { referenceFilter } : {}), ...(sourceNoise ? { sourceNoise } : {}), measurementScope,
      measurementVersion: policy.MEASUREMENT_VERSION, searchVersion: policy.OPTIMIZATION_SEARCH_VERSION,
      measurementFingerprint, ffmpegVersion,
      targetCodecs: [...new Set(catalogue.map(row => modules.registry.ENCODER_PROBES[row.encoder].codec))],
      encoderPolicy: 'automatic', hardwareSnapshotFingerprint: fingerprint, hardwareCapabilityQueries: modules.capabilityQueries(), hardwareCapabilityRechecks: modules.capabilityRechecks(),
      qualityProfile, elapsedMs, measurements: measured, selected, decision, encoding, partial: partialSearch,
      searchCompleteness: partialSearch ? 'incomplete' : stopping.optimalityCertified ? 'calibrated' : 'catalogue-exhausted',
      ...(outputRejections.length ? { outputRejections } : {}),
      qualityChoices: policy.summarizeMeasuredOptimizationQualityChoices({
        candidates: measured, complete: !partialSearch, sourceSize: Number(input.size),
        sourceDurationSeconds: analysis.durationMs / 1000, nonVideoBytesPerSecond: retainedBytesPerSecond,
      }),
      ...(capture ? { benchmarkCapture: catalogue, benchmarkCaptureMetric: capture.metric } : {}),
      ...(adaptiveQualification ? { adaptiveQualification: { ...adaptiveQualification, catalogue } } : {}),
      samplePlan: { durationMs: analysis.durationMs, sampleDurationSeconds, samplePositions,
        startsSeconds: searchWindows.map(window => window.startSeconds),
        ...(experimentalMeasurement ? { windows: searchWindows, planningWallMs: samplingPlanWallMs } : {}) },
      ...(modules.options.experiment ? { experiment: { ...modules.options.experiment, solverKind: search.solverKind, workspace: workspaceMode }, workspaceDevice, totalWallMs: performance.now() - traceStarted } : {}),
      retainedRateEvidence,
      savingsBasis: maximumOutputBytesPerSecond === undefined ? 'unknown; retained streams and final mux not measured' : 'sample projection before encode; actual savings are reported only for a verified encoded output',
      maximumOutputBytesPerSecond,
      ...(sampledSavingsRejections.length ? { sampledSavingsRejections } : {}),
      observedFrontier,
      grainRankingBasis: policy.optimStreamGrainRankingBasis(policy.rankAlternativeMeasuredFinalists(measured, maximumOutputBytesPerSecond)),
      bestInBudgetSample,
      inBudgetTradeoffs: capture ? undefined : policy.inBudgetOptimStreamTradeoffs(measured, maximumOutputBytesPerSecond),
      diagnosticChoices,
      ...(profileValidation ? { profileValidation: { plan: auditPlan, ...profileValidation, heldOutChoices } } : {}),
      ...(requiresIndependentValidation && auditPlan ? { finalistValidation: { plan: auditPlan, ...validation }, observedBest, validatedWinner: validation?.winner } : {}),
      domains: summarizeSolverDomains(policy, modules.registry.ENCODER_PROBES, families, measured, sampledSavingsRejections, search.unsupportedKeys),
      algorithm: 'OptimStream', algorithmRevision: legacyCapture ? 1 : policy.OPTIMIZATION_SEARCH_VERSION, searchBudgetMs: searchBudgetMs ?? null, probeFailures, measurementCache,
      ...(capture ? {} : { solverKind: search.solverKind }),
      toolSource: modules.toolSource, capabilityDiagnostics: [...modules.capabilityDiagnostics],
      sampledSavingsPruning: !capture && Number.isFinite(maximumOutputBytesPerSecond) && maximumOutputBytesPerSecond > 0,
      catalogueCoverage: {
        total: catalogue.length, attempted: attempted.size, resolved: resolvedCount, unsupportedCount: search.unsupportedKeys.size,
        unscoredCount: catalogue.length - resolvedCount,
        unavailableCodecs: targetCodecs.filter(codec => !catalogue.some(point => codecOf(point) === codec)),
        stop: searchStop,
        stopping,
      },
      searchScope: 'observed feasible sample frontier only; not an exhaustive or full-file optimum',
      scoringEvidence: metricBasis ?? { model: measurement.VMAF_MODEL_VERSION, domain: '8-bit SDR 4:2:0', qualityContract: 'legacy-audit' },
      ...(absoluteQualityUnestablished ? {
        observationChart: measured.map(row => ({ candidate: policy.candidateEncodingKey(row), model: metricBasis.model,
          bytes: row.outputBytes, durationSeconds: row.sampledDurationSeconds, encodeMs: row.encodingDurationMs,
          vmafMean: row.vmafMean, vmafP5: row.vmafP5, cambiMean: row.cambiMean, partial: row.incompleteMeasurement === true })),
        qualityAcceptance: { evaluated: false, reason: 'absolute-perceptual-equivalence-not-established' },
      } : {}),
      ...(!capture ? { controlPreflight } : {}),
      candidateBitDepths: { nativeSampleDepth: nativeBitDepth, measured: [...new Set(measured.map(row => row.measuredBitDepth).filter(Boolean))], crossDepth: 'not-qualified' },
      sampleSoftwareDecode: {
        scope: 'FFmpeg software check: demux, decode and process overhead; not device playback or throughput',
        ...summarizeSoftwareDecodeChecks(softwareDecodeByProbe.flatMap(probe => probe.windows)), byProbe: softwareDecodeByProbe,
      },
      playbackScope: 'software sample decode only; no device or full-output validation',
      plexPlayback: { directPlay: 'unverified', serverTranscode: 'unverified', reason: 'no Plex server or client playback test' },
      executionScope: output ? 'read-only input; explicitly requested distinct verified output only' : 'read-only input; isolated temporary samples; no final transcode or publication',
    }
  } catch (error) {
    terminationUnconfirmed = error instanceof measurement.OptimStreamTerminationError
    if (error instanceof measurement.MediaProcessExitError) {
      trace?.('media-process-failure', { code: error.code, signal: error.signal, stdout: error.stdout,
        stderr: error.stderr, invocation: error.invocation })
      // The comparator needs the typed exit receipt, not a generic error.
      if (modules.comparisonSession) throw error
    }
    if (terminationUnconfirmed) throw error
    if (error instanceof Error && error.message.includes(sourcePath)) throw new Error(error.message.replaceAll(sourcePath, '<input>'), { cause: error })
    throw error
  } finally {
    if (!terminationUnconfirmed) {
      await referenceClips?.dispose()
      await cleanMeasurementDirectory(directory)
    }
  }
}

/** Search coverage is not output authority: independently validated evidence may outlive a partial search. */
export function localEncodeEvidenceBlocker({
  finalOutputPlan, requiresIndependentValidation, validation, partialSearch, selected, maximumOutputBytesPerSecond, decision, metricBasis,
}) {
  if (metricBasis?.qualityContract === 'uncalibrated' && !requiresIndependentValidation) return { reason: 'missing-independent-native-finalist' }
  if (requiresIndependentValidation && !finalOutputPlan) return { reason: 'final-output-validation-plan-unavailable' }
  if (finalOutputPlan && !finalOutputPlan.independent) {
    return { reason: 'final-output-validation-windows-overlap', outputQualityPlan: finalOutputPlan }
  }
  if (!Number.isFinite(maximumOutputBytesPerSecond) || maximumOutputBytesPerSecond <= 0) {
    return { reason: 'unknown or nonpositive retained-stream savings ceiling' }
  }
  if (requiresIndependentValidation && (validation?.status !== 'validated' || !selected || validation.winner !== selected)) {
    return { reason: validation?.reason ?? decision ?? 'insufficient-validation' }
  }
  if (!requiresIndependentValidation && partialSearch) {
    return { reason: 'measurement deadline or probe timeout before search completion' }
  }
  if (!selected) return { reason: decision ?? 'no-measured-qualifier' }
}

/** Folder traversal is explicit, non-recursive and sequential. */
export async function measureLocalFolder(policy, measurement, modules, directory) {
  if (!path.isAbsolute(directory) || /^[/\\]{2}/.test(directory)) {
    throw new Error('--measure-folder requires an absolute local folder path')
  }
  const info = await lstat(directory).catch(error => {
    if (error.code === 'ENOENT') throw new Error('The input folder does not exist')
    throw error
  })
  if (!info.isDirectory()) throw new Error('The folder must be an existing directory, not a link')
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const results = []
  // Use the existing folder limit for normal searches. Explicit fixed-plan
  // throughput runs measure every supported file in the requested batch.
  const fileLimit = modules.options.fileLimit ?? (modules.options.throughputCapture ? entries.length : 8)
  const snapshot = modules.options.parallelDevices ? (await modules.capabilities()).snapshot : undefined
  const verifiedGpuIds = snapshot ? [...new Set(
    modules.codec.OPTIMIZATION_VIDEO_CODECS.flatMap(({ value }) => modules.eligibility.verifiedOptimizationDevices(value, snapshot))
      .flatMap(device => device.gpuId === undefined ? [] : [device.gpuId]))] : []
  const workerCount = Math.max(1, verifiedGpuIds.length)
  const batchModules = workerCount > 1 ? { ...modules, deviceScheduler: modules.engine.createOptimizationDeviceScheduler() } : modules
  const jobs = []
  const startedAt = performance.now()
  let attempted = 0
  for (const entry of entries) {
    if (!entry.isFile() || !supportedFileExtensions.has(path.extname(entry.name).toLowerCase())) {
      results.push({ name: entry.name, status: 'skipped', reason: 'not a supported regular top-level file' })
    } else if (attempted >= fileLimit) {
      results.push({ name: entry.name, status: 'skipped', reason: 'folder job limit reached' })
    } else {
      attempted++
      const source = path.join(directory, entry.name)
      const resultIndex = results.length
      results.push(null)
      jobs.push(async () => {
      try {
        const result = await measureLocalVideo(policy, measurement, batchModules, source)
        const status = result.decision === 'unsupported-scoring-domain' ? 'unsupported-scoring-domain' :
          result.decision === 'no-comparable-model-observations' ? 'insufficient-evidence' : 'measured'
        results[resultIndex] = { name: entry.name, status, result }
      } catch (error) {
        if (error instanceof measurement.OptimStreamTerminationError) throw error
        results[resultIndex] = { name: entry.name, status: 'failed', error: error instanceof Error ? error.message.replaceAll(source, '<input>') : 'File measurement failed' }
      }
      })
    }
  }
  let nextJob = 0
  let fatal
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(workerCount, jobs.length) }, async () => {
    while (!fatal && nextJob < jobs.length) {
      try { await jobs[nextJob++]() } catch (error) { fatal = error; throw error }
    }
  }))
  if (fatal) throw fatal
  if (outcomes.some(row => row.status === 'rejected')) throw new Error('OptimStream batch worker failed')
  const wallMs = performance.now() - startedAt
  const measuredCandidates = results.reduce((sum, row) => sum + (row.result?.measurements?.length ?? 0), 0)
  const reusedCandidates = results.reduce((sum, row) => sum + (row.result?.measurementCache?.reused ?? 0), 0)
  return { evidenceKind: 'local-folder-samples', fileLimit, attempted, results,
    execution: { mode: workerCount > 1 ? 'parallel-devices' : 'serial', throughputCapture: Boolean(modules.options.throughputCapture),
      workerCount, verifiedGpuIds, wallMs, measuredCandidates, reusedCandidates, liveCandidatesPerSecond: (measuredCandidates - reusedCandidates) / Math.max(wallMs / 1000, Number.EPSILON) },
    hardwareCapabilityQueries: modules.capabilityQueries(), partial: results.some(entry => entry.status === 'failed' || entry.status === 'insufficient-evidence' ||
    (entry.result?.decision !== 'observed-no-qualification' && entry.result?.partial) || entry.result?.finalistValidation?.status === 'insufficient-validation' || entry.reason === 'folder job limit reached') ||
    (attempted > 0 && !results.some(entry => entry.status === 'measured')) }
}
