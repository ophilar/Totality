import { binaryDecisionEntropy, gaussianNoveltyUpper, type GaussianInterval } from '@fluxcommon/optimization'
import type { CandidateEncodingParameters, MeasuredCandidate } from './MeasuredOptimizationPolicy'
import { candidateEncodingKey } from './transcoding/OptimStreamSourceIdentity.mjs'

export function solveOptimStreamProbe(...args: Parameters<typeof optimStreamObjectiveSteps>) {
  const steps = optimStreamObjectiveSteps(...args)
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value
}

type Coordinate = { point: CandidateEncodingParameters; numeric: number; categorical: readonly unknown[]; controls: ReadonlySet<string> }
type Observation = { point: MeasuredCandidate; probeMs?: number; rankingP5?: number }
export type OptimStreamSizeLowerBound = CandidateEncodingParameters & {
  prefixOutputBytes: number
  plannedSampleDurationSeconds: number
}
/** Historical evidence influences proposals only, never the incumbent. */
export type OptimStreamTransferObservation = {
  point: CandidateEncodingParameters
  sourceSha256: string
  rateRatio: number
  sourceRateRatio: number
  censored?: true
  p5?: number
  mean?: number
  cambi?: number
  probeSecondsPerSampleSecond?: number
}
export type OptimStreamAdaptiveForecast = {
  point: CandidateEncodingParameters
  logRateLower: number
  logRateUpper: number
  qualityUpper: number
}
export type OptimStreamAdaptiveCalibration = { residual: number; toleranceParetoPercent: number }
export type OptimStreamForecastResiduals = { logRate: number; p5: number; mean: number; logCambi: number }
export type OptimStreamEconomicSearch = {
  sourceDurationSeconds: number
  /** Explicit valuation overrides measured opportunity cost. */
  bytesPerComputeSecond?: number
  /** Empirical, prequential forecast errors learned during this ordinary run. */
  observedResiduals?: OptimStreamForecastResiduals
  observedForecasts?: number
}
export type OptimStreamEconomicAssessment = {
  status: 'insufficient-evidence' | 'unknown-valuation' | 'quality-improvement-possible' |
    'unknown-probe-cost' | 'benefit-exceeds-cost' | 'economical-to-stop' | 'no-forecastable-coordinate' |
    'incomplete-evidence'
  bytesPerComputeSecond?: number
  valuationBasis?: 'configured' | 'observed-opportunity-cost'
  observedForecasts?: number
  observedResiduals?: OptimStreamForecastResiduals
  optimisticAdditionalBytes?: number
  minimumEstimatedProbeCostBytes?: number
  maximumQualityUpper?: number
  qualityBlockingCount?: number
  maximumQualityCoordinate?: CandidateEncodingParameters
  maximumQualityForecast?: { nominalUpper: number; mean?: number; sd?: number; residual: number }
  qualityBlockingCoordinate?: CandidateEncodingParameters
  qualityBlockingBounds?: { p5: number; mean: number; cambi: number }
}
export type OptimStreamEconomicStop = { optimisticAdditionalBytes: number; minimumEstimatedProbeCostBytes: number }

export type OptimStreamFeasibilityPolicy = {
  history: readonly OptimStreamTransferObservation[]
  unsupportedKeys?: ReadonlySet<string>
  /** The caller must validate the independent-title receipt against the full
   * catalogue, fixed training history and exact measurement contract. */
  calibration?: OptimStreamAdaptiveCalibration
  onForecast?: (forecast: OptimStreamAdaptiveForecast) => void
  onConvergenceBound?: (gapPercent: number) => void
  economics?: OptimStreamEconomicSearch
  onEconomicStop?: (estimate: OptimStreamEconomicStop) => void
  onEconomicAssessment?: (assessment: OptimStreamEconomicAssessment) => void
}

export type OptimStreamProbePrediction = {
  p5: number
  qualityBasis?: 'symmetric-filtered' | 'primary-reference'
  outputBytesPerSecond: number
  probeWallMs: number
  support: 'observed-categories' | 'unobserved-categories'
  calibration: 'unvalidated'
  sizeFeasibility?: number
  sizeUpperBytesPerSecond?: number
  sizeLowerBytesPerSecond?: number
  qualityUpper?: number
  meanUpper?: number
  cambiLower?: number
  selectionMode?: 'conservative' | 'feasibility-discovery'
}
type CensoredProbe = { point: CandidateEncodingParameters; waitedMs: number }
export type OptimStreamTimeBudget = {
  remainingMs: number
  candidateMs?: (point: CandidateEncodingParameters) => number
  censored?: readonly CensoredProbe[]
}

function squaredDistance(a: Coordinate, b: Coordinate): number {
  let changedControls = 0
  for (const control of a.controls) if (!b.controls.has(control)) changedControls++
  for (const control of b.controls) if (!a.controls.has(control)) changedControls++
  return (a.numeric - b.numeric) ** 2 + changedControls +
    a.categorical.reduce<number>((total, x, i) => total + Number(x !== b.categorical[i]), 0)
}

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i], 0)
}

type PosteriorFactor = { coordinates: Coordinate[]; lower: number[][] }

export function createOptimStreamPosteriorCache() {
  return {
    full: { coordinates: [], lower: [] } as PosteriorFactor,
    quality: { coordinates: [], lower: [] } as PosteriorFactor,
    transferKernels: new Map<string, { shared: number; bandwidth: number }>(),
    hierarchical: new Map<string, { signature: string; predictions: Map<string, HierarchicalChannels> }>(),
  }
}

export type OptimStreamPosteriorCache = ReturnType<typeof createOptimStreamPosteriorCache>

/** Estimate a shared compression-axis mean slope from within-family contrasts.
 * The one-sided ridge prior shrinks contrary slopes, but leaves their sign
 * learnable. Cross-preset/device/control differences are not slope evidence.
 */
export function softCompressionSlope(
  rows: readonly { family: string; compression: number; value: number }[],
  direction: -1 | 1,
): number {
  const groups = new Map<string, { count: number; x: number; y: number; xx: number; xy: number }>()
  for (const { family, compression: x, value: y } of rows) {
    const group = groups.get(family) ?? { count: 0, x: 0, y: 0, xx: 0, xy: 0 }
    group.count++; group.x += x; group.y += y; group.xx += x * x; group.xy += x * y
    groups.set(family, group)
  }
  let xx = 0, xy = 0
  for (const group of groups.values()) {
    xx += group.xx - group.x ** 2 / group.count
    xy += group.xy - group.x * group.y / group.count
  }
  if (xx <= Number.EPSILON) return 0
  // Minimize within-family squared error plus (wrong-direction slope)_+².
  // Normalize the axis first, so this unit ridge has a consistent meaning.
  return xy / (xx + (direction * xy < 0 ? 1 : 0))
}

