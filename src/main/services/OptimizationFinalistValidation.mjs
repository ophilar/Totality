import { candidateEncodingKey } from './transcoding/OptimStreamSourceIdentity.mjs'
import { OPTIMIZATION_DECISION_MARGINS, sameOptimizationMetricContract } from './OptimizationMetricContract.mjs'

/** Held-out panel and budget are identical in both live entry points. */
export const FINALIST_VALIDATION_POSITIONS = Object.freeze([0.25, 0.65, 0.75])
export const FINALIST_VALIDATION_WINDOW_SECONDS = 1
export const COMPLETED_OUTPUT_VALIDATION_POSITIONS = Object.freeze([0.20, 0.40, 0.80])
export function finalistValidationReserveMs(searchBudgetMs) {
  return searchBudgetMs >= 30_000 ? Math.floor(searchBudgetMs * 0.2) : 0
}

/** Empirical planning estimate, not a runtime guarantee. Only completed,
 * full-window timings are eligible; the holdout's cold preparation is
 * estimated once rather than charged to each finalist. */
export function estimateFinalistPanelMs({ completeProbeMs, coldPreparationMs, finalistCount, tuningWindowSeconds, auditWindowSeconds }) {
  if (!Number.isSafeInteger(finalistCount) || finalistCount < 1 || !completeProbeMs.length ||
      completeProbeMs.some(ms => !Number.isFinite(ms) || ms <= 0) ||
      !Number.isFinite(coldPreparationMs) || coldPreparationMs < 0 ||
      !Number.isFinite(tuningWindowSeconds) || tuningWindowSeconds <= 0 ||
      !Number.isFinite(auditWindowSeconds) || auditWindowSeconds <= 0) return undefined
  // Preserve per-window process overhead for shorter audits. Do not assume
  // throughput scales down linearly merely because clips are shorter.
  const scale = Math.max(1, auditWindowSeconds / tuningWindowSeconds)
  return Math.ceil((coldPreparationMs + finalistCount * Math.max(...completeProbeMs)) * scale)
}

/** An explicit operational deadline splits tuning and held-out validation. Default search is cancellable and unbounded. */
export function createOptimizationTimeBudget(totalMs, { reserveFinalist = true, parentSignal, enforceTuning = true } = {}) {
  if (totalMs === undefined) {
    const signal = parentSignal ?? new AbortController().signal
    return { reserveMs: 0, tuningDeadline: Infinity, totalDeadline: Infinity, tuningTimeout: undefined,
      searchSignal: signal, validationSignal: signal, reserveForFinalists: () => false }
  }
  if (!Number.isSafeInteger(totalMs) || totalMs < 1) throw new RangeError('Optimization time budget must be positive integer milliseconds')
  const startedAt = performance.now()
  let reserveMs = reserveFinalist ? finalistValidationReserveMs(totalMs) : 0
  const totalTimeout = AbortSignal.timeout(totalMs)
  const combine = timeout => parentSignal && timeout ? AbortSignal.any([parentSignal, timeout]) : timeout ?? parentSignal
  const validationSignal = combine(totalTimeout)
  // Capture and unbounded paths retain their existing single deadline.
  const tuningController = enforceTuning && reserveFinalist ? new AbortController() : undefined
  const tuningTimeout = enforceTuning ? tuningController?.signal ?? totalTimeout : undefined
  const searchSignal = tuningTimeout === totalTimeout ? validationSignal : combine(tuningTimeout)
  let timer
  const clear = () => clearTimeout(timer)
  const arm = () => {
    if (!tuningController || searchSignal.aborted) return
    clear()
    const remaining = startedAt + totalMs - reserveMs - performance.now()
    const expire = () => tuningController.abort(new DOMException('Tuning time budget exhausted', 'TimeoutError'))
    if (remaining <= 0) expire()
    else {
      timer = setTimeout(expire, Math.ceil(remaining))
      timer.unref()
    }
  }
  if (tuningController) {
    searchSignal.addEventListener('abort', clear, { once: true })
    validationSignal.addEventListener('abort', clear, { once: true })
    arm()
  }
  return {
    get reserveMs() { return reserveMs },
    get tuningDeadline() { return startedAt + totalMs - reserveMs },
    totalDeadline: startedAt + totalMs, tuningTimeout, searchSignal, validationSignal,
    reserveForFinalists(estimatedMs) {
      if (!reserveFinalist || !Number.isFinite(estimatedMs) || estimatedMs <= reserveMs || searchSignal?.aborted || validationSignal.aborted) return false
      reserveMs = Math.min(totalMs, Math.ceil(estimatedMs))
      arm()
      return true
    },
  }
}

