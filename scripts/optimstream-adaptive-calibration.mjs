import { createHash } from 'node:crypto'
import { candidateEncodingKey } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const positive = value => Number.isFinite(value) && value > 0
export const ADAPTIVE_CALIBRATION_REVISION = 59
export const adaptiveCatalogueDigest = catalogue => digest(catalogue.map(candidateEncodingKey))
export const adaptiveCalibrationScope = (source, timingMode, samplePositions, sampleDurationSeconds) =>
  digest(['optimstream-adaptive', ADAPTIVE_CALIBRATION_REVISION, source.compatibility, timingMode, samplePositions, sampleDurationSeconds])

function trainingHistory(training, cap) {
  return training.map(({ sourceCap, ...row }) => ({ ...row, sourceRateRatio: sourceCap / cap }))
}

/** Explicit opt-in with a frozen training set, complete catalogue and
 * independently qualified measurement route. No pinned benchmark receipt
 * can satisfy the production qualification scope. */
export function prepareAdaptiveCalibration(receipt, { scope, catalogue, sourceSha256, cap }) {
  if (!receipt || receipt.revision !== ADAPTIVE_CALIBRATION_REVISION || receipt.scope !== scope ||
      receipt.catalogueDigest !== adaptiveCatalogueDigest(catalogue) ||
      !validHash(sourceSha256) || !positive(cap) || !positive(receipt.alpha) || receipt.alpha >= 1 ||
      !Number.isFinite(receipt.toleranceParetoPercent) || receipt.toleranceParetoPercent < 0 || receipt.toleranceParetoPercent > 100 ||
      !Array.isArray(receipt.training) || !receipt.training.length || receipt.training.length > 512 ||
      !Array.isArray(receipt.scores)) throw new Error('Adaptive calibration receipt does not match this search contract')
  const keys = new Set(catalogue.map(candidateEncodingKey))
  const trainingSources = new Set(), trainingKeys = new Set(), calibrationSources = new Set()
  for (const row of receipt.training) {
    if (!row?.point || !keys.has(candidateEncodingKey(row.point)) || !validHash(row.sourceSha256) ||
      row.sourceSha256 === sourceSha256 || !positive(row.sourceCap) || !positive(row.rateRatio) ||
      row.censored !== undefined && row.censored !== true ||
      row.censored && (row.rateRatio <= 1 || row.p5 !== undefined || row.probeSecondsPerSampleSecond !== undefined) ||
      !row.censored && (!Number.isFinite(row.p5) || row.p5 < 0 || row.p5 > 100 || !positive(row.probeSecondsPerSampleSecond))) {
      throw new Error('Invalid frozen adaptive calibration training observation')
    }
    const key = JSON.stringify([row.sourceSha256, candidateEncodingKey(row.point)])
    if (trainingKeys.has(key)) throw new Error('Duplicate frozen calibration coordinate')
    trainingKeys.add(key); trainingSources.add(row.sourceSha256)
  }
  if (trainingSources.size < 2) throw new Error('Adaptive calibration requires two independent training titles')
  for (const row of receipt.scores) {
    if (!validHash(row?.sourceSha256) || row.sourceSha256 === sourceSha256 || trainingSources.has(row.sourceSha256) ||
      calibrationSources.has(row.sourceSha256) || !Number.isFinite(row.residual) || row.residual < 0)
      throw new Error('Invalid independent adaptive calibration title score')
    calibrationSources.add(row.sourceSha256)
  }
  const rank = Math.ceil((receipt.scores.length + 1) * (1 - receipt.alpha))
  const residual = receipt.scores.map(row => row.residual).sort((a,b) => a-b)[rank - 1]
  if (rank !== receipt.rank || !Number.isFinite(residual) || residual !== receipt.residual)
    throw new Error('Insufficient or inconsistent adaptive calibration envelope')
  return { history: trainingHistory(receipt.training, cap),
    calibration: { residual, toleranceParetoPercent: receipt.toleranceParetoPercent } }
}

