import { describe, expect, it, vi } from 'vitest'
import { gaussianAxisIntegral } from '@fluxcommon/optimization'
import { nextOptimStreamProbeAsync, candidateEncodingKey, countResolvedOptimizationCoordinates } from '@main/services/MeasuredOptimizationPolicy'
import { optimStreamObjectiveSteps, solveOptimStreamProbe, boundedQualityImprovement, createOptimStreamPosteriorCache, softCompressionSlope, logBoundedQualityImprovement, logNormalCdf, lowerBoundGaussianUpdate, calibratedAdaptiveParetoGap, titleLaneQualityPrior } from '@main/services/OptimStreamObjective'
import { createOptimizationSolver } from '@main/services/OptimizationSolver'
import type { CandidateEncodingParameters, MeasuredCandidate } from '@main/services/MeasuredOptimizationPolicy'

const point = (preset: string, quality: number): CandidateEncodingParameters => ({
  encoder: 'encoder', gpuId: 'device', preset, quality, measuredBitDepth: 10,
})
const measured = (p: CandidateEncodingParameters, overrides: Partial<MeasuredCandidate> = {}): MeasuredCandidate => ({
  ...p, sampledDurationSeconds: 1, outputBytes: 80, encodingDurationMs: 3000,
  vmafP5: 90, vmafMean: 96, cambiMean: 0, ...overrides,
})