/** Translate measured evidence using the same acceptance policy as search. */
export function evaluateFinalistMeasurement(policy, profile, maximumOutputBytesPerSecond, result) {
  if (!result) return { status: 'insufficient', reason: 'finalist-could-not-be-measured' }
  if (result.sampledSavingsRejections?.length) return { status: 'rejected', reason: 'sampled-projection-proven-no-savings',
    sampledSavingsRejection: result.sampledSavingsRejections[0] }
  const row = result.candidates[0]
  if (!row || row.incompleteMeasurement && !row.qualityRejectedReason && !row.playbackBlockers?.length) {
    return { status: 'insufficient', reason: 'no-comparable-audit-measurement' }
  }
  try {
    policy.selectMeasuredCandidate(profile, [row], maximumOutputBytesPerSecond)
    return { status: 'passed', measurement: row }
  } catch (error) {
    if (!(error instanceof policy.MeasuredQualityError)) throw error
    return { status: 'rejected', reason: error.decisionStatus, measurement: row }
  }
}

/** Predeclared evidence windows must not overlap tuning, previous audits, or each other. */
export function independentValidationPlan(measurement, durationMs, positions, windowSeconds, excluded) {
  const windows = measurement.planMeasuredSampleWindows(durationMs, positions, windowSeconds)
  const overlaps = []
  for (const [index, window] of windows.entries()) {
    for (const other of [...excluded, ...windows.slice(0, index).map((value, i) => ({ ...value, label: `validation-${i + 1}` }))]) {
      if (window.startSeconds < other.startSeconds + other.durationSeconds &&
          other.startSeconds < window.startSeconds + window.durationSeconds) overlaps.push({ windowIndex: index, with: other.label })
    }
  }
  return { positions, windows, overlaps, independent: overlaps.length === 0 }
}

/** Choose one holdout before any comparison arm is scored. If the preferred
 * panel overlaps either tuning scheme, allocate equal-length windows in the
 * remaining gaps using only temporal geometry, never measured quality. */
export function independentComparisonPlan(measurement, durationMs, positions, windowSeconds, excluded) {
  const preferred = independentValidationPlan(measurement, durationMs, positions, windowSeconds, excluded)
  if (preferred.independent) return preferred
  const duration = durationMs / 1000
  const length = preferred.windows[0].durationSeconds
  const margin = Number.EPSILON * Math.max(1, duration) * 8
  const slot = length + 2 * margin
  const gaps = []
  let end = 0
  for (const window of [...excluded].sort((a, b) => a.startSeconds - b.startSeconds)) {
    if (window.startSeconds > end) gaps.push({ start: end, end: window.startSeconds })
    end = Math.max(end, window.startSeconds + window.durationSeconds)
  }
  if (end < duration) gaps.push({ start: end, end: duration })
  const selected = []
  for (let i = 0; i < positions.length; i++) {
    gaps.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start)
    const gap = gaps.shift()
    if (!gap || gap.end - gap.start < slot) return preferred
    // Place a centered grid slot, retaining the maximum remaining capacity.
    const count = Math.floor((gap.end - gap.start) / slot)
    const start = gap.start + ((gap.end - gap.start) - count * slot) / 2 + Math.floor((count - 1) / 2) * slot
    selected.push((start + slot / 2) / duration)
    if (start > gap.start) gaps.push({ start: gap.start, end: start })
    if (start + slot < gap.end) gaps.push({ start: start + slot, end: gap.end })
  }
  const plan = independentValidationPlan(measurement, durationMs, selected.sort((a, b) => a - b), windowSeconds, excluded)
  return plan.independent ? plan : preferred
}

export function isAbortFrom(error, signal) {
  return signal.aborted && (error === signal.reason || error?.name === 'AbortError' || error?.name === 'TimeoutError')
}

function auditCoordinate(candidate) {
  const { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth, measuredEncoderControl } = candidate
  return { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth, measuredEncoderControl }
}

/** Fixed audit panel, canonical order; insufficient evidence never promotes a lower rank. */
export async function auditRankedFinalists(ranked, signal, measureOne) {
  const observations = []
  for (const candidate of ranked) {
    if (signal.aborted) return { status: 'insufficient-validation', reason: 'search-deadline', observations }
    let result
    try {
      result = await measureOne(candidate)
    } catch (error) {
      if (!isAbortFrom(error, signal)) throw error
      return { status: 'insufficient-validation', reason: 'search-deadline', observations }
    }
    if (signal.aborted) return { status: 'insufficient-validation', reason: 'search-deadline', observations }
    observations.push({ candidate: auditCoordinate(candidate), ...result })
    if (result.status === 'passed') return { status: 'validated', winner: result.measurement, observations }
    if (result.status !== 'rejected') return { status: 'insufficient-validation', reason: result.reason, observations }
  }
  return { status: 'no-audited-qualifier', observations }
}

/** One held-out measurement panel per input. Identical encoding coordinates
 * share measured evidence across roles and subsequent publication audits.
 * Diagnostic scores are not publication approval. */