function* fitPosterior(x: Coordinate[], observations: number[][], logProbeSeconds: number[], factor: PosteriorFactor) {
  // The kernel depends only on coordinates. Reuse the unchanged prefix of
  // its Cholesky factor; changed normalization or reordered evidence invalidates
  // the affected suffix. A single appended observation costs O(n²), not O(n³).
  const kernel = (a: Coordinate, b: Coordinate) => Math.exp(-squaredDistance(a, b) / 2)
  let prefix = 0
  while (prefix < x.length && prefix < factor.coordinates.length &&
    squaredDistance(x[prefix], factor.coordinates[prefix]) === 0) prefix++
  factor.coordinates.length = prefix
  const l = factor.lower
  l.length = prefix
  for (let i = prefix; i < x.length; i++) {
    const row: number[] = []
    for (let j = 0; j <= i; j++) {
      let v = kernel(x[i], x[j])
      for (let k = 0; k < j; k++) v -= row[k] * (i === j ? row[k] : l[j][k])
      row[j] = i === j ? Math.sqrt(v + 1e-6) : v / l[j][j]
      yield
    }
    // Only complete rows enter the cache, including after cancellation.
    l.push(row)
    factor.coordinates.push(x[i])
  }
  function whiten(y: number[]): number[] {
    const w: number[] = []
    for (let i = 0; i < y.length; i++) {
      let v = y[i]
      for (let j = 0; j < i; j++) v -= l[i][j] * w[j]
      w.push(v / l[i][i])
    }
    return w
  }
  const channels = observations.map(values => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    const sd = Math.sqrt(values.reduce((v, y) => v + (y - mean) ** 2, 0) / Math.max(1, values.length - 1))
    return { mean, scale: sd || 1 / Math.sqrt(12), white: whiten(values.map(y => y - mean)) }
  })
  const logMean = logProbeSeconds.reduce((a, b) => a + b, 0) / logProbeSeconds.length
  const logScale = Math.sqrt(logProbeSeconds.reduce((sum, value) => sum + (value - logMean) ** 2, 0) /
    Math.max(1, logProbeSeconds.length - 1)) || 1
  return (point: Coordinate) => {
    const similarities = x.map(row => kernel(point, row))
    const w = whiten(similarities)
    const latentSd = Math.sqrt(Math.max(0, 1 - dot(w, w)))
    const normalization = similarities.reduce((sum, weight) => sum + weight, 0)
    const weights = similarities.map(weight => weight / normalization)
    // Estimate a local log-duration distribution from measured times. GP extrapolation
    // can otherwise predict sub-millisecond encodes from several one-second probes.
    const mean = dot(weights, logProbeSeconds)
    // Unseen coordinates retain posterior uncertainty even when the only
    // recorded timings are equal. One slow probe cannot rule out other encoders.
    const sd = Math.sqrt(dot(weights, logProbeSeconds.map(value => (value - mean) ** 2)) +
      (latentSd * logScale) ** 2)
    return [...channels.map(channel => ({ mean: channel.mean + dot(w, channel.white), sd: latentSd * channel.scale })), { mean, sd }]
  }
}