describe('objective-driven OptimStream proposals', () => {
  it.each(['identity', 'survival', 'inverse-exp'] as const)(
    'matches independent numerical integration of the %s posterior utility', transform => {
      for (const [mean, sd] of [[0, 1], [-2, .3], [2, .7], [0, 0]]) {
        let expected = 0
        const step = .002
        for (let z = -10 + step / 2; z < 10; z += step) {
          const x = mean + sd * z
          const utility = transform === 'identity' ? x : transform === 'survival' ? 1 - Math.exp(x) : Math.exp(-x)
          expected += Math.max(0, Math.min(1, utility)) * Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * step
        }
        expect(gaussianAxisIntegral(mean, sd, transform, 0, 1)).toBeCloseTo(expected, 6)
      }
    })
  it('remeasures the same-title winner before adaptive refinement and covers an untried encoder', async () => {
    const qsv = { ...point('medium', 21), encoder: 'qsv_h265', gpuId: 'intel' }
    const qsvNext = { ...qsv, quality: 22 }
    const nvenc = { ...point('p5', 31.5), encoder: 'nvenc_av1', gpuId: 'nvidia' }
    const nvencNext = { ...nvenc, quality: 40 }
    const domain = [qsv, qsvNext, nvenc, nvencNext]
    const crossSource = { candidateKey: candidateEncodingKey(qsv), probeWallMs: 1000 }
    const warmStarts = [crossSource, { candidateKey: candidateEncodingKey(nvenc), probeWallMs: 1000, sameSource: true as const }]
    const options = { warmStarts, feasibilityPolicy: { history: [] }, maximumOutputBytesPerSecond: 100 }
    expect(await nextOptimStreamProbeAsync(undefined, domain, [], new Set(), options)).toEqual(nvenc)
    const onDecision = vi.fn()
    const cold = await nextOptimStreamProbeAsync(undefined, domain, [], new Set(), { ...options, warmStarts: [] })
    expect(await nextOptimStreamProbeAsync(undefined, domain, [], new Set(),
      { ...options, warmStarts: [crossSource], onDecision })).toEqual(cold)
    expect(onDecision.mock.calls[0][0].reason).not.toBe('objective-warm-start')
    const exact = new Set([candidateEncodingKey(nvenc)])
    expect(await nextOptimStreamProbeAsync(undefined, domain, [measured(nvenc)], exact,
      { ...options, firstProbe: true })).toMatchObject({ encoder: 'qsv_h265' })
    const economicCoverage = await nextOptimStreamProbeAsync(undefined, domain, [measured(nvenc)], exact, {
      ...options, firstProbe: true,
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: 1 } },
    })
    expect(economicCoverage?.encoder).toBe('qsv_h265')
    const priorQsv = measured(qsv)
    const attempted = new Set([candidateEncodingKey(qsv)])
    expect(await nextOptimStreamProbeAsync(undefined, domain, [priorQsv], attempted,
      { ...options, warmStarts: [], firstProbe: false, probeWallMs: new Map([[candidateEncodingKey(qsv), 1000]]) }))
      .toMatchObject({ encoder: 'nvenc_av1' })
  })

  it('shares title quality across encoder lanes without treating repeated probes as independent lanes', () => {
    const prior = titleLaneQualityPrior([[.9,.94],[.96]])
    expect(prior?.mean).toBeCloseTo(.94)
    expect(prior?.sd).toBeGreaterThan(.2)
    const repeated = titleLaneQualityPrior([[.9,.94,.9,.94],[.96]])
    expect(repeated?.mean).toBeCloseTo(prior!.mean)
    expect(repeated?.sd).toBeCloseTo(prior!.sd)
    expect(titleLaneQualityPrior([])).toBeUndefined()
    expect(titleLaneQualityPrior([[.95]])?.sd).toBeCloseTo(1 / Math.sqrt(12))
  })

  it('bounds both objectives, including a missed savings improvement on a quality plateau', () => {
    const forecasts = [
      { point: point('a', 8), logRateLower: .5, logRateUpper: 1, qualityUpper: 1 },
      { point: point('a', 32), logRateLower: Math.log(.2), logRateUpper: .3, qualityUpper: .9 },
    ]
    const frontier = [{ quality: .9, savings: .4 }]
    expect(calibratedAdaptiveParetoGap(frontier, forecasts, 0)).toBeCloseTo(40)
    // A broad expansion can add more area than its maximum pointwise gap.
    expect(calibratedAdaptiveParetoGap([{ quality: .8, savings: .8 }], [
      { point: point('a', 32), logRateLower: Math.log(.1), logRateUpper: 0, qualityUpper: .9 },
    ], 0)).toBeCloseTo(17)
    expect(calibratedAdaptiveParetoGap([...frontier, { quality: .9, savings: .8 }], forecasts, 0)).toBeCloseTo(0)
    expect(calibratedAdaptiveParetoGap(frontier, [{ ...forecasts[0], logRateLower: NaN }], 0)).toBeUndefined()
    // Different points separately attaining each extreme do not cover a new joint tradeoff.
    expect(calibratedAdaptiveParetoGap([{ quality: 1, savings: .2 }, { quality: .2, savings: 1 }], forecasts, 0)).toBeCloseTo(60)
  })
  it('does not certify convergence just because observed P5 is already 100', () => {
    const a = point('a', 20), b = point('a', 30), c = point('other', 40)
    const seen = [{ point: measured(a, { vmafP5: 100, outputBytes: 60 }), probeMs: 1000 }]
    const bounds = vi.fn(), forecasts = vi.fn()
    solveOptimStreamProbe([a,b,c], [b], [a], seen, 100, undefined, false, undefined, [],
      { history: [], calibration: { residual: .1, toleranceParetoPercent: 0 }, onForecast: forecasts, onConvergenceBound: bounds })
    expect(forecasts).toHaveBeenCalledTimes(2)
    expect(bounds.mock.calls[0][0]).toBeGreaterThan(0)
  })

  it('stops when every posterior gain is below its paired compute cost despite quality upper bounds of 100', () => {
    const a = point('a', 20), b = point('a', 22)
    const software = { ...point('slow', 21), encoder: 'x265', gpuId: undefined }
    const catalogue = [a, b, software]
    const seen = [{ point: measured(a, { vmafP5: 95, vmafMean: 97, cambiMean: 0, outputBytes: 50 }), probeMs: 1000 }]
    const assessment = vi.fn(), stop = vi.fn()
    const result = solveOptimStreamProbe(catalogue, [b, software], [a], seen, 100, undefined, false, undefined, [],
      { history: [], economics: { sourceDurationSeconds: 1, bytesPerComputeSecond: 1000 },
        onEconomicAssessment: assessment, onEconomicStop: stop })
    expect(result).toBeUndefined()
    expect(stop).toHaveBeenCalledOnce()
    expect(assessment.mock.calls[0][0]).toMatchObject({ status: 'economical-to-stop', maximumQualityUpper: 1 })
    expect(assessment.mock.calls[0][0].netValueBytes).toBeLessThan(0)
  })

  it('permits bounded economic stopping on the whole remaining utility cost bound', () => {
    const a = point('a', 20), b = point('a', 22), c = point('a', 24)
    const catalogue = [a, b, c]
    const seen = [{ point: measured(a, { outputBytes: 50 }), probeMs: 1000 }]
    const stop = vi.fn(), assessment = vi.fn()
    const policy = { history: [], economics: { sourceDurationSeconds: 1, bytesPerComputeSecond: 1000 },
      onEconomicStop: stop, onEconomicAssessment: assessment }
    const budget = { remainingMs: 10000 }
    expect(solveOptimStreamProbe(catalogue, [b,c], [a], seen, 100, budget, false, undefined, [], policy)).toBeUndefined()
    expect(stop).toHaveBeenCalledOnce()
    expect(assessment.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'economical-to-stop', gainIsUpperBound: true })
    stop.mockClear()
    solveOptimStreamProbe(catalogue, [c], [a,b], seen, 100, budget, false, undefined, [], policy)
    expect(stop).not.toHaveBeenCalled()
    solveOptimStreamProbe(catalogue, [b,c], [a], seen, 100, budget, false, undefined, [], { ...policy, coverageOnly: true })
    expect(stop).not.toHaveBeenCalled()
    expect(solveOptimStreamProbe(catalogue, [b,c], [a], seen, 100, budget, false, undefined, [], {
      ...policy, economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: .01 },
    })?.point).toBeDefined()
    expect(stop).not.toHaveBeenCalled()
    const bound = vi.fn()
    solveOptimStreamProbe(catalogue, [b,c], [a], seen, 100, budget, false, undefined, [], {
      history: [], calibration: { residual: 0, toleranceParetoPercent: 100 }, onConvergenceBound: bound,
    })
    expect(bound).not.toHaveBeenCalled()
  })

  it('stops a bounded search when its only affordable remaining action has nonpositive expected value', () => {
    const a = point('a', 20), b = point('a', 22)
    const row = measured(a, { outputBytes: 50, vmafP5: 95, vmafMean: 97, cambiMean: 0 })
    const seen = [{ point: row, probeMs: 1000 }]
    const assessment = vi.fn(), stop = vi.fn()
    const run = (valuation: number) => solveOptimStreamProbe([a,b], [b], [a], seen, 100,
      { remainingMs: 60_000 }, false, undefined, [], {
        history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: valuation },
        onEconomicAssessment: assessment, onEconomicStop: stop,
      })
    expect(run(1)?.point).toEqual(b)
    const initial = assessment.mock.calls.at(-1)![0]
    expect(initial.status).toBe('benefit-exceeds-cost')
    const remaining = 100_000 * (1 - .5 * .95 * .97)
    const gain = initial.expectedAdditionalUtilityBytes
    expect(gain).toBeLessThan(remaining)
    const valuation = (gain + remaining) / 2 / initial.probeCostBytes
    expect(run(valuation)).toBeUndefined()
    const receipt = assessment.mock.calls.at(-1)![0]
    expect(receipt).toMatchObject({ status: 'economical-to-stop',
      forecastCoverage: { resolvedTrajectory: true, priced: 1, total: 1 },
      boundedContinuation: { costAdmissibleActions: 1 } })
    expect(receipt.boundedContinuation.minimumFirstCostBytes).toBeLessThan(remaining)
    expect(receipt.boundedContinuation.upperNetBytes).toBeLessThan(0)
    expect(stop).toHaveBeenCalledOnce()
    expect(stop.mock.calls[0][0].optimisticAdditionalBytes).toBeLessThan(stop.mock.calls[0][0].minimumEstimatedProbeCostBytes)
  })

  it('takes a positive-value posterior probe rather than stopping because of its uncertainty', () => {
    const a = point('a', 20), b = point('a', 22)
    const seen = [{ point: measured(a, { outputBytes: 90, vmafP5: 90, vmafMean: 95 }), probeMs: 1000 }]
    const assessment = vi.fn()
    expect(solveOptimStreamProbe([a,b], [b], [a], seen, 100, undefined, false, undefined, [],
      { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: .01 },
        onEconomicAssessment: assessment })?.point).toEqual(b)
    expect(assessment.mock.calls[0][0].netValueBytes).toBeGreaterThan(0)
  })

  it('evaluates correlated second-probe choices before economic stopping on a small domain', () => {
    const a = point('a', 20), b = point('a', 22), c = point('a', 24)
    const seen = [{ point: measured(a, { outputBytes: 90, vmafP5: 90, vmafMean: 95 }), probeMs: 1000 }]
    const assessment = vi.fn()
    const selected = solveOptimStreamProbe([a,b,c], [b,c], [a], seen, 100, undefined, false, undefined, [],
      { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: .01 },
        onEconomicAssessment: assessment })
    const receipt = assessment.mock.calls[0][0]
    expect(candidateEncodingKey(selected!.point)).toBe(candidateEncodingKey(receipt.valueOfInformationCoordinate))
    expect(receipt.lookahead).toMatchObject({ horizon: 2, candidates: 2, fantasies: 16, restricted: true })
    expect(receipt.lookahead.continuationNetBytes).toBeGreaterThanOrEqual(0)
    expect(receipt.netValueBytes).toBeCloseTo(receipt.lookahead.oneStepNetBytes + receipt.lookahead.continuationNetBytes)
  })

  it('keeps unresolved experimental lookahead from authorizing an economic stop', () => {
    const a = point('a', 20), b = point('a', 22), c = point('a', 24)
    const seen = [{ point: measured(a, { outputBytes: 90, vmafP5: 90, vmafMean: 95 }), probeMs: 1000 }]
    const assessment = vi.fn(), stop = vi.fn()
    const run = (bytesPerComputeSecond: number, lookaheadRefinement?: {
      initialFantasyCount: number; maxFantasyCount: number; absoluteTolerance: number
    } | { requireCoverage: true }) => solveOptimStreamProbe([a,b,c], [b,c], [a], seen, 100, undefined, false, undefined, [],
        { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond, lookaheadRefinement },
          onEconomicAssessment: assessment, onEconomicStop: stop })
    // Locate a negative-value, still-shortlisted fixture. Costs above the
    // uncovered-volume bound bypass quadrature and do not test this gate.
    let valuation: number | undefined
    for (const candidate of [1000, 2000, 4000, 8000, 16000, 32000, 50000, 70000]) {
      const result = run(candidate)
      const receipt = assessment.mock.calls.at(-1)![0]
      if (result === undefined && receipt.lookahead && receipt.netValueBytes < 0) {
        valuation = candidate
        break
      }
    }
    expect(valuation).toBeDefined()
    expect(stop).toHaveBeenCalled()
    const automatic = assessment.mock.calls.at(-1)![0].lookahead
    expect(automatic.refinement).toMatchObject({ status: 'stop-supported', basis: 'probe-cost-relative', optimalityCertified: false })
    expect(automatic.fantasies).toBeGreaterThanOrEqual(64)
    expect(automatic.fantasies).toBeLessThanOrEqual(256)
    expect(assessment.mock.calls.at(-1)![0].shortlistCoverage).toMatchObject({ status: 'enumerated', omitted: 0, strictReplay: false })
    stop.mockClear()
    expect(run(valuation!, { requireCoverage: true })).toBeUndefined()
    expect(stop).toHaveBeenCalled()
    expect(assessment.mock.calls.at(-1)![0].shortlistCoverage).toMatchObject({ status: 'enumerated', omitted: 0, strictReplay: true })
    expect(assessment.mock.calls.at(-1)![0].lookahead.refinement).toMatchObject({ status: 'stop-supported', basis: 'probe-cost-relative' })
    stop.mockClear()
    expect(run(valuation!, { initialFantasyCount: 4, maxFantasyCount: 16, absoluteTolerance: 1 })?.point).toBeDefined()
    const receipt = assessment.mock.calls.at(-1)![0]
    expect(receipt.lookahead).toMatchObject({ fantasies: 16, restricted: true,
      refinement: { status: 'unresolved', optimalityCertified: false, basis: 'explicit-replay', absoluteTolerance: 1 } })
    expect(stop).not.toHaveBeenCalled()
  })

  it('retains log-rate uncertainty with two similar rate observations at one CQ', () => {
    // Lower Decks: the first two HEVC measurements differed in preset/depth
    // but shared CQ30; the untested CQ11.5 rate was far above the nominal
    // interval. Near-equal rates are not evidence of a flat CQ response.
    const a = { ...point('p5', 30), encoder: 'nvenc_h265', measuredBitDepth: 8 as const }
    const b = { ...point('p6', 30), encoder: 'nvenc_h265' }
    const c = { ...b, quality: 11.5 }, d = { ...b, quality: 1.5 }
    const catalogue = [a,b,c,d], cap = 5_028_312.280990727
    const cache = createOptimStreamPosteriorCache()
    const forecast = (secondRate: number, economics: boolean, posteriorCache = cache) => {
      const onForecast = vi.fn()
      const seen = [
        { point: measured(a, { sampledDurationSeconds: 3, outputBytes: 546171 }), probeMs: 15470 },
        { point: measured(b, { sampledDurationSeconds: 3, outputBytes: secondRate * 3 }), probeMs: 15730 },
      ]
      solveOptimStreamProbe(catalogue, [c,d], [a,b], seen, cap, { remainingMs: 60_000 },
        false, posteriorCache, [], { history: [], onForecast,
          ...(economics ? { economics: { sourceDurationSeconds: 1639.2, bytesPerComputeSecond: 1e12 } } : {}) })
      return onForecast.mock.calls.find(([row]) => candidateEncodingKey(row.point) === candidateEncodingKey(c))![0]
    }
    const narrow = forecast(168495, false)
    const regularized = forecast(168495, true)
    expect(narrow.logRateUpper - narrow.logRateLower).toBeLessThan(.3)
    expect(regularized.logRateUpper - regularized.logRateLower).toBeGreaterThan(.5)
    expect(regularized.logRateUpper).toBeGreaterThan(narrow.logRateUpper)
    expect(regularized.logRateLower).toBeLessThan(narrow.logRateLower)
    // Exact equality and a tiny perturbation no longer alternate between a
    // weak unit prior and near-zero residual variance.
    const exact = forecast(182057, true)
    const perturbed = forecast(182057.01, true)
    expect(perturbed.logRateUpper).toBeCloseTo(exact.logRateUpper, 5)
    expect(perturbed.logRateLower).toBeCloseTo(exact.logRateLower, 5)
    expect(regularized).toEqual(forecast(168495, true, createOptimStreamPosteriorCache()))
    expect(narrow).toEqual(forecast(168495, false, createOptimStreamPosteriorCache()))
  })

  it('preserves unchanged posterior channels when other-lane quality priors change', () => {
    const a = point('a', 20), b = point('a', 22)
    const gpu = { ...point('other', 24), encoder: 'nvenc_av1', gpuId: 'nvidia' }
    const gpuNext = { ...gpu, quality: 26 }
    const domain = [a,b,gpu,gpuNext]
    const cache = createOptimStreamPosteriorCache()
    const seen = [{ point: measured(a), probeMs: 1000 }]
    const run = (rows: typeof seen, posteriorCache = cache, bytesPerComputeSecond = .01) => {
      const receipt = vi.fn(), forecast = vi.fn(), stop = vi.fn()
      const decision = solveOptimStreamProbe(domain, domain.filter(p => !rows.some(r => candidateEncodingKey(r.point) === candidateEncodingKey(p))),
        rows.map(r=>r.point), rows, 100, undefined, false, posteriorCache, [],
        { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond },
          onForecast: forecast, onEconomicAssessment: receipt, onEconomicStop: stop })
      const assessment = receipt.mock.calls[0][0]
      return { timing: assessment.objectiveTiming, evidence: { decision, forecasts: forecast.mock.calls,
        stop: stop.mock.calls, assessment: { ...assessment, objectiveTiming: undefined,
          lookahead: assessment.lookahead && { ...assessment.lookahead, wallMs: undefined } } } }
    }
    run(seen)
    const next = [...seen, { point: measured(b, { vmafP5: 91, vmafMean: 97 }), probeMs: 1000 }]
    const warm = run(next)
    expect(warm.timing).toMatchObject({ cachedChannels: 6, freshChannels: 4 })
    expect(warm.evidence).toEqual(run(next, createOptimStreamPosteriorCache()).evidence)
    const costly = run(next, cache, 1e9)
    expect(costly.timing).toMatchObject({ cachedChannels: 10, freshChannels: 0 })
    expect(costly.evidence.decision).toBeUndefined()
    expect(costly.evidence.stop).toHaveLength(1)
    expect(costly.evidence).toEqual(run(next, createOptimStreamPosteriorCache(), 1e9).evidence)
  })

  it('keeps rate and banding residuals from inflating the P5 forecast, and identifies the maximum-quality blocker', () => {
    const a = point('a', 20), b = point('a', 22), c = point('a', 24)
    const seen = [
      { point: measured(a, { outputBytes: 50, vmafP5: 90, vmafMean: 94, cambiMean: 0 }), probeMs: 1000 },
      { point: measured(b, { outputBytes: 40, vmafP5: 89, vmafMean: 93, cambiMean: 1 }), probeMs: 1000 },
    ]
    const run = (logRate: number, p5: number) => {
      const assessment = vi.fn()
      solveOptimStreamProbe([a,b,c], [c], [a,b], seen, 100, undefined, false, undefined, [],
        { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 10,
          observedResiduals: { logRate, p5, mean: 0, logCambi: 1 } }, onEconomicAssessment: assessment })
      return assessment.mock.calls[0][0]
    }
    const clean = run(0, 0)
    const rateMiss = run(1, 0)
    const qualityMiss = run(1, .2)
    expect(rateMiss.maximumQualityUpper).toBe(clean.maximumQualityUpper)
    expect(qualityMiss.maximumQualityUpper).toBe(1)
    expect(qualityMiss.maximumQualityCoordinate).toEqual(c)
    expect(qualityMiss.maximumQualityForecast.residual).toBe(.2)
    expect(qualityMiss.qualityBlockingCoordinate).toEqual(c)
  })

  it.each([
    { encodingDurationMs: 1500 },
    { outputBytes: 75 },
    { vmafP5: 95 },
    { vmafMean: 97 },
    { cambiMean: 2 },
  ])('reuses immutable Hybrid posterior factors after changing %j', change => {
    const a = point('a', 20), b = point('a', 22), c = point('a', 24), d = point('a', 26)
    const domain = [a,b,c,d]
    const cache = createOptimStreamPosteriorCache()
    const seen = [{ point: measured(a), probeMs: 4000 }]
    const run = (rows: typeof seen, posteriorCache = cache) => {
      const receipt = vi.fn()
      const decision = solveOptimStreamProbe(domain,
        domain.filter(p => !rows.some(row => candidateEncodingKey(row.point) === candidateEncodingKey(p))),
        rows.map(row => row.point), rows, 100, undefined, false, posteriorCache, [],
        { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: 0,
          terminalObjectives: ['savings', 'p5', 'mean', 'banding', 'encode-effort'] },
          onEconomicAssessment: receipt })
      const assessment = receipt.mock.calls[0][0]
      return { timing: assessment.objectiveTiming, evidence: { decision,
        assessment: { ...assessment, objectiveTiming: undefined,
          lookahead: assessment.lookahead && { ...assessment.lookahead, wallMs: undefined } } } }
    }
    expect(run(seen).timing).toMatchObject({ freshFits: 6, cachedFits: 0 })
    const warm = run(seen)
    expect(warm.timing).toMatchObject({ freshFits: 0, cachedFits: 6 })
    expect(warm.evidence).toEqual(run(seen, createOptimStreamPosteriorCache()).evidence)
    const updated = [{ point: measured(a, change), probeMs: 4000 }]
    const changed = run(updated)
    expect(changed.timing).toMatchObject({ freshFits: 1, cachedFits: 5 })
    expect(changed.evidence).toEqual(run(updated, createOptimStreamPosteriorCache()).evidence)
  })

  it('reuses posterior predictions without changing economic decisions', () => {
    const a = point('a', 20), b = point('a', 30)
    const software = { ...point('slow', 21), encoder: 'x265', gpuId: undefined }
    const catalogue = [a, b, software]
    const seen = [
      { point: measured(a, { vmafP5: 100, vmafMean: 100, cambiMean: 0, outputBytes: 50 }), probeMs: 1000 },
    ]
    const policy = { history: [], economics: { sourceDurationSeconds: 100, bytesPerComputeSecond: 10 } }
    const cache = createOptimStreamPosteriorCache()
    const run = (posteriorCache = cache) => solveOptimStreamProbe(catalogue, [b, software], [a],
      seen, 100, undefined, false, posteriorCache, [], policy)
    expect(run()).toEqual(run(createOptimStreamPosteriorCache()))
    const newSeen = [...seen, { point: measured(software, { vmafP5: 90, vmafMean: 92, cambiMean: 1 }), probeMs: 1000 }]
    const next = (posteriorCache: ReturnType<typeof createOptimStreamPosteriorCache>) =>
      solveOptimStreamProbe(catalogue, [b], [a, software], newSeen, 100, undefined, false, posteriorCache, [], policy)
    expect(next(cache)).toEqual(next(createOptimStreamPosteriorCache()))
  })

  it('conditions a Gaussian on the magnitude of a censored lower rate bound', () => {
    const small = lowerBoundGaussianUpdate(0, 1, 0)
    const large = lowerBoundGaussianUpdate(0, 1, 2)
    expect(small.mean).toBeCloseTo(Math.sqrt(2 / Math.PI), 5)
    expect(small.variance).toBeCloseTo(1 - 2 / Math.PI, 5)
    expect(large.mean).toBeGreaterThan(small.mean)
    expect(large.mean).toBeGreaterThan(2)
    expect(large.variance).toBeLessThan(small.variance)
    expect(large.logLikelihood).toBeLessThan(small.logLikelihood)
    expect(lowerBoundGaussianUpdate(0, 1, 40).mean).toBeGreaterThan(40)
  })

  it('ranks tiny constrained improvements in log space instead of underflowing to a tie', () => {
    expect(logNormalCdf(-40)).toBeLessThan(-800)
    const small = logBoundedQualityImprovement(.9, .1, .01)
    const larger = logBoundedQualityImprovement(.9, .2, .01)
    expect(Number.isFinite(small)).toBe(true)
    expect(larger).toBeGreaterThan(small)
    expect(Math.exp(logBoundedQualityImprovement(.9, .9, .1))).toBeCloseTo(.0315627, 5)
    expect(logBoundedQualityImprovement(1, .9, .1)).toBe(-Infinity)
  })

  it('learns positive savings and negative fidelity slopes, with soft rather than hard sign constraints', () => {
    const rows = (a: number, b: number) => [
      { family: 'same', compression: 0, value: a },
      { family: 'same', compression: 1, value: b },
    ]
    expect(softCompressionSlope(rows(.1, .7), 1)).toBeCloseTo(.6)
    expect(softCompressionSlope(rows(.99, .79), -1)).toBeCloseTo(-.2)
    const unexpectedSavings = softCompressionSlope(rows(.7, .1), 1)
    const unexpectedQuality = softCompressionSlope(rows(.79, .99), -1)
    expect(unexpectedSavings).toBeLessThan(0)
    expect(unexpectedSavings).toBeGreaterThan(-.6)
    expect(unexpectedQuality).toBeGreaterThan(0)
    expect(unexpectedQuality).toBeLessThan(.2)
    expect(softCompressionSlope([{ family: 'one', compression: 0, value: .99 },
      { family: 'two', compression: 1, value: .1 }], -1)).toBe(0)
  })

  it('starts with compression and transfers feasibility without treating other titles as measured', () => {
    const low = point('a', 8), middle = point('a', 32), high = point('a', 45)
    const domain = [low, middle, high]
    expect(solveOptimStreamProbe(domain, domain, [], [], 100, undefined, true, undefined, [], { history: [] })?.point).toBe(high)
    const history = [
      { point: low, sourceSha256: 'a', rateRatio: 2, sourceRateRatio: 1 },
      { point: middle, sourceSha256: 'b', rateRatio: .8, sourceRateRatio: 1 },
    ]
    expect(solveOptimStreamProbe(domain, [low, middle], [], [], 100, undefined, true, undefined, [], { history })?.point).toBe(middle)
    const evidence = [{ point: measured(middle, { outputBytes: 62, vmafP5: 94 }), probeMs: 1000 }]
    const bounds = [{ ...low, prefixOutputBytes: 180, plannedSampleDurationSeconds: 1 }]
    expect(solveOptimStreamProbe(domain, [point('a', 9)], [middle, low], evidence, 100,
      undefined, false, undefined, bounds, { history })).toBeUndefined()
    // A nominal oversize prediction alone may not end the ordinary search.
    const neighbor = point('a', 9)
    expect(solveOptimStreamProbe([...domain, neighbor], [neighbor], [middle, low], evidence, 100,
      undefined, false, undefined, bounds, { history, economics: { sourceDurationSeconds: 10 } })?.point).toEqual(neighbor)
  })

  it('learns from oversized prefixes without inventing quality or exact rate scores', () => {
    const good = point('a', 32), bad = point('a', 8), next = point('a', 9)
    const domain = [good, bad, next]
    const observations = [{ point: measured(good, { vmafP5: 94, outputBytes: 62 }), probeMs: 1000 }]
    const bounds = [{ ...bad, prefixOutputBytes: 150, plannedSampleDurationSeconds: 1 }]
    const baseline = solveOptimStreamProbe(domain, [next], [good, bad], observations, 100, undefined, false)!
    const corrected = solveOptimStreamProbe(domain, [next], [good, bad], observations, 100, undefined, false, undefined, bounds)!
    expect(corrected.prediction).toEqual(baseline.prediction)
    expect(corrected.gainPerSecond).toBeLessThan(baseline.gainPerSecond!)
    const inconclusive = [{ ...bad, prefixOutputBytes: 90, plannedSampleDurationSeconds: 1 }]
    expect(solveOptimStreamProbe(domain, [next], [good, bad], observations, 100, undefined, false, undefined, inconclusive)).toEqual(baseline)
  })

  it('reuses completed Cholesky rows while preserving cold-fit decisions and invalidating changed coordinates', () => {
    const a = point('a', 10), b = point('a', 20), c = point('a', 30), d = point('b', 40)
    const catalogue = [a, b, c, d]
    const cache = createOptimStreamPosteriorCache()
    const evidence = [
      { point: measured(a), probeMs: 1000 },
      { point: measured(b, { vmafP5: 95, outputBytes: 91 }), probeMs: 1500 },
    ]
    const run = (steps: ReturnType<typeof optimStreamObjectiveSteps>) => {
      let work = 0
      for (let step = steps.next(); ; step = steps.next()) {
        if (step.done) return { result: step.value, work }
        work++
      }
    }
    const evaluate = (domain: CandidateEncodingParameters[], rows: typeof evidence) => {
      const attempted = rows.map(row => row.point)
      const pending = domain.filter(p => !attempted.some(q => candidateEncodingKey(p) === candidateEncodingKey(q)))
      const warm = run(optimStreamObjectiveSteps(domain, pending, attempted, rows, 100, undefined, false, cache))
      const cold = run(optimStreamObjectiveSteps(domain, pending, attempted, rows, 100, undefined, false))
      expect(warm.result).toEqual(cold.result)
      expect(cache.full.size).toBe(rows.length)
      return cold.work - warm.work
    }
    expect(evaluate(catalogue, evidence.slice(0, 1))).toBe(0)
    expect(evaluate(catalogue, evidence)).toBe(1) // reuse the first complete row
    expect(evaluate(catalogue, evidence)).toBe(3) // reuse both complete rows
    expect(evaluate([...catalogue, point('b', 80)], evidence)).toBe(1) // invalidate the changed coordinate
    expect(evaluate(catalogue, [...evidence].reverse())).toBe(0) // invalidate reordered evidence

  })

  it('computes bounded quality improvement exactly for deterministic forecasts', () => {
    expect(boundedQualityImprovement(.9, .95, 0)).toBeCloseTo(.05)
    expect(boundedQualityImprovement(.9, 1.2, 0)).toBeCloseTo(.1)
    expect(boundedQualityImprovement(.9, .8, 0)).toBe(0)
  })
  it('computes the normal expected improvement truncated at the upper metric bound', () => {
    expect(boundedQualityImprovement(.9, .9, .1)).toBeCloseTo(.0315627, 6)
  })
  it('covers unmeasured NVIDIA lanes before economic refinement or stopping', async () => {
    const qsv = { ...point('slow', 20), encoder: 'qsv_h265', gpuId: 'intel', measuredBitDepth: 8 as const }
    const nv = { ...point('p5', 24), encoder: 'nvenc_av1', gpuId: 'nvidia', measuredBitDepth: 8 as const }
    const cpu = { ...point('6', 24), encoder: 'svt_av1', gpuId: undefined, measuredBitDepth: 8 as const }
    const domain = [qsv, { ...qsv, quality: 22 }, nv, cpu]
    const seen = [measured(qsv)]
    const onDecision = vi.fn()
    const result = await nextOptimStreamProbeAsync(undefined, domain, seen,
      new Set([candidateEncodingKey(qsv)]), { firstProbe: false, maximumOutputBytesPerSecond: 100,
        probeWallMs: new Map([[candidateEncodingKey(qsv), 1000]]),
        feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 1, bytesPerComputeSecond: 1000 } },
        onDecision })
    expect(result).toEqual(nv)
    expect(onDecision.mock.calls.at(-1)?.[0].economicStop).toBeUndefined()
    expect(onDecision.mock.calls.at(-1)?.[0].economicAssessment?.objectiveTiming?.freshPredictions).toBe(1)
  })

  it('seeds cold hardware at the same legal family midpoint as Lexico, not the weakest CQ endpoint', async () => {
    const base = { ...point('p5', 20), encoder: 'nvenc_av1', gpuId: 'nvidia' }
    const domain = [1, 20, 31, 45, 63].map(quality => ({ ...base, quality }))
    const decision = vi.fn()
    expect(await nextOptimStreamProbeAsync(undefined, domain, [], new Set(), {
      maximumOutputBytesPerSecond: 100, feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 100 } },
      onDecision: decision,
    })).toEqual(domain[2])
    expect(decision.mock.calls.at(-1)?.[0].economicStop).toBeUndefined()
  })

  it('defers unobserved interactions while keeping the complete economic forecast', async () => {
    const a = { ...point('p6', 20), encoder: 'nvenc_h265', gpuId: 'nvidia' }
    const b = { ...a, quality: 30 }, c = { ...a, quality: 22 }
    const single = { ...c, measuredEncoderControl: 'lookahead-off' as const }
    const other = { ...c, measuredEncoderControl: 'spatial-aq-on' as const }
    const joint = { ...c, measuredEncoderControl: 'lookahead-off+spatial-aq-on' as const }
    const catalogue = [a,b,c,single,other,joint]
    const run = async (rows: MeasuredCandidate[]) => {
      const onDecision = vi.fn(), onForecast = vi.fn()
      const chosen = await nextOptimStreamProbeAsync(undefined, catalogue, rows, new Set(rows.map(candidateEncodingKey)), {
        firstProbe: false, maximumOutputBytesPerSecond: 100,
        probeWallMs: new Map(rows.map(row => [candidateEncodingKey(row), 1000])),
        feasibilityPolicy: { history: [], onForecast, economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: 0 } },
        onDecision,
      })
      return { chosen, scope: onDecision.mock.calls.at(-1)?.[0].acquisitionScope, forecasts: onForecast.mock.calls.length }
    }
    const first = await run([measured(a)])
    expect(first.scope).toMatchObject({ stage: 'control-contrast', eligible: 2, pending: 5, retriedUnrestricted: false })
    expect([b,c]).toContainEqual(first.chosen)
    expect(first.forecasts).toBe(5)
    const contrast = await run([measured(a), measured(b, { outputBytes: 60, vmafP5: 88, vmafMean: 94 })])
    expect(contrast.scope).toMatchObject({ stage: 'control-contrast', eligible: 3, pending: 4, retriedUnrestricted: false })
    expect(contrast.chosen).not.toEqual(joint)
    expect(contrast.forecasts).toBe(4)
    const supported = await run([measured(a), measured(b), measured(single), measured(other)])
    expect(supported.scope).toMatchObject({ stage: 'unrestricted', eligible: 2, pending: 2 })
    expect(supported.forecasts).toBe(2)
  })

  it('continues hierarchical coverage when the first family has no eligible time allocation', async () => {
    const first = point('a', 20), second = point('b', 20)
    const onDecision = vi.fn()
    const result = await createOptimizationSolver('hierarchical-family').nextProbe(undefined, {
      catalogue: [first, second], measurements: [], attempted: new Set(), profile: 'balanced',
      probeOptions: { timeBudget: { remainingMs: 1000, candidateMs: row => row.preset === 'a' ? 0 : 1000 }, onDecision },
    })
    expect(result).toEqual(second)
    expect(onDecision).toHaveBeenCalledTimes(1)
    expect(onDecision).toHaveBeenLastCalledWith(expect.objectContaining({ point: second }))
  })
  it('continues constrained-Pareto search into non-frontier software families', async () => {
    const gpu = point('gpu', 20)
    const software = { ...point('software', 20), encoder: 'x265', gpuId: undefined }
    const onDecision = vi.fn()
    const solver = createOptimizationSolver('constrained-pareto')
    const context = { catalogue: [gpu, software], measurements: [measured(gpu)],
      attempted: new Set([candidateEncodingKey(gpu)]), profile: 'balanced' as const,
      maximumOutputBytesPerSecond: 100, probeOptions: { onDecision } }
    expect(await solver.nextProbe(undefined, context)).toEqual(software)
    expect(onDecision).toHaveBeenCalledTimes(1)
    const nextGpu = { ...gpu, quality: 21 }
    expect(await solver.nextProbe(undefined, { ...context, catalogue: [gpu, nextGpu, software],
      probeOptions: { timeBudget: { remainingMs: 1000, candidateMs: row => row.gpuId ? 0 : 1000 } },
    })).toEqual(software)
  })
  it('retains a higher-quality untimed incumbent instead of treating it as unobserved', () => {
    const a = point('p', 20), b = point('p', 21), best = point('p', 22)
    const result = solveOptimStreamProbe([a, b, best], [b], [a, best], [
      { point: measured(a), probeMs: 1000 },
      { point: measured(best, { vmafP5: 100, vmafMean: 100 }) },
    ], 100)
    expect(result?.point).toBe(b)
    expect(result?.gainPerSecond).toBe(0)
  })
  it('uses a common structural score in the proposal model without changing raw scores', () => {
    const a = point('p', 20), b = point('p', 21)
    const raw = measured(a)
    const result = solveOptimStreamProbe([a,b], [b], [a], [{ point: raw, rankingP5: 98, probeMs: 1000 }], 100)
    expect(result?.prediction).toMatchObject({ p5: 98, qualityBasis: 'symmetric-filtered' })
    expect(raw.vmafP5).toBe(90)
    const oversized = point('other', 20)
    const withOversized = solveOptimStreamProbe([a, b, oversized], [b], [a, oversized], [
      { point: raw, rankingP5: 98, probeMs: 1000 },
      { point: measured(oversized, { outputBytes: 200, vmafP5: 80 }), probeMs: 1000 },
    ], 100)
    expect(withOversized?.prediction).toMatchObject({ p5: 98, qualityBasis: 'symmetric-filtered' })
  })
  it('exposes uncalibrated forecasts and distinguishes unseen category combinations', () => {
    const trained = point('known', 20), same = point('known', 21), unseen = point('unseen', 21)
    const catalogue = [trained, same, unseen]
    const estimate = (candidate: CandidateEncodingParameters) =>
      solveOptimStreamProbe(catalogue, [candidate], [trained], [{ point: measured(trained), probeMs: 1000 }], 100)?.prediction
    expect(estimate(same)).toMatchObject({ p5: 90, outputBytesPerSecond: 80, support: 'observed-categories', calibration: 'unvalidated' })
    expect(estimate(unseen)).toMatchObject({ support: 'unobserved-categories', calibration: 'unvalidated' })
    expect(estimate(unseen)?.probeWallMs).toBeGreaterThan(0)
    expect(solveOptimStreamProbe(catalogue, [unseen], [], [], 100)?.prediction).toBeUndefined()
  })
  it('passes the source size ceiling to the live adaptive solver instead of using coverage-only proposals', async () => {
    const trained = point('known', 20), next = point('known', 21)
    const key = candidateEncodingKey(trained)
    const onDecision = vi.fn()
    expect(await createOptimizationSolver('current-adaptive').nextProbe(undefined, {
      catalogue: [trained, next], measurements: [measured(trained)],
      attempted: new Set([key]), profile: 'balanced', maximumOutputBytesPerSecond: 100,
      probeOptions: { firstProbe: false, probeWallMs: new Map([[key, 1000]]), onDecision },
    })).toEqual(next)
    expect(onDecision).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'objective-improvement',
      prediction: expect.objectContaining({ outputBytesPerSecond: 80, calibration: 'unvalidated' }),
    }))
  })
  it('explores an unresolved dimension without a preset-specific rule when no timings exist', () => {
    const a = point('a', 20), b = point('b', 20), close = point('a', 21)
    expect(solveOptimStreamProbe([a, b, close], [a, b, close], [], [])?.point).toBe(a)
    expect(solveOptimStreamProbe([a, b, close], [b, close], [a], [])?.point).toBe(b)
  })

  it('starts with verified hardware when available, but allows software after the first probe', () => {
    const a = { ...point('first', 20), gpuId: undefined }, b = point('second', 20)
    expect(solveOptimStreamProbe([a, b], [a, b], [], [], 100)?.point).toBe(b)
    expect(solveOptimStreamProbe([a, b], [a], [b], [], 100)?.point).toBe(a)
    expect(solveOptimStreamProbe([a], [a], [], [], 100)?.point).toBe(a)
  })

  it('changes the next proposal when observed probe costs reverse', () => {
    const a = point('one', 20), b = point('two', 20)
    const nextA = point('one', 21), nextB = point('two', 21)
    const all = [a, b, nextA, nextB, point('one', 0), point('two', 50)]
    const next = (aMs: number, bMs: number) => solveOptimStreamProbe(all, [nextB, nextA], [a, b], [
      { point: measured(a), probeMs: aMs }, { point: measured(b), probeMs: bMs },
    ], 100)
    expect(next(1000, 10000)?.point).toBe(nextA)
    expect(next(10000, 1000)?.point).toBe(nextB)
    expect(next(1000, 10000)?.gainPerSecond).toBeGreaterThan(0)
  })

  it('prefers feasible quality improvement to an oversized high-scoring neighbor', () => {
    const a = point('within budget', 20), b = point('over budget', 20)
    const nextA = point('within budget', 20.5), nextB = point('over budget', 20.5)
    const all = [a, b, nextA, nextB, point('within budget', 0), point('over budget', 50)]
    const result = solveOptimStreamProbe(all, [nextB, nextA], [a, b], [
      { point: measured(a, { outputBytes: 75, vmafP5: 90 }), probeMs: 1000 },
      { point: measured(b, { outputBytes: 150, vmafP5: 99 }), probeMs: 1000 },
    ], 100)
    expect(result?.point).toBe(nextA)
  })

  it('seeks better quality instead of extra savings far below the feasible incumbent', () => {
    const small = { ...point('small', 20), encoder: 'small' }
    const sharp = { ...point('sharp', 20), encoder: 'sharp' }
    const nextSmall = { ...small, quality: 20.5 }
    const nextSharp = { ...sharp, quality: 20.5 }
    const all = [small, sharp, nextSmall, nextSharp, { ...small, quality: 51 }, { ...sharp, quality: 51 }]
    const result = solveOptimStreamProbe(all, [nextSmall, nextSharp], [small, sharp], [
      { point: measured(small, { outputBytes: 10, vmafP5: 87 }), probeMs: 1000 },
      { point: measured(sharp, { outputBytes: 93, vmafP5: 96 }), probeMs: 1500 },
    ], 100)
    expect(result?.point).toBe(nextSharp)
  })

  it('does not remove an unmeasured setting even when its neighbor exceeded the cap', () => {
    const a = point('single', 20), b = point('single', 21)
    expect(solveOptimStreamProbe([a, b], [b], [a], [
      { point: measured(a, { outputBytes: 500 }), probeMs: 1000 },
    ], 100)?.point).toBe(b)
  })
})