export function createIndependentFinalistPanel(signal, measureOne) {
  const cache = new Map()
  const measure = candidate => {
    const key = candidateEncodingKey(candidate)
    if (!cache.has(key)) {
      signal.throwIfAborted()
      cache.set(key, Promise.resolve(measureOne(candidate)))
    }
    return cache.get(key)
  }
  const auditChoices = async (choices, tuningCandidates) => {
    const byKey = new Map(tuningCandidates.map(row => [candidateEncodingKey(row), row]))
    const observations = []
    for (const choice of choices) {
      if (signal.aborted) break
      const candidate = byKey.get(candidateEncodingKey(choice.candidate))
      if (!candidate) throw new Error('Profile finalist lacks tuning evidence')
      let result
      try {
        result = await measure(candidate)
      } catch (error) {
        if (!isAbortFrom(error, signal)) throw error
        break
      }
      if (signal.aborted) break
      const row = result?.candidates[0]
      if (result?.sampledSavingsRejections?.length) {
        observations.push({ ...choice, status: 'rejected', reason: 'sampled-projection-proven-no-savings' })
      } else if (!row || row.incompleteMeasurement) {
        observations.push({ ...choice, status: 'insufficient', reason: row?.qualityRejectedReason ?? 'no-comparable-audit-measurement' })
      } else if (row.qualityRejectedReason || row.playbackBlockers?.length) {
        observations.push({ ...choice, status: 'rejected', reason: row.qualityRejectedReason ?? row.playbackBlockers.join('; '), measurement: row })
      } else {
        if (candidateEncodingKey(row) !== candidateEncodingKey(candidate)) throw new Error('Finalist observation coordinate mismatch')
        if (!sameOptimizationMetricContract(candidate.metricBasis, row.metricBasis))
          throw new Error('Finalist observation metric contract mismatch')
        observations.push({ ...choice, status: 'observed', measurement: row })
      }
    }
    return { status: observations.length === choices.length && observations.every(row => row.status !== 'insufficient')
      ? 'panel-observed' : 'panel-incomplete', observations }
  }
  // An incomplete comparison is authoritative: only a completed panel with no
  // qualifier permits a ranked audit. Reuse the same coordinate measurements.
  const qualify = async (policy, profile, cap, economics, diagnostics, ranked) => {
    const outcome = diagnostics ? selectIndependentPanelFinalist(policy, profile, cap, economics, diagnostics) : undefined
    if (outcome && outcome.status !== 'no-audited-qualifier') return outcome
    const candidates = ranked()
    if (candidates === undefined) return undefined
    return auditRankedFinalists(candidates, signal, async candidate =>
      evaluateFinalistMeasurement(policy, profile, cap, await measure(candidate)))
  }
  const auditProfiles = async (policy, cap, economics, tuningCandidates, choices) => {
    const panel = await auditChoices(choices, tuningCandidates)
    const heldOutChoices = policy.inBudgetOptimStreamChoices(panel.observations.flatMap(row =>
      row.status === 'observed' ? [row.measurement] : []), cap, economics)
    return { panel, heldOutChoices }
  }
  return { measure, auditChoices, auditProfiles, qualify }
}


/** Select from the common held-out panel, not from tuning order. An
 * incomplete panel cannot establish a relative winner among its finalists.
 * Definitive rejections may be excluded; no unmeasured row is promoted. */
export function selectIndependentPanelFinalist(policy, profile, cap, economics, panel) {
  const observations = panel.observations.map(row => {
    const result = row.status === 'observed'
      ? evaluateFinalistMeasurement(policy, profile, cap, { candidates: [row.measurement] })
      : { status: row.status, reason: row.reason, ...(row.measurement ? { measurement: row.measurement } : {}) }
    return { candidate: auditCoordinate(row.candidate), ...result }
  })
  if (panel.status !== 'panel-observed' || observations.some(row => row.status === 'insufficient')) {
    return { status: 'insufficient-validation', reason: 'independent-profile-panel-incomplete', observations }
  }
  const eligible = observations.filter(row => row.status === 'passed').map(row => row.measurement)
  if (!eligible.length) return { status: 'no-audited-qualifier', observations }
  try {
    // Independent evidence is authoritative for finalist choice. A smaller
    // candidate may win inside the quality margin, while a materially lower
    // validated quality point cannot win solely because it is compact.
    const qualityLeader = [...eligible].sort((left, right) =>
      right.vmafMean - left.vmafMean || right.vmafP5 - left.vmafP5 || left.cambiMean - right.cambiMean)[0]
    const withinDecisionMargin = eligible.filter(candidate =>
      candidate.vmafMean >= qualityLeader.vmafMean - OPTIMIZATION_DECISION_MARGINS.vmafMean &&
      candidate.vmafP5 >= qualityLeader.vmafP5 - OPTIMIZATION_DECISION_MARGINS.vmafP5 &&
      candidate.cambiMean <= qualityLeader.cambiMean + OPTIMIZATION_DECISION_MARGINS.cambiMean)
    const winner = policy.selectMeasuredCandidate(profile, withinDecisionMargin, cap, economics)
    return { status: 'validated', winner, observations }
  } catch (error) {
    if (!(error instanceof policy.MeasuredQualityError)) throw error
    return { status: 'no-audited-qualifier', observations }
  }
}