function normalCdf(x: number): number {
  // A&S 26.2.17; error below 7.5e-8.
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const tail = normalPdf(x) * t * (0.319381530 + t * (-0.356563782 +
    t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return x < 0 ? tail : 1 - tail
}

function normalPdf(x: number): number {
  return Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI)
}

function improvementAt(threshold: number, mean: number, sd: number): number {
  if (sd < Number.EPSILON) return Math.max(0, mean - threshold)
  const z = (mean - threshold) / sd
  return Math.max(0, sd * normalPdf(z) + (mean - threshold) * normalCdf(z))
}

// Exact expected improvement in quality, clipped at the metric maximum.
export function boundedQualityImprovement(incumbent: number, mean: number, sd: number): number {
  return Math.max(0, improvementAt(incumbent, mean, sd) - improvementAt(1, mean, sd))
}

/** Log-normal CDF, including the far tail where ordinary CDF underflows. */
export function logNormalCdf(z: number): number {
  if (z === Infinity) return 0
  if (z === -Infinity) return -Infinity
  if (z > 0) return Math.log1p(-Math.exp(logNormalCdf(-z)))
  if (z >= -4) return Math.log(normalCdf(z))
  // Laplace continued fraction for the Gaussian Mills ratio.
  const a = -z
  let tail = 0
  for (let i = 64; i >= 1; i--) tail = i / (a + tail)
  return -z * z / 2 - Math.log(2 * Math.PI) / 2 - Math.log(a + tail)
}

function logDifference(a: number, b: number): number {
  return a > b ? a + Math.log(-Math.expm1(b - a)) : -Infinity
}

function logImprovementAt(threshold: number, mean: number, sd: number): number {
  if (sd < Number.EPSILON) return Math.log(Math.max(0, mean - threshold))
  const z = (mean - threshold) / sd
  const logDensity = -z * z / 2 - Math.log(2 * Math.PI) / 2
  if (z >= 0) return Math.log(sd) + Math.log(normalPdf(z) + z * normalCdf(z))
  if (z < -1e4) return Math.log(sd) + logDensity - 2 * Math.log(-z)
  return Math.log(sd) + logDifference(logDensity, Math.log(-z) + logNormalCdf(z))
}

export function logBoundedQualityImprovement(incumbent: number, mean: number, sd: number): number {
  if (incumbent >= 1) return -Infinity
  if (sd < Number.EPSILON) return Math.log(Math.max(0, Math.min(1, mean) - incumbent))
  const a = logImprovementAt(incumbent, mean, sd), b = logImprovementAt(1, mean, sd)
  const difference = logDifference(a, b)
  // When the two integrals are indistinguishable to floating point, the
  // integral over their vanishing interval is width times survival.
  return Number.isFinite(difference) ? difference :
    Math.log(1 - incumbent) + logNormalCdf((mean - (incumbent + 1) / 2) / sd)
}

/** Moments of a Gaussian conditioned on an actual lower-bound event.
 * The receipt is a likelihood P(Y >= bound), never an exact target. */
export function lowerBoundGaussianUpdate(mean: number, variance: number, bound: number) {
  const sd = Math.sqrt(variance)
  const a = (bound - mean) / sd
  const logLikelihood = logNormalCdf(-a)
  // Asymptotic Mills ratio avoids catastrophic subtraction in the far tail.
  const inverseMills = a > 12 ? a + 1 / a - 2 / a ** 3 + 10 / a ** 5 :
    Math.exp(-a * a / 2 - Math.log(2 * Math.PI) / 2 - logLikelihood)
  const reduction = a > 12 ? 1 - 1 / a ** 2 + 6 / a ** 4 :
    Math.max(0, Math.min(1, inverseMills * (inverseMills - a)))
  return { logLikelihood, inverseMills, reduction,
    mean: mean + sd * inverseMills, variance: variance * (1 - reduction) }
}

type SourceCoordinate = { coordinate: Coordinate; source: string; logCapRatio: number }
type HierarchicalRow = SourceCoordinate & { value: number; censored?: true }
type Gaussian = { mean: number; sd: number }
type HierarchicalChannels = { rate: Gaussian; q?: Gaussian; cost?: Gaussian; mean?: Gaussian; banding?: Gaussian }
type TransferKernel = { shared: number; bandwidth: number }

function hierarchicalCovariance(a: SourceCoordinate, b: SourceCoordinate, p: TransferKernel): number {
  const shared = p.shared * Math.exp(-0.5 * ((a.logCapRatio - b.logCapRatio) / p.bandwidth) ** 2)
  return Math.exp(-squaredDistance(a.coordinate, b.coordinate) / 2) *
    (shared + (a.source === b.source ? 1 - p.shared : 0))
}

/** Shared title GP plus independent title residual. Exact and censored sites
 * use one conditional factor; censoring uses sequential assumed-density
 * filtering (Gaussian moment projection), not fabricated measurements. */
function* fitHierarchicalChannel(rows: HierarchicalRow[], channel: 'rate' | 'quality' | 'mean' | 'banding' | 'time',
  parameters: TransferKernel) {
  const exact = rows.filter(row => !row.censored)
  const center = exact.length ? exact.reduce((sum, row) => sum + row.coordinate.numeric, 0) / exact.length : 0.5
  const intercept = exact.length ? exact.reduce((sum, row) => sum + row.value, 0) / exact.length :
    channel === 'quality' || channel === 'mean' ? 0.5 : 0
  const slopeRows = exact.map(row => ({ family: JSON.stringify([row.source, ...row.coordinate.categorical,
    [...row.coordinate.controls].sort()]), compression: row.coordinate.numeric, value: row.value }))
  const fitted = channel === 'time' || channel === 'banding' ? 0 : softCompressionSlope(slopeRows, -1)
  // With no within-family contrast, log-rate has a weak negative
  // half-normal mean-slope prior (one log-rate unit on the normalized axis).
  const hasContrast = slopeRows.some((row, i) => slopeRows.slice(0, i)
    .some(other => other.family === row.family && other.compression !== row.compression))
  const slope = channel === 'rate' && !hasContrast ? -Math.sqrt(2 / Math.PI) : fitted
  const meanAt = (point: SourceCoordinate) => intercept + slope * (point.coordinate.numeric - center)
  const variance = exact.reduce((sum, row) => sum + (row.value - meanAt(row)) ** 2, 0) / Math.max(1, exact.length - 1)
  const scale = variance > Number.EPSILON ? Math.sqrt(variance) : channel === 'quality' || channel === 'mean' ? 1 / Math.sqrt(12) : 1
  const covariance = (a: SourceCoordinate, b: SourceCoordinate) => scale ** 2 * hierarchicalCovariance(a, b, parameters)
  const accepted: HierarchicalRow[] = [], factor: number[][] = [], innovations: number[] = []
  const whiten = (point: SourceCoordinate) => {
    const result: number[] = []
    for (let i = 0; i < accepted.length; i++) {
      let value = covariance(point, accepted[i])
      for (let j = 0; j < i; j++) value -= factor[i][j] * result[j]
      result.push(value / factor[i][i])
    }
    return result
  }
  let logLikelihood = 0
  for (const row of rows) {
    yield
    const w = whiten(row)
    const mu = meanAt(row) + dot(w, innovations)
    const v = Math.max(scale ** 2 * 1e-6, covariance(row, row) - dot(w, w) + scale ** 2 * 1e-6)
    let diagonal = Math.sqrt(v), innovation: number
    if (row.censored) {
      const event = lowerBoundGaussianUpdate(mu, v, row.value)
      logLikelihood += event.logLikelihood
      if (!(event.reduction > Number.EPSILON)) continue
      diagonal /= Math.sqrt(event.reduction)
      innovation = event.inverseMills / Math.sqrt(event.reduction)
    } else {
      innovation = (row.value - mu) / diagonal
      logLikelihood += -0.5 * (Math.log(2 * Math.PI * v) + innovation ** 2)
    }
    factor.push([...w, diagonal]); innovations.push(innovation); accepted.push(row)
  }
  return { logLikelihood, predict(point: SourceCoordinate): Gaussian {
    const w = whiten(point)
    return { mean: meanAt(point) + dot(w, innovations),
      sd: Math.sqrt(Math.max(0, covariance(point, point) - dot(w, w))) }
  } }
}

function* learnedHierarchicalChannel(rows: HierarchicalRow[], channel: 'rate' | 'quality' | 'mean' | 'banding' | 'time',
  cache: OptimStreamPosteriorCache) {
  const history = rows.filter(row => row.source !== '' && !row.censored)
  const key = JSON.stringify([channel, history.map(row => [row.source, row.logCapRatio, row.coordinate.numeric,
    row.coordinate.categorical, [...row.coordinate.controls].sort(), row.value])])
  let parameters = cache.transferKernels.get(key)
  if (!parameters) {
    // Learn the shared variance fraction and source-rate length scale by
    // historical marginal likelihood. Until two titles exist, retain the
    // symmetric variance split and unit log-rate bandwidth as explicit priors.
    parameters = { shared: 0.5, bandwidth: 1 }
    if (new Set(history.map(row => row.source)).size >= 2) {
      let best = -Infinity
      for (const shared of [0, 0.5, 0.9, 1]) for (const bandwidth of [0.25, 1, 4]) {
        const trial = { shared, bandwidth }
        const fit = yield* fitHierarchicalChannel(history, channel, trial)
        if (fit.logLikelihood > best) { best = fit.logLikelihood; parameters = trial }
      }
    }
    cache.transferKernels.set(key, parameters)
  }
  return yield* fitHierarchicalChannel(rows, channel, parameters)
}

type HierarchicalPrediction = { point: CandidateEncodingParameters; gainPerSecond?: number;
  completionProbability?: number; expectedProbeMs?: number; prediction?: OptimStreamProbePrediction }

function* hierarchicalObjectiveSteps(candidates: readonly CandidateEncodingParameters[],
  measured: readonly Observation[], bounds: readonly OptimStreamSizeLowerBound[],
  coordinate: (point: CandidateEncodingParameters) => Coordinate, history: readonly OptimStreamTransferObservation[],
  cap: number, budget: OptimStreamTimeBudget | undefined, cache: OptimStreamPosteriorCache,
  forecastPoints: readonly CandidateEncodingParameters[], policy: OptimStreamFeasibilityPolicy,
  calibrationEligible: boolean): Generator<void, HierarchicalPrediction | undefined> {
  const lane = (point: CandidateEncodingParameters) => JSON.stringify([point.encoder, point.gpuId])
  const groups = new Map<string, { rate: HierarchicalRow[]; quality: HierarchicalRow[]; mean: HierarchicalRow[]; banding: HierarchicalRow[]; time: HierarchicalRow[] }>()
  const group = (point: CandidateEncodingParameters) => {
    const key = lane(point)
    const result = groups.get(key) ?? { rate: [], quality: [], mean: [], banding: [], time: [] }
    groups.set(key, result)
    return result
  }
  const current = (point: CandidateEncodingParameters): SourceCoordinate =>
    ({ coordinate: coordinate(point), source: '', logCapRatio: 0 })
  const filtered = measured.some(row => row.rankingP5 !== undefined)
  const sampleSeconds = measured.length ? measured.reduce((sum, row) => sum + row.point.sampledDurationSeconds, 0) / measured.length : undefined
  // Historical rows are never current-file observations or incumbents.
  for (const row of history) {
    const g = group(row.point)
    const x = { coordinate: coordinate(row.point), source: row.sourceSha256, logCapRatio: Math.log(row.sourceRateRatio) }
    g.rate.push({ ...x, value: Math.log(row.rateRatio), censored: row.censored })
    if (row.censored) continue
    if (!filtered && Number.isFinite(row.p5)) g.quality.push({ ...x, value: row.p5! / 100 })
    if (policy.economics && !filtered && Number.isFinite(row.mean)) g.mean.push({ ...x, value: row.mean! / 100 })
    if (policy.economics && Number.isFinite(row.cambi) && row.cambi! >= 0) g.banding.push({ ...x, value: Math.log1p(row.cambi!) })
    if (Number.isFinite(row.probeSecondsPerSampleSecond) && row.probeSecondsPerSampleSecond! > 0)
      g.time.push({ ...x, value: Math.log(row.probeSecondsPerSampleSecond!) })
  }
  const frontier: ParetoPoint[] = []
  for (const row of measured) {
    const { point, probeMs, rankingP5 } = row
    const g = group(point), x = current(point)
    const ratio = point.outputBytes / point.sampledDurationSeconds / cap
    if (!(ratio > 0 && Number.isFinite(ratio))) continue
    g.rate.push({ ...x, value: Math.log(ratio) })
    const q = filtered ? rankingP5 : point.vmafP5
    if (q !== undefined && Number.isFinite(q)) {
      g.quality.push({ ...x, value: q / 100 })
      if (ratio <= 1 && q >= 0 && q <= 100) frontier.push({ quality: q / 100, savings: 1 - ratio })
    }
    if (policy.economics && !filtered && Number.isFinite(point.vmafMean)) g.mean.push({ ...x, value: point.vmafMean / 100 })
    if (policy.economics && Number.isFinite(point.cambiMean) && point.cambiMean >= 0) g.banding.push({ ...x, value: Math.log1p(point.cambiMean) })
    if (Number.isFinite(probeMs) && probeMs! > 0)
      g.time.push({ ...x, value: Math.log(probeMs! / 1000 / point.sampledDurationSeconds) })
  }
  for (const row of bounds) {
    const ratio = row.prefixOutputBytes / row.plannedSampleDurationSeconds / cap
    if (Number.isFinite(ratio) && ratio > 1) group(row).rate.push({ ...current(row), value: Math.log(ratio), censored: true })
  }
  type Fit = { rate: ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never;
    quality?: ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never;
    mean?: ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never;
    banding?: ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never;
    time?: ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never }
  const fits = new Map<string, Fit>()
  const laneCache = new Map<string, { signature: string; predictions: Map<string, HierarchicalChannels> }>()
  const candidateKeys = new Set(candidates.map(candidateEncodingKey))
  const forecasts: OptimStreamAdaptiveForecast[] = []
  const economicForecasts: EconomicForecast[] = []
  const measuredFrontier = paretoEnvelope(frontier)
  const timed = measured.flatMap(row => Number.isFinite(row.probeMs) && row.probeMs! > 0 ? [row.probeMs! / 1000] : [])
  const meanMeasuredSeconds = timed.length ? timed.reduce((sum, seconds) => sum + seconds, 0) / timed.length : undefined
  const hasIncumbent = measuredFrontier.length > 0
  let fallback: HierarchicalPrediction | undefined, fallbackProbability = -Infinity
  let best: HierarchicalPrediction | undefined, bestTier = -1, bestProbability = -Infinity,
    bestGain = -Infinity, bestRate = Infinity, bestSeconds = Infinity, bestCompression = -Infinity
  const economic = policy.economics && !policy.calibration && !filtered ? policy.economics : undefined
  const economicValue = economic && (economic.bytesPerComputeSecond ?? observedComputeOpportunity(measured.map(row => row.point), history, cap))
  const evidence = economic && economicValue !== undefined && Number.isFinite(economicValue) && economicValue > 0 &&
    Number.isFinite(economic.sourceDurationSeconds) && economic.sourceDurationSeconds > 0
    ? economicEvidence(measured.map(row => row.point), cap, economic, economicValue) : []
  const qualityRectangles = economic ? economicCoverageRectangles(evidence, cap, economic.sourceDurationSeconds, false) : []
  const savingsRectangles = economic ? economicCoverageRectangles(evidence, cap, economic.sourceDurationSeconds, true) : []
  const measuredEncodingSeconds = measured.flatMap(row => Number.isFinite(row.point.encodingDurationMs) && row.point.encodingDurationMs! > 0
    ? [row.point.encodingDurationMs! / 1000] : [])
  const fallbackSeconds = meanMeasuredSeconds ?? (measuredEncodingSeconds.length ?
    measuredEncodingSeconds.reduce((sum, seconds) => sum + seconds, 0) / measuredEncodingSeconds.length : undefined)
  let blocker: HierarchicalPrediction | undefined, blockerTier = -1, blockerScore = -Infinity, blockerNovelty = -Infinity
  for (const candidate of forecastPoints) {
    yield
    const key = lane(candidate), g = group(candidate), encodingKey = candidateEncodingKey(candidate)
    const x = current(candidate)
    let cached = laneCache.get(key)
    if (!cached) {
      // Every fitted channel, source and normalized coordinate participates in invalidation.
      const signature = JSON.stringify(g, (name, value) => name === 'controls' ? [...value].sort() : value)
      const previous = cache.hierarchical.get(key)
      cached = previous?.signature === signature ? previous : { signature, predictions: new Map() }
      cache.hierarchical.set(key, cached)
      laneCache.set(key, cached)
    }
    const predictionKey = JSON.stringify([encodingKey, x.coordinate.numeric])
    let channels = cached.predictions.get(predictionKey)
    if (!channels) {
      let fit = fits.get(key)
      if (!fit) {
        fit = { rate: yield* learnedHierarchicalChannel(g.rate, 'rate', cache),
          quality: g.quality.length ? yield* learnedHierarchicalChannel(g.quality, 'quality', cache) : undefined,
          mean: g.mean.length ? yield* learnedHierarchicalChannel(g.mean, 'mean', cache) : undefined,
          banding: g.banding.length ? yield* learnedHierarchicalChannel(g.banding, 'banding', cache) : undefined,
          time: g.time.length ? yield* learnedHierarchicalChannel(g.time, 'time', cache) : undefined }
        fits.set(key, fit)
      }
      channels = { rate: fit.rate.predict(x), q: fit.quality?.predict(x), cost: fit.time?.predict(x),
        mean: fit.mean?.predict(x), banding: fit.banding?.predict(x) }
      cached.predictions.set(predictionKey, channels)
    }
    const { rate, q, cost, mean, banding } = channels
    const z = 1.6448536269514722
    const forecast = { point: candidate, logRateLower: rate.mean - z * rate.sd,
      logRateUpper: rate.mean + z * rate.sd, qualityUpper: q ? Math.min(1, Math.max(0, q.mean + z * q.sd)) : 1 }
    if (policy.calibration) forecasts.push(forecast)
    policy.onForecast?.(forecast)
    const meanUpper = mean && Math.min(1, Math.max(0, mean.mean + z * mean.sd))
    const cambiLower = banding && Math.max(0, banding.mean - z * banding.sd)
    let economicForecast: EconomicForecast | undefined
    if (policy.economics) {
      const residuals = policy.economics.observedResiduals
      economicForecast = { ...forecast,
        logRateLower: forecast.logRateLower - (residuals?.logRate ?? 0),
        logRateUpper: forecast.logRateUpper + (residuals?.logRate ?? 0),
        qualityUpper: Math.min(1, forecast.qualityUpper + (residuals?.p5 ?? 0)),
        meanUpper: meanUpper === undefined ? undefined : Math.min(1, meanUpper + (residuals?.mean ?? 0)),
        cambiLower: cambiLower === undefined ? undefined : Math.max(0, Math.expm1(cambiLower - (residuals?.logCambi ?? 0))),
        nominalQuality: { nominalUpper: forecast.qualityUpper, mean: q?.mean, sd: q?.sd, residual: residuals?.p5 ?? 0 },
        probeSeconds: cost && sampleSeconds ? Math.exp(cost.mean + cost.sd ** 2 / 2) * sampleSeconds : undefined }
      economicForecasts.push(economicForecast)
    }
    if (!candidateKeys.has(encodingKey)) continue
    const available = budget ? Math.min(budget.remainingMs, budget.candidateMs?.(candidate) ?? budget.remainingMs) : Infinity
    if (!(available > 0) || !Number.isFinite(rate.mean) || !Number.isFinite(rate.sd)) continue
    const logP = rate.sd < Number.EPSILON ? rate.mean <= 0 ? 0 : -Infinity : logNormalCdf(-rate.mean / rate.sd)
    const upperLogRate = rate.mean + 1.6448536269514722 * rate.sd
    const logSeconds = cost && sampleSeconds ? cost.mean + cost.sd ** 2 / 2 + Math.log(sampleSeconds) : undefined
    const seconds = logSeconds === undefined ? Infinity : Math.exp(logSeconds)
    const logFinish = budget && cost && sampleSeconds ? cost.sd < Number.EPSILON
      ? Number(cost.mean + Math.log(sampleSeconds) <= Math.log(available / 1000)) ? 0 : -Infinity
      : logNormalCdf((Math.log(available / 1000 / sampleSeconds) - cost.mean) / cost.sd) : 0
    if (logFinish === -Infinity) continue
    const tier = upperLogRate <= 0 ? 1 : 0
    const estimatedRate = Math.exp(rate.mean)
    const proposal = (): HierarchicalPrediction => ({ point: candidate,
      prediction: q && Number.isFinite(seconds) ? {
        p5: Math.max(0, Math.min(100, q.mean * 100)), qualityBasis: filtered ? 'symmetric-filtered' : 'primary-reference',
        outputBytesPerSecond: estimatedRate * cap, probeWallMs: seconds * 1000,
        support: measured.some(row => squaredDistance(coordinate(row.point), x.coordinate) -
          (coordinate(row.point).numeric - x.coordinate.numeric) ** 2 < Number.EPSILON) ? 'observed-categories' : 'unobserved-categories',
        calibration: 'unvalidated', sizeFeasibility: Math.exp(logP),
        sizeUpperBytesPerSecond: Math.exp(upperLogRate) * cap,
        sizeLowerBytesPerSecond: Math.exp(forecast.logRateLower) * cap,
        qualityUpper: forecast.qualityUpper, meanUpper,
        cambiLower: cambiLower === undefined ? undefined : Math.expm1(cambiLower),
        selectionMode: tier === 1 && hasIncumbent ? 'conservative' : 'feasibility-discovery',
      } : undefined,
      ...(budget && Number.isFinite(seconds) ? { completionProbability: Math.exp(logFinish), expectedProbeMs: seconds * 1000 } : {}) })
    if (economic && economicForecast && evidence.length && economicForecast.logRateLower <= 0) {
      const corner = economicCorner(economicForecast, evidence, cap, economic.sourceDurationSeconds)
      const rank = corner === undefined || !corner.covered ? 2 :
        economicForecast.probeSeconds === undefined ? 1 : corner.additionalBytes > 0 ? 0 : -1
      if (rank >= 0) {
        // Direct observation resolves a binary Pareto decision at this coordinate.
        // Marginal Gaussian channels are conditionally independent in this surrogate;
        // maximum single-incumbent coverage gives an upper bound on novelty probability.
        const novelty = posteriorNovelty(channels, rank === 0 ? savingsRectangles : qualityRectangles)
        const entropy = binaryDecisionEntropy(novelty)
        const expectedSeconds = economicForecast.probeSeconds ?? fallbackSeconds
        const score = expectedSeconds === undefined ? entropy * Math.exp(logFinish) : entropy * Math.exp(logFinish) / expectedSeconds
        if (rank > blockerTier || rank === blockerTier && (score > blockerScore || score === blockerScore && novelty > blockerNovelty)) {
          blockerTier = rank; blockerScore = score; blockerNovelty = novelty
          blocker = { ...proposal(), gainPerSecond: score }
        }
      }
    }
    // Screen predicted oversize; an uncertain mean-feasible proposal is
    // explicitly discovery rather than a certified safe coordinate.
    if (rate.mean > 0) {
      // A prediction is not a feasibility proof. In ordinary economic search
      // retain the most promising screened coordinate as a discovery fallback.
      // Admission and prefix-size evidence still protect actual execution.
      if (policy.economics && (!fallback || logP > fallbackProbability)) {
        fallbackProbability = logP
        fallback = { point: candidate }
      }
      continue
    }
    // Optimistic additive Pareto regret is sensitive to improvements on
    // either axis, even on a flat P5 plateau or a narrow hypervolume sliver.
    // The nominal rectangle guides acquisition; only calibrated bounds certify.
    const corner = optimisticParetoPoint(forecast, 0)
    const gap = hasIncumbent && corner ? paretoCoverGap(measuredFrontier, corner) : 0
    const probeSeconds = logSeconds === undefined ? meanMeasuredSeconds : seconds
    const logGain = hasIncumbent && gap > 0
      ? logP + logFinish + Math.log(gap) - (probeSeconds === undefined ? 0 : Math.log(probeSeconds))
      : -Infinity
    const discovery = !hasIncumbent
    const probability = logP + logFinish
    const better = logGain > bestGain || logGain === bestGain && (estimatedRate < bestRate ||
      estimatedRate === bestRate && (seconds < bestSeconds || seconds === bestSeconds && x.coordinate.numeric > bestCompression))
    const preferable = discovery
      ? tier > bestTier || tier === bestTier && (probability > bestProbability || probability === bestProbability && better)
      : logGain > bestGain || logGain === bestGain && (tier > bestTier || tier === bestTier && better)
    if (!preferable) continue
    bestTier = tier; bestProbability = probability; bestGain = logGain; bestRate = estimatedRate
    bestSeconds = seconds; bestCompression = x.coordinate.numeric
    best = { ...proposal(), ...(hasIncumbent && probeSeconds !== undefined ? { gainPerSecond: Math.exp(logGain) } : {}) }
  }
  if (policy.calibration && calibrationEligible && !filtered && hasIncumbent &&
    forecasts.length === forecastPoints.length) {
    const gap = calibratedAdaptiveParetoGap(measuredFrontier, forecasts, policy.calibration.residual)
    if (gap !== undefined) {
      policy.onConvergenceBound?.(gap)
      if (gap <= policy.calibration.toleranceParetoPercent) return undefined
    }
  }
  if (policy.economics && !policy.calibration) {
    const assessment = calibrationEligible && !filtered && hasIncumbent && economicForecasts.length === forecastPoints.length
      ? assessEconomicSearch(measured.map(row => row.point), economicForecasts, cap, policy.economics, history)
      : { status: 'incomplete-evidence' as const }
    policy.onEconomicAssessment?.(assessment)
    if (assessment.status === 'economical-to-stop') {
      policy.onEconomicStop?.({ optimisticAdditionalBytes: assessment.optimisticAdditionalBytes!,
        minimumEstimatedProbeCostBytes: assessment.minimumEstimatedProbeCostBytes! })
      return undefined
    }
  }
  return blocker ?? best ?? fallback
}

type EconomicForecast = OptimStreamAdaptiveForecast & { probeSeconds?: number; meanUpper?: number; cambiLower?: number;
  nominalQuality?: OptimStreamEconomicAssessment['maximumQualityForecast'] }

/** Model-based economic abstention, not a confidence certificate.
 * Value additional storage at equal or better sampled P5. Give hypothetical
 * candidates free final encoding (optimistic); compare to the cheapest
 * predicted next probe. Preserve search if higher fidelity is possible or
 * any potentially feasible probe has unknown cost. All quantities are bytes. */
/** Estimate the opportunity cost of another probe from actual compatible
 * observations, never a fabricated currency or percentage threshold. Use
 * each title's highest-quality positive-saving timed observation, then
 * the median title productivity; the current file is the cold-start title.
 * Historical timing includes scoring overhead and is a conservative proxy. */
function observedComputeOpportunity(measured: readonly MeasuredCandidate[],
  history: readonly OptimStreamTransferObservation[], cap: number): number | undefined {
  const leaders = new Map<string, { quality: number; productivity: number }>()
  const add = (source: string, quality: number, savingsRate: number, secondsPerSecond: number) => {
    const productivity = savingsRate / secondsPerSecond
    if (!Number.isFinite(quality) || quality < 0 || quality > 100 ||
        !(Number.isFinite(productivity) && productivity > 0 && secondsPerSecond > 0)) return
    const old = leaders.get(source)
    if (!old || quality > old.quality || quality === old.quality && productivity > old.productivity)
      leaders.set(source, { quality, productivity })
  }
  for (const row of measured) if (row.encodingDurationMs !== undefined)
    add('', row.vmafP5, cap - row.outputBytes / row.sampledDurationSeconds,
      row.encodingDurationMs / 1000 / row.sampledDurationSeconds)
  for (const row of history) if (!row.censored && row.p5 !== undefined && row.probeSecondsPerSampleSecond !== undefined)
    add(row.sourceSha256, row.p5, cap * row.sourceRateRatio * (1 - row.rateRatio), row.probeSecondsPerSampleSecond)
  const values = [...leaders.values()].map(row => row.productivity).sort((a,b) => a-b)
  if (values.length) return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2
}

type EconomicEvidence = { quality: number; mean: number; cambi: number; net: number }

function economicEvidence(measured: readonly MeasuredCandidate[], cap: number, economics: OptimStreamEconomicSearch,
  value: number): EconomicEvidence[] {
  const duration = economics.sourceDurationSeconds
  const evidence = measured.flatMap(row => {
    const rate = row.outputBytes / row.sampledDurationSeconds
    const time = row.encodingDurationMs === undefined ? undefined : row.encodingDurationMs / row.sampledDurationSeconds / 1000
    if (!(rate > 0 && rate <= cap && Number.isFinite(row.vmafP5) &&
        row.vmafP5 >= 0 && row.vmafP5 <= 100 && time !== undefined && Number.isFinite(time) && time > 0)) return []
    // The automatic value represents competing productive compute, not a
    // price paid for the chosen encoding. Explicit valuations are net costs.
    if (!Number.isFinite(row.vmafMean) || row.vmafMean < 0 || row.vmafMean > 100 ||
        !Number.isFinite(row.cambiMean) || row.cambiMean < 0) return []
    return [{ quality: row.vmafP5 / 100, mean: row.vmafMean / 100, cambi: row.cambiMean, net: Math.max(0, duration *
      (cap - rate - (economics.bytesPerComputeSecond === undefined ? 0 : value * time))) }]
  })
  // Only a jointly dominating measured row can replace another in the stop calculation.
  return evidence.filter((row, i) => !evidence.some((other, j) => j !== i &&
    other.quality >= row.quality && other.mean >= row.mean && other.cambi <= row.cambi && other.net >= row.net &&
    (other.quality > row.quality || other.mean > row.mean || other.cambi < row.cambi || other.net > row.net || j < i)))
}

function economicCorner(row: EconomicForecast, evidence: readonly EconomicEvidence[], cap: number, duration: number) {
  if (row.meanUpper === undefined || row.cambiLower === undefined ||
      !Number.isFinite(row.meanUpper) || row.meanUpper < 0 || row.meanUpper > 1 ||
      !Number.isFinite(row.cambiLower) || row.cambiLower < 0) return undefined
  let covered = false, incumbent = 0
  for (const point of evidence) {
    if (point.quality >= row.qualityUpper && point.mean >= row.meanUpper && point.cambi <= row.cambiLower) {
      covered = true
      incumbent = Math.max(incumbent, point.net)
    }
  }
  return { covered, additionalBytes: Math.max(0, duration * cap * (1 - Math.exp(row.logRateLower)) - incumbent) }
}

/** Posterior probability of feasible novelty, bounded above using single-incumbent dominance.
 * Missing channels use the same weak prior scales as a cold hierarchical fit.
 * This is a local information-gain proxy, not a joint posterior certificate. */
function economicCoverageRectangles(evidence: readonly EconomicEvidence[], cap: number, duration: number,
  includeSavings: boolean): GaussianInterval[][] {
  return evidence.map(row => [
    includeSavings ? { lower: Math.log1p(-Math.min(1, row.net / (duration * cap))) } : {},
    row.quality >= 1 ? {} : { upper: row.quality },
    row.mean >= 1 ? {} : { upper: row.mean },
    row.cambi === 0 ? {} : { lower: Math.log1p(row.cambi) },
  ])
}

function posteriorNovelty(channels: HierarchicalChannels, rectangles: readonly (readonly GaussianInterval[])[]): number {
  return gaussianNoveltyUpper([
    channels.rate,
    channels.q ?? { mean: .5, sd: 1 / Math.sqrt(12) },
    channels.mean ?? { mean: .5, sd: 1 / Math.sqrt(12) },
    channels.banding ?? { mean: 0, sd: 1 },
  ], [{ upper: 0 }, {}, {}, {}], rectangles)
}

export function assessEconomicSearch(measured: readonly MeasuredCandidate[],
  forecasts: readonly EconomicForecast[], cap: number, economics: OptimStreamEconomicSearch,
  history: readonly OptimStreamTransferObservation[] = []): OptimStreamEconomicAssessment {
  const duration = economics.sourceDurationSeconds
  const value = economics.bytesPerComputeSecond ?? observedComputeOpportunity(measured, history, cap)
  const meta = { bytesPerComputeSecond: value,
    valuationBasis: economics.bytesPerComputeSecond === undefined ? 'observed-opportunity-cost' as const : 'configured' as const,
    observedForecasts: economics.observedForecasts, observedResiduals: economics.observedResiduals }
  if (!(Number.isFinite(cap) && cap > 0 && Number.isFinite(duration) && duration > 0) || !forecasts.length)
    return { ...meta, status: 'insufficient-evidence' }
  if (value === undefined || !Number.isFinite(value) || value <= 0) return { ...meta, status: 'unknown-valuation' }
  const evidence = economicEvidence(measured, cap, economics, value)
  if (!evidence.length) return { ...meta, status: 'insufficient-evidence' }
  const highestQuality = Math.max(...evidence.map(row => row.quality))
  let optimisticAdditionalBytes = 0, minimumEstimatedProbeCostBytes = Infinity, maximumQualityUpper = 0
  let qualityPossible = false, unknownCost = false, qualityBlockingCount = 0
  let maximumQualityCoordinate: CandidateEncodingParameters | undefined
  let maximumQualityForecast: OptimStreamEconomicAssessment['maximumQualityForecast']
  let qualityBlockingCoordinate: CandidateEncodingParameters | undefined
  let qualityBlockingBounds: OptimStreamEconomicAssessment['qualityBlockingBounds']
  for (const row of forecasts) {
    if (![row.logRateLower, row.logRateUpper, row.qualityUpper].every(Number.isFinite) ||
        row.logRateLower > row.logRateUpper || row.qualityUpper < 0 || row.qualityUpper > 1)
      return { ...meta, status: 'incomplete-evidence' }
    if (row.logRateLower > 0) continue
    if (!maximumQualityCoordinate || row.qualityUpper > maximumQualityUpper) {
      maximumQualityUpper = row.qualityUpper
      maximumQualityCoordinate = row.point
      maximumQualityForecast = row.nominalQuality
    }
    if (row.qualityUpper > highestQuality) qualityPossible = true
    if (row.probeSeconds === undefined || !Number.isFinite(row.probeSeconds) || row.probeSeconds <= 0) unknownCost = true
    else minimumEstimatedProbeCostBytes = Math.min(minimumEstimatedProbeCostBytes, value * row.probeSeconds)
    const corner = economicCorner(row, evidence, cap, duration)
    if (!corner) return { ...meta, status: 'incomplete-evidence' }
    if (!corner.covered) {
      qualityPossible = true
      qualityBlockingCount++
      if (!qualityBlockingBounds || row.qualityUpper > qualityBlockingBounds.p5) {
        qualityBlockingCoordinate = row.point
        qualityBlockingBounds = { p5: row.qualityUpper, mean: row.meanUpper!, cambi: row.cambiLower! }
      }
    }
    optimisticAdditionalBytes = Math.max(optimisticAdditionalBytes, corner.additionalBytes)
  }
  const details = { ...meta, optimisticAdditionalBytes, maximumQualityUpper, maximumQualityCoordinate, maximumQualityForecast,
    qualityBlockingCount, qualityBlockingCoordinate, qualityBlockingBounds,
    minimumEstimatedProbeCostBytes: Number.isFinite(minimumEstimatedProbeCostBytes) ? minimumEstimatedProbeCostBytes : undefined }
  if (qualityPossible) return { ...details, status: 'quality-improvement-possible' }
  if (unknownCost) return { ...details, status: 'unknown-probe-cost' }
  if (!Number.isFinite(minimumEstimatedProbeCostBytes)) return { ...details, status: 'no-forecastable-coordinate' }
  return { ...details, status: optimisticAdditionalBytes <= minimumEstimatedProbeCostBytes
    ? 'economical-to-stop' : 'benefit-exceeds-cost' }
}

/** Direct assessment wrapper retained for deterministic objective tests. */
export function estimatedEconomicSearchStop(measured: readonly MeasuredCandidate[],
  forecasts: readonly EconomicForecast[], cap: number, economics: OptimStreamEconomicSearch): OptimStreamEconomicStop | undefined {
  const assessment = assessEconomicSearch(measured, forecasts, cap, economics)
  if (assessment.status === 'economical-to-stop') return { optimisticAdditionalBytes: assessment.optimisticAdditionalBytes!,
    minimumEstimatedProbeCostBytes: assessment.minimumEstimatedProbeCostBytes! }
}

type ParetoPoint = { quality: number; savings: number }

/** Sort and reduce to the upper-right 2D skyline; both objectives are maximized. */
function paretoEnvelope(points: readonly ParetoPoint[]): ParetoPoint[] {
  let bestQuality = -Infinity
  return [...points].sort((a, b) => b.savings - a.savings || b.quality - a.quality)
    .filter(point => {
      if (point.quality <= bestQuality) return false
      bestQuality = point.quality
      return true
    })
}

/** Dominated area in the unit quality/savings square, reference (0,0). */
function paretoHypervolume(frontier: readonly ParetoPoint[]): number {
  return frontier.reduce((area, row, i) => area + row.quality *
    (row.savings - (frontier[i + 1]?.savings ?? 0)), 0)
}

function paretoCoverGap(frontier: readonly ParetoPoint[], corner: ParetoPoint): number {
  let gap = Infinity
  for (const point of frontier) gap = Math.min(gap, Math.max(0, corner.quality - point.quality, corner.savings - point.savings))
  return gap
}

function optimisticParetoPoint(row: OptimStreamAdaptiveForecast, residual: number): ParetoPoint | undefined {
  if (row.logRateLower - residual > 0) return undefined
  return { quality: Math.min(1, row.qualityUpper + residual),
    savings: 1 - Math.exp(row.logRateLower - residual) }
}

/** Uniform additive epsilon-cover in normalized sampled P5 and retained-video
 * savings. The same measured point must cover both axes of each optimistic
 * corner. Thus peak fidelity alone, or a tiny hypervolume, cannot hide a
 * missing tradeoff. Also bound the total missing dominated hypervolume.
 * Both are normalized to the unit square; the stopping statistic is their max.
 * The envelope must be calibrated over the full domain. */
export function calibratedAdaptiveParetoGap(frontier: readonly ParetoPoint[],
  forecasts: readonly OptimStreamAdaptiveForecast[], residual: number): number | undefined {
  if (!frontier.length || !Number.isFinite(residual) || residual < 0 ||
      frontier.some(row => ![row.quality, row.savings].every(value => Number.isFinite(value) && value >= 0 && value <= 1))) return
  const measured = paretoEnvelope(frontier)
  const corners: ParetoPoint[] = []
  let gap = 0
  for (const row of forecasts) {
    if (![row.logRateLower, row.logRateUpper, row.qualityUpper].every(Number.isFinite) ||
        row.logRateLower > row.logRateUpper || row.qualityUpper < 0 || row.qualityUpper > 1) return
    const corner = optimisticParetoPoint(row, residual)
    if (corner) {
      corners.push(corner)
      gap = Math.max(gap, paretoCoverGap(measured, corner))
    }
  }
  const hypervolumeGap = Math.max(0, paretoHypervolume(paretoEnvelope([...measured, ...corners])) -
    paretoHypervolume(measured))
  return 100 * Math.max(gap, hypervolumeGap)
}

/** Seek improvements to the quality/savings frontier per observed second of search.
 * Candidate selection does not approve output; measured size and quality still
 * control final ranking, validation, and publication.
 */
export function* optimStreamObjectiveSteps(
  catalogue: readonly CandidateEncodingParameters[],
  pending: readonly CandidateEncodingParameters[],
  attempted: readonly CandidateEncodingParameters[],
  measured: readonly Observation[],
  byteRateCap?: number,
  budget?: OptimStreamTimeBudget,
  firstProbe = attempted.length === 0,
  posteriorCache = createOptimStreamPosteriorCache(),
  sizeLowerBounds: readonly OptimStreamSizeLowerBound[] = [],
  feasibilityPolicy?: OptimStreamFeasibilityPolicy,
): Generator<void, { point: CandidateEncodingParameters; gainPerSecond?: number; completionProbability?: number; expectedProbeMs?: number; prediction?: OptimStreamProbePrediction } | undefined> {
  if (!pending.length || budget && !(budget.remainingMs > 0)) return undefined
  // Cached evidence may inform scoring, not waive the first live hardware probe.
  const gpuFirst = firstProbe && pending.some(point => point.gpuId !== undefined)
  const candidates = gpuFirst ? pending.filter(point => point.gpuId !== undefined) : pending
  const range = new Map<string, [number, number]>()
  for (const p of catalogue) {
    yield
    const [min, max] = range.get(p.encoder) ?? [p.quality, p.quality]
    range.set(p.encoder, [Math.min(min, p.quality), Math.max(max, p.quality)])
  }
  const coordinate = (point: CandidateEncodingParameters): Coordinate => {
    const [min, max] = range.get(point.encoder)!
    return { point, numeric: max === min ? 0.5 : (point.quality - min) / (max - min),
      categorical: [point.encoder, point.gpuId, point.preset, point.measuredBitDepth, point.measuredRateControlMode],
      controls: new Set(point.measuredEncoderControl?.split('+')) }
  }
  // The production policy uses one hierarchical posterior. Keep the
  // original objective only for explicit comparison/replay callers.
  if (feasibilityPolicy && byteRateCap !== undefined && Number.isFinite(byteRateCap) && byteRateCap > 0) {
    const history = feasibilityPolicy.history.filter(row => range.has(row.point.encoder) &&
      Number.isFinite(row.rateRatio) && row.rateRatio > 0 && Number.isFinite(row.sourceRateRatio) && row.sourceRateRatio > 0)
    const bounds = sizeLowerBounds.filter(row => range.has(row.encoder) && row.plannedSampleDurationSeconds > 0)
    const resolved = new Set([...measured.map(row => candidateEncodingKey(row.point)),
      ...bounds.filter(row => row.prefixOutputBytes / row.plannedSampleDurationSeconds > byteRateCap).map(candidateEncodingKey)])
    const forecastPoints = feasibilityPolicy.calibration || feasibilityPolicy.onForecast || feasibilityPolicy.economics
      ? catalogue.filter(point => !resolved.has(candidateEncodingKey(point)) &&
        !feasibilityPolicy.unsupportedKeys?.has(candidateEncodingKey(point))) : candidates
    // No certificate after an unresolved failed probe or a budget-restricted
    // trajectory; those runs differ from the qualification replay.
    const eligible = !budget && attempted.every(point => resolved.has(candidateEncodingKey(point))) &&
      (!feasibilityPolicy.calibration || !feasibilityPolicy.unsupportedKeys?.size)
    return yield* hierarchicalObjectiveSteps(candidates, measured, bounds, coordinate, history, byteRateCap, budget,
      posteriorCache, forecastPoints, feasibilityPolicy, eligible)
  }
  const explored = attempted.map(coordinate)
  // A censored prefix proves only that the eventual sampled rate exceeds
  // the ceiling. Never train quality or exact rate regression on that prefix.
  const cap = byteRateCap
  const rejected = cap !== undefined && Number.isFinite(cap) && cap > 0
    ? sizeLowerBounds.filter(row => range.has(row.encoder) &&
        Number.isFinite(row.prefixOutputBytes) && Number.isFinite(row.plannedSampleDurationSeconds) &&
        row.plannedSampleDurationSeconds > 0 && row.prefixOutputBytes / row.plannedSampleDurationSeconds > cap)
      .map(coordinate) : []
  const feasibleEvidence = rejected.length ? measured.filter(({ point }) =>
    point.outputBytes / point.sampledDurationSeconds <= cap!).map(({ point }) => coordinate(point)) : []
  // Local kernel-weighted binary evidence discounts acquisition near known
  // infeasible settings. It is an exploration heuristic, not a calibrated
  // posterior probability or a proof about an unmeasured coordinate.
  const sizeEvidenceWeight = (point: Coordinate) => {
    if (!rejected.length) return 1
    const support = (other: Coordinate) => Math.exp(-squaredDistance(point, other) / 2)
    const positive = feasibleEvidence.reduce((sum, row) => sum + support(row), 1)
    const negative = rejected.reduce((sum, row) => sum + support(row), 0)
    return positive / (positive + negative)
  }
  const censored = budget?.censored?.filter(entry => Number.isFinite(entry.waitedMs) && entry.waitedMs > 0 && range.has(entry.point.encoder))
    .map(entry => ({ point: coordinate(entry.point), waitedMs: entry.waitedMs })) ?? []
  const availableMs = (point: Coordinate) => budget ? Math.min(budget.remainingMs, budget.candidateMs?.(point.point) ?? budget.remainingMs) : Infinity
  // A timeout says only that a similar probe didn't finish in the allotted time.
  // It must not enter the quality, size, or completed-duration training data.
  const survivalWeight = (point: Coordinate, available: number) => {
    if (!(available > 0)) return 0
    let strongest = 0
    for (const timeout of censored) {
      if (timeout.waitedMs >= available && timeout.point.point.encoder === point.point.encoder &&
        timeout.point.point.gpuId === point.point.gpuId) {
        strongest = Math.max(strongest, Math.exp(-squaredDistance(point, timeout.point) / 2))
      }
    }
    return 1 - strongest
  }
  const timed = measured.filter(({ point, probeMs }) => Number.isFinite(point.encodingDurationMs) && point.encodingDurationMs! > 0 &&
    Number.isFinite(probeMs) && probeMs! > 0)
  const gap = (point: Coordinate) => explored.length ? explored.reduce((min, x) => Math.min(min, squaredDistance(point, x)), Infinity)
    : 1 - Math.abs(point.numeric - 0.5)
  const filtered = measured.some(row => row.rankingP5 !== undefined)
  const qualityRows = filtered ? timed.filter(row => row.rankingP5 !== undefined) : timed
  if (!qualityRows.length || byteRateCap === undefined || !Number.isFinite(byteRateCap) || byteRateCap <= 0) {
    let best: Coordinate | undefined, priority = -Infinity
    for (const candidate of candidates) {
      yield
      const point = coordinate(candidate)
      const finish = survivalWeight(point, availableMs(point))
      if (finish === 0) continue
      const value = gap(point) * finish * sizeEvidenceWeight(point)
      if (value > priority) {
        best = point; priority = value
      }
    }
    return best ? { point: best.point } : undefined
  }
  const quality = qualityRows.map(({ point, rankingP5 }) => (filtered ? rankingP5! : point.vmafP5) / 100)
  const savings = timed.map(({ point }) =>
    1 - point.outputBytes / point.sampledDurationSeconds / byteRateCap)
  const trainingCoordinates = timed.map(row => coordinate(row.point))
  const categoryKey = (row: Coordinate) => JSON.stringify([...row.categorical, [...row.controls].sort()])
  const observedCategories = new Set(qualityRows.map(row => categoryKey(coordinate(row.point))))
  const jointQuality = qualityRows.length === timed.length
  // Size and time retain all compatible measurements even if an oversized row
  // lacks a comparable structural quality score.
  const predict = yield* fitPosterior(trainingCoordinates, jointQuality ? [quality, savings] : [savings],
    timed.map(row => Math.log(row.probeMs! / 1000)), posteriorCache.full)
  const predictQuality = jointQuality ? undefined : yield* fitPosterior(qualityRows.map(row => coordinate(row.point)),
    [quality], qualityRows.map(row => Math.log(row.probeMs! / 1000)), posteriorCache.quality)
  // Cached measurements without comparable timing still establish quality
  // incumbents; timing affects training, not the measured improvement target.
  const incumbent = measured.reduce((best, { point, rankingP5 }) => {
    const score = filtered ? rankingP5 : point.vmafP5
    return score !== undefined && Number.isFinite(score) &&
      point.outputBytes / point.sampledDurationSeconds <= byteRateCap
      ? Math.max(best, Math.min(1, score / 100)) : best
  }, 0)
  let best: Coordinate | undefined, bestGain = -1, bestSavings = -1, bestCost = Infinity, bestFinish = 1
  let prediction: OptimStreamProbePrediction | undefined
  for (const candidate of candidates) {
    yield
    const point = coordinate(candidate)
    const channels = predict(point)
    const [q, size, cost] = predictQuality ? [predictQuality(point)[0], ...channels] : channels
    const feasible = size.sd < Number.EPSILON ? Number(size.mean >= 0) : normalCdf(size.mean / size.sd)
    const seconds = Math.exp(cost.mean + cost.sd ** 2 / 2)
    // Integrate only through the metric maximum; the surrogate itself is unbounded.
    const available = availableMs(point)
    const logDeadline = Math.log(available / 1000)
    const finish = budget ? survivalWeight(point, available) * (cost.sd < Number.EPSILON
      ? Number(cost.mean <= logDeadline) : normalCdf((logDeadline - cost.mean) / cost.sd)) : 1
    if (!(finish > 0)) continue
    const sizeEvidence = sizeEvidenceWeight(point)
    const gain = finish * feasible * sizeEvidence * boundedQualityImprovement(incumbent, q.mean, q.sd) / seconds
    const sizeGain = finish * sizeEvidence * (improvementAt(0, size.mean, size.sd) - improvementAt(1, size.mean, size.sd))
    const betterQuality = gain > bestGain || gain === bestGain &&
      (sizeGain > bestSavings || sizeGain === bestSavings &&
        (seconds < bestCost || seconds === bestCost && best !== undefined && gap(point) > gap(best)))
    if (betterQuality) {
      best = point
      bestGain = gain
      bestSavings = sizeGain
      bestCost = seconds
      bestFinish = finish
      prediction = Number.isFinite(q.mean) && Number.isFinite(size.mean) && Number.isFinite(seconds) ? {
        p5: Math.max(0, Math.min(100, q.mean * 100)),
        qualityBasis: filtered ? 'symmetric-filtered' : 'primary-reference',
        outputBytesPerSecond: Math.max(0, (1 - size.mean) * byteRateCap),
        probeWallMs: seconds * 1000,
        support: observedCategories.has(categoryKey(point)) ? 'observed-categories' : 'unobserved-categories',
        calibration: 'unvalidated',
      } : undefined
    }
  }
  return best ? { point: best.point, gainPerSecond: bestGain, prediction, ...(budget ? {
    completionProbability: bestFinish, expectedProbeMs: bestCost * 1000,
  } : {}) } : undefined
}