function qualificationEvidence(capture) {
  const { report, start, sourceBinding, events } = capture
  const q = report.adaptiveQualification
  if (sourceBinding !== 'exact' || !q || report.searchVersion !== ADAPTIVE_CALIBRATION_REVISION ||
      report.executionMode !== 'isolated-search' || report.grainPolicy !== 'preserve' ||
      report.catalogueCoverage?.stopping?.reason !== 'catalogue-exhausted' ||
      report.searchBudgetMs !== null || !validHash(q.scope) || !validHash(report.sourceIdentity?.sha256) ||
      !Array.isArray(q.catalogue) || !q.catalogue.length ||
      q.catalogueDigest !== adaptiveCatalogueDigest(q.catalogue) ||
      start?.adaptiveQualification?.scope !== q.scope || start?.adaptiveQualification?.catalogueDigest !== q.catalogueDigest)
    throw new Error('Require complete, source-bound production-route adaptive qualification: ' + capture.title)
  const keys = new Set(q.catalogue.map(candidateEncodingKey))
  if (keys.size !== q.catalogue.length || report.catalogueCoverage.resolved !== keys.size ||
      report.probeFailures?.length) throw new Error('Incomplete qualification catalogue: ' + capture.title)
  const outcomes = new Map()
  for (const event of events.filter(row => row.event === 'probe-result' && row.phase === 'tuning')) {
    const key = candidateEncodingKey(event.point)
    if (!keys.has(key) || outcomes.has(key) || !positive(event.dispatchWallMs)) throw new Error('Invalid qualification probe')
    const [point] = event.scores ?? [], [bound] = event.savingsRejections ?? []
    if (event.scores?.length === 1 && !event.savingsRejections?.length && point &&
      candidateEncodingKey(point) === key && !point.incompleteMeasurement && !point.qualityRejectedReason &&
      !point.playbackBlockers?.length && !point.grainDiagnostics?.some(row => row.structural) &&
      positive(point.outputBytes) && positive(point.sampledDurationSeconds) &&
      Number.isFinite(point.vmafP5) && point.vmafP5 >= 0 && point.vmafP5 <= 100) {
      outcomes.set(key, { point, probeMs: event.dispatchWallMs,
        rateRatio: point.outputBytes / point.sampledDurationSeconds / capture.cap })
    } else if (event.savingsRejections?.length === 1 && !event.scores?.length && bound &&
      candidateEncodingKey(bound) === key && positive(bound.plannedSampleDurationSeconds) &&
      Number.isSafeInteger(bound.prefixOutputBytes) && bound.prefixOutputBytes / bound.plannedSampleDurationSeconds > capture.cap) {
      outcomes.set(key, { bound, rateRatio: bound.prefixOutputBytes / bound.plannedSampleDurationSeconds / capture.cap })
    } else throw new Error('Qualification requires exact scores or a proven censored size bound: ' + key)
  }
  if (outcomes.size !== keys.size) throw new Error('Qualification trace lacks full coordinate evidence: ' + capture.title)
  return { ...capture, scope: q.scope, catalogue: q.catalogue, catalogueDigest: q.catalogueDigest,
    sourceSha256: report.sourceIdentity.sha256, outcomes }
}