describe('objective-driven probe deadlines', () => {
  it('does not propose a probe after the wall clock is exhausted', () => {
    const a = point('p', 20)
    expect(solveOptimStreamProbe([a], [a], [], [], 100, { remainingMs: 0 })).toBeUndefined()
  })

  it('skips a near-certain late probe without calling it low quality or excluding a longer run', () => {
    const a = point('p', 20)
    const neighbor = point('p', 20.00001)
    const catalogue = [a, neighbor, point('p', 50)]
    const observations = [{ point: measured(a, { vmafP5: 97 }), probeMs: 10_000 }]
    expect(solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, { remainingMs: 1000 })).toBeUndefined()
    const pick = solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, { remainingMs: 20_000 })
    expect(pick?.point).toBe(neighbor)
    expect(pick?.expectedProbeMs).toBeCloseTo(10_000, -1)
    expect(pick?.completionProbability).toBeGreaterThan(0.99)
  })

  it('does not rule out an unseen encoder based on one slow observation elsewhere', () => {
    const a = point('p', 20)
    const other = { ...a, encoder: 'different-encoder' }
    const measuredRows = [{ point: measured(a), probeMs: 10_000 }]
    const selected = solveOptimStreamProbe([a, other], [other], [a], measuredRows, 100, { remainingMs: 1000 })
    expect(selected?.point).toBe(other)
    expect(selected?.completionProbability).toBeGreaterThan(0)
  })

  it('screens live predicted non-fitting probes before ranking without pruning the economic forecast', async () => {
    const a = point('p', 20), near = point('p', 20.00001), far = point('p', 50)
    const observed = measured(a, { outputBytes: 50, vmafP5: 95 })
    const evidence = [{ point: observed, probeMs: 10_000 }]
    const forecasts = vi.fn(), blocked = vi.fn()
    const context = { history: [], onForecast: forecasts,
      economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: .01 } }
    const budget = { remainingMs: 1_000, enforceDispatchFit: true, onPredictedNoFit: blocked }
    expect(solveOptimStreamProbe([a,near,far], [near], [a], evidence, 100, budget, false, undefined, [], context)).toBeUndefined()
    expect(blocked).toHaveBeenCalledOnce()
    expect(forecasts).toHaveBeenCalledTimes(2)
    expect(solveOptimStreamProbe([a,near,far], [near], [a], evidence, 100,
      { ...budget, remainingMs: 60_000 }, false, undefined, [], context)?.point).toEqual(near)
    const decision = vi.fn()
    expect(await nextOptimStreamProbeAsync(undefined, [a,near,far], [observed], new Set([candidateEncodingKey(a)]), {
      firstProbe: false, maximumOutputBytesPerSecond: 100, probeWallMs: new Map([[candidateEncodingKey(a), 10_000]]),
      candidateKeys: new Set([candidateEncodingKey(near)]), feasibilityPolicy: context, timeBudget: budget, onDecision: decision,
    })).toBeUndefined()
    expect(decision.mock.calls.at(-1)?.[0]).toMatchObject({ reason: 'objective-no-time-fit', selectionTiming: { predictedNoFit: 1 } })
  })

  it('discounts a timeout only within the relevant encoder branch and budget', () => {
    const a = point('p', 20), expensive = point('p', 21)
    const other = { ...expensive, encoder: 'different-encoder' }
    const origin = point('p', 50)
    const all = [a, expensive, other, origin]
    const censor = [{ point: a, waitedMs: 8000 }]
    expect(solveOptimStreamProbe(all, [expensive, other], [a], [], 100, { remainingMs: 4000, censored: censor })?.point).toBe(other)
    expect(solveOptimStreamProbe(all, [expensive], [a], [], 100, { remainingMs: 10_000, censored: censor })?.point).toBe(expensive)
  })

  it('uses the per-candidate allocation rather than the full remaining search time', () => {
    const a = point('p', 20), neighbor = point('p', 20.00001)
    const catalogue = [a, neighbor, point('p', 50)]
    const observations = [{ point: measured(a), probeMs: 10_000 }]
    expect(solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, {
      remainingMs: 20_000, candidateMs: () => 5000,
    })).toBeUndefined()
  })
  it('yields a warm search to cancellation instead of choosing a stale probe', async () => {
    const catalogue = Array.from({ length: 80_000 }, (_, quality) => ({ encoder: 'nvenc_h265', gpuId: 'gpu-0', preset: 'p7', quality }))
    const measured = catalogue.slice(0, 40).map(point => ({ ...point, outputBytes: 200, sampledDurationSeconds: 3,
      encodingDurationMs: 1, vmafMean: 94, vmafP5: 90, cambiMean: 0, incompleteMeasurement: false, playbackBlockers: [] }))
    const measuredKeys = measured.map(candidateEncodingKey)
    const attempted = new Set(measuredKeys)
    const controller = new AbortController()
    const pending = nextOptimStreamProbeAsync(controller.signal, catalogue, measured, attempted, {
      maximumOutputBytesPerSecond: 100,
      probeWallMs: new Map(measuredKeys.map(key => [key, 50])),
    })
    const firstTurn = setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 0)
    try { await expect(pending).rejects.toMatchObject({ name: 'AbortError' }) }
    finally { clearTimeout(firstTurn) }
  })

  it('does not extrapolate implausibly fast costs from closely spaced conflicting timings', () => {
    const make = (quality: number) => ({ encoder: 'nvenc_h265', preset: 'p7', quality })
    const [a, b, candidate] = [10, 10.01, 12].map(make)
    const measured = [a, b].map((point, i) => ({ point: { ...point, outputBytes: 200, sampledDurationSeconds: 3,
      encodingDurationMs: 400, vmafMean: 94, vmafP5: 90, cambiMean: 0 }, probeMs: i ? 5000 : 500 }))
    const result = solveOptimStreamProbe([a, b, candidate, make(30)], [candidate], [a, b], measured, 100, { remainingMs: 60_000 })
    expect(result?.expectedProbeMs).toBeGreaterThanOrEqual(500)
  })

  it('tries the best eligible cross-source setting first without counting it as evidence', async () => {
    const software = { encoder: 'x265', preset: 'slow', quality: 22 }
    const cold = { encoder: 'nvenc_av1', gpuId: 'gpu-0', preset: 'p7', quality: 22 }
    const warm = { ...cold, quality: 32 }
    const catalogue = [cold, software, warm]
    const warmStarts = [software, warm].map(point => ({ candidateKey: candidateEncodingKey(point), probeWallMs: 40 }))
    const onDecision = vi.fn()
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [], new Set(), { warmStarts, onDecision })).toEqual(warm)
    expect(onDecision).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'objective-warm-start', observations: 0 }))
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [], new Set([candidateEncodingKey(warm)]),
      { warmStarts, firstProbe: true })).toEqual(cold)
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [measured(software)], new Set([candidateEncodingKey(software)]),
      { warmStarts, firstProbe: true, onDecision })).toEqual(warm)
    expect(onDecision).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'objective-warm-start', observations: 1 }))
    await nextOptimStreamProbeAsync(undefined, catalogue, [measured(cold)], new Set([candidateEncodingKey(cold)]),
      { warmStarts, firstProbe: true, onDecision })
    expect(onDecision).not.toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'objective-warm-start' }))
  })

  it('uses a legal warm setting before cold multi-device coverage, whose default is the family midpoint', async () => {
    const nvenc = { encoder: 'nvenc_h265', gpuId: 'gpu-0', preset: 'p5', quality: 10 }
    const qsv = { encoder: 'qsv_h265', gpuId: 'gpu-1', preset: 'medium', quality: 6 }
    const middle = { ...nvenc, quality: 22 }
    const warm = { ...qsv, quality: 24 }
    const catalogue = [nvenc, middle, { ...nvenc, quality: 35 }, qsv, warm, { ...qsv, quality: 35 }]
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [], new Set())).toEqual(middle)
    const warmStarts = [{ candidateKey: candidateEncodingKey(warm), probeWallMs: 20 }]
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [], new Set(), { warmStarts })).toEqual(warm)
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [], new Set([candidateEncodingKey(warm)]), { warmStarts })).toEqual(middle)
  })

  it('starts live probes on GPU even when cached software evidence warms the model', async () => {
    const cached = { encoder: 'x265', preset: 'slow', quality: 18, outputBytes: 80, sampledDurationSeconds: 1,
      encodingDurationMs: 200, vmafMean: 98, vmafP5: 96, cambiMean: 0 }
    const software = { encoder: cached.encoder, preset: cached.preset, quality: 19 }
    const gpu = { encoder: 'nvenc_av1', gpuId: 'gpu-0', preset: 'p7', quality: 22 }
    const catalogue = [cached, software, gpu]
    const cachedKey = candidateEncodingKey(cached)
    const options = { firstProbe: true, maximumOutputBytesPerSecond: 100, probeWallMs: new Map([[cachedKey, 250]]),
      timeBudget: { remainingMs: 10_000 } }
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [cached], new Set([cachedKey]), options)).toEqual(gpu)
    expect(await nextOptimStreamProbeAsync(undefined, [cached, software], [cached], new Set([cachedKey]), options)).toEqual(software)
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, [cached], new Set([cachedKey]), {
      ...options, timeBudget: { ...options.timeBudget, candidateMs: point => point.gpuId === undefined ? 5_000 : 0 },
    })).toBeUndefined()
  })

})

