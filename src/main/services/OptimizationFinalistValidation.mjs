/** Held-out panel and budget are identical in both live entry points. */
export const FINALIST_VALIDATION_POSITIONS = Object.freeze([0.25, 0.65, 0.75])
export const FINALIST_VALIDATION_WINDOW_SECONDS = 1
export function finalistValidationReserveMs(searchBudgetMs) {
  return searchBudgetMs >= 30_000 ? Math.min(60_000, Math.floor(searchBudgetMs * 0.2)) : 0
}

/** One search deadline; the finalist reserve is part of it, not extra runtime. */
export function createOptimizationTimeBudget(totalMs, { reserveFinalist = true, parentSignal, enforceTuning = true } = {}) {
  if (!Number.isSafeInteger(totalMs) || totalMs < 1) throw new RangeError('Optimization time budget must be positive integer milliseconds')
  const startedAt = performance.now()
  const reserveMs = reserveFinalist ? finalistValidationReserveMs(totalMs) : 0
  const tuningMs = totalMs - reserveMs
  const totalTimeout = AbortSignal.timeout(totalMs)
  const tuningTimeout = enforceTuning ? reserveMs ? AbortSignal.timeout(tuningMs) : totalTimeout : undefined
  const combine = timeout => parentSignal && timeout ? AbortSignal.any([parentSignal, timeout]) : timeout ?? parentSignal
  return { reserveMs, tuningDeadline: startedAt + tuningMs, totalDeadline: startedAt + totalMs, tuningTimeout,
    searchSignal: combine(tuningTimeout), validationSignal: combine(totalTimeout) }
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

/** Interleave the same audit panel with search, without retrying an audited coordinate. */
export function createFinalistAudit({ signal, keyOf, measureOne, pickWinner }) {
  const evidence = new Map()
  let winner
  let latest
  return {
    async visit(ranked) {
      if (!ranked.length) return
      latest = await auditRankedFinalists(ranked, signal, async candidate => {
        const key = keyOf(candidate)
        if (evidence.has(key)) return evidence.get(key).result
        const result = await measureOne(candidate)
        signal.throwIfAborted()
        evidence.set(key, { candidate: auditCoordinate(candidate), result })
        return result
      })
      if (latest.winner) winner = winner ? pickWinner(winner, latest.winner) : latest.winner
    },
    outcome() {
      const observations = [...evidence.values()].map(({ candidate, result }) => ({ candidate, ...result }))
      if (winner) return { status: 'validated', winner, observations }
      return latest ? { ...latest, observations } : { status: 'not-started-no-observed-qualifier', observations }
    },
  }
}