// The replay entry point supplies the shared solver. Receipt validation stays
// dependency-free so ordinary CLI startup does not import native TypeScript.
export function calibrateAdaptiveForecastBound(captures, { trainingTitles, alpha, toleranceParetoPercent, historyLimit },
  { solveOptimStreamProbe, createOptimStreamPosteriorCache }) {
  if (!Array.isArray(trainingTitles) || new Set(trainingTitles).size !== trainingTitles.length ||
      trainingTitles.length < 2 || !positive(alpha) || alpha >= 1 ||
      !Number.isFinite(toleranceParetoPercent) || toleranceParetoPercent < 0 || toleranceParetoPercent > 100 ||
      !Number.isSafeInteger(historyLimit) || historyLimit < trainingTitles.length || historyLimit > 512)
    throw new Error('Specify fixed trainingTitles, alpha, toleranceParetoPercent and historyLimit (at most 512)')
  const rows = captures.map(qualificationEvidence)
  const first = rows[0], titleSet = new Set(rows.map(row => row.title)), sources = new Set(rows.map(row => row.sourceSha256))
  if (!first || titleSet.size !== rows.length || sources.size !== rows.length ||
      trainingTitles.some(title => !titleSet.has(title)) || trainingTitles.length >= rows.length ||
      rows.some(row => row.scope !== first.scope || row.catalogueDigest !== first.catalogueDigest))
    throw new Error('Require one complete qualification per independent title under one exact scope')
  const trainingRows = rows.filter(row => trainingTitles.includes(row.title))
  // Fixed, deterministic round-robin selection by title; no holdout outcomes
  // enter the training set or hyperparameter fitting.
  const queues = trainingRows.map(row => row.catalogue.map(point => {
    const outcome = row.outcomes.get(candidateEncodingKey(point))
    return { point, sourceSha256: row.sourceSha256, sourceCap: row.cap, rateRatio: outcome.rateRatio,
      ...(outcome.bound ? { censored: true } :
        { p5: outcome.point.vmafP5, probeSecondsPerSampleSecond: outcome.probeMs / 1000 / outcome.point.sampledDurationSeconds }) }
  }))
  const training = []
  for (let i = 0; training.length < historyLimit && queues.some(queue => i < queue.length); i++) {
    for (const queue of queues) if (i < queue.length && training.length < historyLimit) training.push(queue[i])
  }
  const scores = []
  for (const row of rows.filter(row => !trainingTitles.includes(row.title))) {
    const attempted = [], measurements = [], bounds = [], seen = new Set(), cache = createOptimStreamPosteriorCache()
    let residual = 0
    // Evaluate every unresolved coordinate at every prefix of the exact
    // unbounded production policy. Stopping can only truncate this trajectory.
    while (seen.size < row.catalogue.length) {
      const pending = row.catalogue.filter(point => !seen.has(candidateEncodingKey(point)))
      let forecasts = 0
      const proposal = solveOptimStreamProbe(row.catalogue, pending, attempted, measurements, row.cap, undefined,
        attempted.length === 0, cache, bounds, { history: trainingHistory(training, row.cap),
          onForecast(forecast) {
            forecasts++
            if (![forecast.logRateLower, forecast.logRateUpper, forecast.qualityUpper].every(Number.isFinite))
              throw new Error('Nonfinite qualification forecast')
            const actual = row.outcomes.get(candidateEncodingKey(forecast.point))
            const logRate = Math.log(actual.rateRatio)
            // For a censored coordinate the actual rate is at least the
            // recorded bound. This is conservative for lower-rate exclusion
            // and sufficient to test the sign of upper-rate feasibility.
            residual = Math.max(residual, forecast.logRateLower - logRate, logRate - forecast.logRateUpper,
              actual.point ? actual.point.vmafP5 / 100 - forecast.qualityUpper : 0)
          } })
      if (forecasts !== pending.length) throw new Error('Adaptive replay failed to cover its full unresolved catalogue')
      if (!proposal) break
      const key = candidateEncodingKey(proposal.point), actual = row.outcomes.get(key)
      seen.add(key); attempted.push(proposal.point)
      if (actual.bound) bounds.push(actual.bound)
      else measurements.push({ point: actual.point, probeMs: actual.probeMs })
    }
    scores.push({ title: row.title, sourceSha256: row.sourceSha256, residual, replayedProbes: attempted.length })
  }
  const rank = Math.ceil((scores.length + 1) * (1 - alpha))
  const residual = scores.map(row => row.residual).sort((a,b) => a-b)[rank - 1] ?? null
  return { revision: ADAPTIVE_CALIBRATION_REVISION, scope: first.scope, catalogueDigest: first.catalogueDigest,
    training, scores, alpha, rank, residual, toleranceParetoPercent,
    status: residual === null ? 'insufficient-independent-titles' : 'finite-adaptive-envelope' }
}