it('counts only unique resolved coordinates within the active catalogue', () => {
  const catalogue = [20, 21, 22, 23, 24, 25].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
  const complete = { ...catalogue[0], incompleteMeasurement: false, playbackBlockers: [],
    outputBytes: 50, sampledDurationSeconds: 1, encodingDurationMs: 10, vmafMean: 96, vmafP5: 95, cambiMean: 0 }
  const incomplete = { ...complete, ...catalogue[1], incompleteMeasurement: true }
  const playbackRejected = { ...incomplete, ...catalogue[2], playbackBlockers: ['decode failed'] }
  const stale = { ...complete, quality: 99 }
  expect(countResolvedOptimizationCoordinates(catalogue, [complete, complete, incomplete, playbackRejected, stale], [catalogue[3], catalogue[3], stale])).toBe(3)
  expect(countResolvedOptimizationCoordinates(catalogue, [])).toBe(0)
})

it('allows distinct physical GPU lanes to overlap, serializes equal ids and runs software exclusively', async () => {
  const { createOptimizationDeviceScheduler } = await import('@main/services/OptimizationEngine')
  const scheduler = createOptimizationDeviceScheduler()
  const active = new Set<string>()
  const events: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const run = (name: string, gpuId?: string) => scheduler.run(gpuId, undefined, async () => {
    expect(active.has(gpuId ?? 'cpu')).toBe(false)
    if (gpuId === undefined) expect(active.size).toBe(0)
    active.add(gpuId ?? 'cpu')
    events.push(name)
    if (name === 'nvenc-1' || name === 'qsv') await gate
    active.delete(gpuId ?? 'cpu')
  })
  const tasks = [run('nvenc-1', 'nvidia'), run('nvenc-2', 'nvidia'), run('qsv', 'intel'), run('cpu')]
  await Promise.resolve()
  expect(events).toEqual(['nvenc-1', 'qsv'])
  release()
  await Promise.all(tasks)
  expect(events).toEqual(['nvenc-1', 'qsv', 'nvenc-2', 'cpu'])
})

it('cancels queued device work without losing the device lane', async () => {
  const { createOptimizationDeviceScheduler } = await import('@main/services/OptimizationEngine')
  const scheduler = createOptimizationDeviceScheduler()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const first = scheduler.run('gpu', undefined, () => gate)
  const controller = new AbortController()
  const work = vi.fn(async () => 1)
  const waiting = scheduler.run('gpu', controller.signal, work)
  controller.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  expect(work).not.toHaveBeenCalled()
  release()
  await first
  await expect(scheduler.run('gpu', undefined, work)).resolves.toBe(1)
})
