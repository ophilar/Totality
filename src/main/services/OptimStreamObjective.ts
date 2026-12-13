import { dispatchBudgetBlock as optimStreamDispatchBudgetBlock, paretoEnvelope as sharedParetoEnvelope, paretoCoverGap, normalizedParetoGap, normalCdf, logNormalCdf, boundedExpectedImprovement, logBoundedExpectedImprovement, softWithinGroupSlope, createCovarianceFactor, fitCensoredGaussianSteps, logCostAwareImprovement, prefersAcquisition, type CovarianceFactor, uncoveredParetoBoxes, prepareParetoGain, bayesianProbeValue, twoStepNetUpperBound, positiveGainUpperBound, preparePositiveParetoPayoffBound, twoStepParetoValuesSteps, twoStepParetoRefinementSteps, type ParetoRefinementOptions, type ParetoRefinementResult, type GaussianUtilityAxis } from '@fluxcommon/optimization'
export { logNormalCdf, lowerBoundGaussianUpdate } from '@fluxcommon/optimization'
import type { CandidateEncodingParameters, MeasuredCandidate } from './MeasuredOptimizationPolicy'
import { candidateDeviceKey, candidateEncodingKey } from './transcoding/OptimStreamSourceIdentity.mjs'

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
export type OptimStreamForecastResiduals = { logRate: number; p5: number; mean: number; logCambi: number; logEncodeEffort?: number }
export type OptimStreamTerminalObjectives = readonly ['savings', 'p5', 'mean', 'banding'] |
  readonly ['savings', 'p5', 'mean', 'banding', 'encode-effort']
export type OptimStreamEconomicSearch = {
  sourceDurationSeconds: number
  /** Strategy-owned terminal utility contract, distinct from probe cost. */
  terminalObjectives?: OptimStreamTerminalObjectives
  /** Explicit valuation overrides measured opportunity cost. */
  bytesPerComputeSecond?: number
  /** Empirical, prequential forecast errors learned during this ordinary run. */
  observedResiduals?: OptimStreamForecastResiduals
  observedForecasts?: number
  /** Previous actual optimizer wall time, used only to price a future decision. */
  previousSelectionMs?: number
  /** Actual preceding lookahead workload and elapsed time, for allocation only. */
  previousLookahead?: { candidates: number; fantasies: number; wallMs: number }
  /** Optional explicit replay override for numerical resolution and normalized utility tolerance. */
  lookaheadRefinement?: (Omit<ParetoRefinementOptions, 'observationMode'> & { requireCoverage?: boolean }) | { requireCoverage: true }
}
export type OptimStreamEconomicAssessment = {
  status: 'insufficient-evidence' | 'unknown-valuation' | 'quality-improvement-possible' |
    'unknown-probe-cost' | 'benefit-exceeds-cost' | 'economical-to-stop' | 'no-forecastable-coordinate' |
    'incomplete-evidence' | 'continuation-value-unresolved'
  terminalObjectives?: OptimStreamTerminalObjectives
  missingEncodeEffortObservations?: number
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
  expectedAdditionalUtilityBytes?: number
  gainIsUpperBound?: boolean
  probeCostBytes?: number
  netValueBytes?: number
  valueOfInformationCoordinate?: CandidateEncodingParameters
  lookahead?: { horizon: 2; candidates: number; fantasies: number; continuationNetBytes: number; oneStepNetBytes: number;
    wallMs: number; restricted: true;
    allocation?: { initialCandidates: number; addedCandidates: number; nominationCount: number;
      computeBudgetMs?: number; candidateCapacity?: number; removedCandidates: number;
      computationLimited: boolean; continuationDecisionCostBytes: number };
    budgeted?: { status: 'completed' | 'insufficient-time'; remainingMs: number; estimatedPairMs: number };
    refinement?: Pick<ParetoRefinementResult, 'status' | 'history' | 'rankingStable' | 'optimalityCertified'> &
      { absoluteTolerance: number; basis: 'explicit-replay' | 'probe-cost-relative' } }
  shortlistCoverage?: { status: 'enumerated' | 'bounded-omissions' | 'unresolved-omissions'; omitted: number;
    expanded: number; maxOmittedLaneUpperBytes?: number; strictReplay: boolean }
  forecastCoverage?: { resolvedTrajectory: boolean; priced: number; total: number }
  stopEvidence?: { completeForecast: boolean; refinementBlocksStop: boolean; coverageBlocksStop: boolean;
    fullDomainUpperNetBytes?: number; previousSelectionMs?: number }
  boundedContinuation?: { remainingUtilityBytes: number; maximumFirstGainBytes: number; minimumFirstCostBytes: number;
    minimumContinuationCostBytes: number; upperNetBytes: number; costAdmissibleActions: number }
  objectiveTiming?: { fittingMs: number; predictionMs: number; utilityMs: number; cachedPredictions: number; freshPredictions: number; cachedChannels: number; freshChannels: number; cachedFits?: number; freshFits?: number }
}
export type OptimStreamEconomicStop = { optimisticAdditionalBytes: number; minimumEstimatedProbeCostBytes: number }

export type OptimStreamFeasibilityPolicy = {
  history: readonly OptimStreamTransferObservation[]
  unsupportedKeys?: ReadonlySet<string>
  /** Initial hardware coverage: rank the restricted seed domain, never stop globally. */
  coverageOnly?: boolean
  /** Additional solver nominations for lookahead; full forecast coverage is unchanged. */
  acquisitionNominations?: ReadonlySet<string>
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
  encodeEffortLower?: number
  selectionMode?: 'conservative' | 'feasibility-discovery'
}
type CensoredProbe = { point: CandidateEncodingParameters; waitedMs: number }
export type OptimStreamTimeBudget = {
  remainingMs: number
  candidateMs?: (point: CandidateEncodingParameters) => number
  censored?: readonly CensoredProbe[]
  /** Match the execution engine's operational admission rule when proposing live work. */
  enforceDispatchFit?: boolean
  onPredictedNoFit?: () => void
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

type PosteriorFactor = CovarianceFactor<Coordinate>

export function createOptimStreamPosteriorCache() {
  const factor = () => createCovarianceFactor<Coordinate>(
    (a, b) => Math.exp(-squaredDistance(a, b) / 2), (a, b) => squaredDistance(a, b) === 0, 1e-6,
  )
  return {
    full: factor(),
    quality: factor(),
    transferKernels: new Map<string, { shared: number; bandwidth: number }>(),
    hierarchical: new Map<string, HierarchicalLaneCache>(),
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
  return softWithinGroupSlope(rows.map(row => ({ family: row.family, coordinate: row.compression, value: row.value })), direction, 1)
}

function* fitPosterior(x: Coordinate[], observations: number[][], logProbeSeconds: number[], factor: PosteriorFactor) {
  const kernel = (a: Coordinate, b: Coordinate) => Math.exp(-squaredDistance(a, b) / 2)
  yield* factor.update(x)
  const whiten = factor.whiten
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

export function boundedQualityImprovement(incumbent: number, mean: number, sd: number): number {
  return boundedExpectedImprovement(incumbent, mean, sd, 1)
}

export function logBoundedQualityImprovement(incumbent: number, mean: number, sd: number): number {
  return logBoundedExpectedImprovement(incumbent, mean, sd, 1)
}

type SourceCoordinate = { coordinate: Coordinate; source: string; logCapRatio: number }
type HierarchicalRow = SourceCoordinate & { value: number; censored?: true }
type Gaussian = { mean: number; sd: number }
// The existing cold log-rate prior: unit scale in natural-log rate/cap.
const weakLogRatePrior: Gaussian = { mean: 0, sd: 1 }
type HierarchicalChannels = { rate: Gaussian; q?: Gaussian; cost?: Gaussian; mean?: Gaussian; banding?: Gaussian; encode?: Gaussian }
type HierarchicalFit = ReturnType<typeof fitHierarchicalChannel> extends Generator<void, infer T> ? T : never
type HierarchicalLaneCache = {
  signatures: Record<keyof HierarchicalChannels, string>
  predictions: Map<string, Partial<HierarchicalChannels>>
  fits?: Partial<Record<keyof HierarchicalChannels, HierarchicalFit | undefined>>
}
type TransferKernel = { shared: number; bandwidth: number }

/** Empirical Bayes predictive prior across other encoder/device lanes of
 * this title. Each lane has equal weight, so repeatedly tuning a single
 * encoder cannot manufacture cross-encoder certainty. No CQ equivalence
 * or cross-lane compression slope is assumed. */
export function titleLaneQualityPrior(lanes: readonly (readonly number[])[]): Gaussian | undefined {
  const summaries = lanes.filter(rows => rows.length).map(rows => ({
    mean: rows.reduce((sum, value) => sum + value, 0) / rows.length,
    second: rows.reduce((sum, value) => sum + value * value, 0) / rows.length,
  }))
  if (!summaries.length) return undefined
  const mean = summaries.reduce((sum, row) => sum + row.mean, 0) / summaries.length
  const second = summaries.reduce((sum, row) => sum + row.second, 0) / summaries.length
  // Within- and between-lane variation plus the weak bounded-quality
  // variance divided by the number of independently represented lanes.
  return { mean, sd: Math.sqrt(Math.max(0, second - mean * mean) + 1 / (12 * summaries.length)) }
}

function hierarchicalCovariance(a: SourceCoordinate, b: SourceCoordinate, p: TransferKernel): number {
  const shared = p.shared * Math.exp(-0.5 * ((a.logCapRatio - b.logCapRatio) / p.bandwidth) ** 2)
  return Math.exp(-squaredDistance(a.coordinate, b.coordinate) / 2) *
    (shared + (a.source === b.source ? 1 - p.shared : 0))
}

/** Shared title GP plus independent title residual. Exact and censored sites
 * use one conditional factor; censoring uses sequential assumed-density
 * filtering (Gaussian moment projection), not fabricated measurements. */
function* fitHierarchicalChannel(rows: HierarchicalRow[], channel: 'rate' | 'quality' | 'mean' | 'banding' | 'time' | 'encode',
  parameters: TransferKernel, prior?: Gaussian) {
  const exact = rows.filter(row => !row.censored)
  const center = exact.length ? exact.reduce((sum, row) => sum + row.coordinate.numeric, 0) / exact.length : 0.5
  const intercept = exact.length ? exact.reduce((sum, row) => sum + row.value, 0) / exact.length :
    prior?.mean ?? (channel === 'quality' || channel === 'mean' ? 0.5 : 0)
  const slopeRows = exact.map(row => ({ family: JSON.stringify([row.source, ...row.coordinate.categorical,
    [...row.coordinate.controls].sort()]), compression: row.coordinate.numeric, value: row.value }))
  const fitted = channel === 'time' || channel === 'banding' || channel === 'encode' ? 0 : softCompressionSlope(slopeRows, -1)
  // With no within-family contrast, log-rate has a weak negative
  // half-normal mean-slope prior (one log-rate unit on the normalized axis).
  const hasContrast = slopeRows.some((row, i) => slopeRows.slice(0, i)
    .some(other => other.family === row.family && other.compression !== row.compression))
  const slope = channel === 'rate' && !hasContrast ? -Math.sqrt(2 / Math.PI) : fitted
  const meanAt = (point: SourceCoordinate) => intercept + slope * (point.coordinate.numeric - center)
  const variance = exact.reduce((sum, row) => sum + (row.value - meanAt(row)) ** 2, 0) / Math.max(1, exact.length - 1)
  // Regularize sparse plug-in variance estimates with one prior residual
  // degree of freedom. For quality, the prior comes from other title lanes;
  // for ordinary economic log-rate, retain the existing cold scale.
  // Two nearly equal rates at one CQ do not establish a compression slope.
  const residualDf = Math.max(0, exact.length - (hasContrast ? 2 : 1))
  const residualSum = exact.reduce((sum, row) => sum + (row.value - meanAt(row)) ** 2, 0)
  const regularizedVariance = prior
    ? (residualSum + prior.sd ** 2) / (residualDf + 1) : variance
  const scale = regularizedVariance > Number.EPSILON ? Math.sqrt(regularizedVariance) :
    channel === 'quality' || channel === 'mean' ? 1 / Math.sqrt(12) : channel === 'rate' ? weakLogRatePrior.sd : 1
  const covariance = (a: SourceCoordinate, b: SourceCoordinate) => scale ** 2 * hierarchicalCovariance(a, b, parameters)
  return yield* fitCensoredGaussianSteps<SourceCoordinate>(rows, meanAt, covariance, scale ** 2 * 1e-6)
}

function* learnedHierarchicalChannel(rows: HierarchicalRow[], channel: 'rate' | 'quality' | 'mean' | 'banding' | 'time' | 'encode',
  cache: OptimStreamPosteriorCache, prior?: Gaussian) {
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
  return yield* fitHierarchicalChannel(rows, channel, parameters, prior)
}

type HierarchicalPrediction = { point: CandidateEncodingParameters; gainPerSecond?: number;
  completionProbability?: number; expectedProbeMs?: number; prediction?: OptimStreamProbePrediction }

function* hierarchicalObjectiveSteps(candidates: readonly CandidateEncodingParameters[],
  measured: readonly Observation[], bounds: readonly OptimStreamSizeLowerBound[],
  coordinate: (point: CandidateEncodingParameters) => Coordinate, numericCoordinate: (point: CandidateEncodingParameters) => number,
  history: readonly OptimStreamTransferObservation[],
  cap: number, budget: OptimStreamTimeBudget | undefined, cache: OptimStreamPosteriorCache,
  forecastPoints: readonly CandidateEncodingParameters[], policy: OptimStreamFeasibilityPolicy,
  resolvedTrajectory: boolean, decisionDeadline: number): Generator<void, HierarchicalPrediction | undefined> {
  const calibrationEligible = resolvedTrajectory && !budget && (!policy.calibration || !policy.unsupportedKeys?.size)
  const objectives: OptimStreamTerminalObjectives = policy.economics?.terminalObjectives ?? ['savings', 'p5', 'mean', 'banding']
  const encodingEffort = objectives.length === 5
  const groups = new Map<string, { rate: HierarchicalRow[]; quality: HierarchicalRow[]; mean: HierarchicalRow[]; banding: HierarchicalRow[]; time: HierarchicalRow[]; encode: HierarchicalRow[] }>()
  const group = (key: string) => {
    let result = groups.get(key)
    if (!result) {
      result = { rate: [], quality: [], mean: [], banding: [], time: [], encode: [] }
      groups.set(key, result)
    }
    return result
  }
  const current = (point: CandidateEncodingParameters): SourceCoordinate =>
    ({ coordinate: coordinate(point), source: '', logCapRatio: 0 })
  const filtered = measured.some(row => row.rankingP5 !== undefined)
  const sampleSeconds = measured.length ? measured.reduce((sum, row) => sum + row.point.sampledDurationSeconds, 0) / measured.length : undefined
  // Historical rows are never current-file observations or incumbents.
  for (const row of history) {
    const g = group(candidateDeviceKey(row.point))
    const x = { coordinate: coordinate(row.point), source: row.sourceSha256, logCapRatio: Math.log(row.sourceRateRatio) }
    g.rate.push({ ...x, value: Math.log(row.rateRatio), censored: row.censored })
    if (row.censored) continue
    if (!filtered && Number.isFinite(row.p5)) g.quality.push({ ...x, value: row.p5! / 100 })
    if (policy.economics && !filtered && Number.isFinite(row.mean)) g.mean.push({ ...x, value: row.mean! / 100 })
    if (policy.economics && Number.isFinite(row.cambi) && row.cambi! >= 0) g.banding.push({ ...x, value: Math.log1p(row.cambi!) })
    if (Number.isFinite(row.probeSecondsPerSampleSecond) && row.probeSecondsPerSampleSecond! > 0)
      g.time.push({ ...x, value: Math.log(row.probeSecondsPerSampleSecond!) })
  }
  const frontier: { x: number; y: number }[] = []
  for (const row of measured) {
    const { point, probeMs, rankingP5 } = row
    const g = group(candidateDeviceKey(point)), x = current(point)
    const ratio = point.outputBytes / point.sampledDurationSeconds / cap
    if (!(ratio > 0 && Number.isFinite(ratio))) continue
    g.rate.push({ ...x, value: Math.log(ratio) })
    const q = filtered ? rankingP5 : point.vmafP5
    if (q !== undefined && Number.isFinite(q)) {
      g.quality.push({ ...x, value: q / 100 })
      if (ratio <= 1 && q >= 0 && q <= 100) frontier.push({ x: q / 100, y: 1 - ratio })
    }
    if (policy.economics && !filtered && Number.isFinite(point.vmafMean)) g.mean.push({ ...x, value: point.vmafMean / 100 })
    if (policy.economics && Number.isFinite(point.cambiMean) && point.cambiMean >= 0) g.banding.push({ ...x, value: Math.log1p(point.cambiMean) })
    if (encodingEffort) {
      const effort = measuredEncodeEffort(point)
      if (effort !== undefined) g.encode.push({ ...x, value: Math.log1p(effort) })
    }
    if (Number.isFinite(probeMs) && probeMs! > 0)
      g.time.push({ ...x, value: Math.log(probeMs! / 1000 / point.sampledDurationSeconds) })
  }
  for (const row of bounds) {
    const ratio = row.prefixOutputBytes / row.plannedSampleDurationSeconds / cap
    if (Number.isFinite(ratio) && ratio > 1) group(candidateDeviceKey(row)).rate.push({ ...current(row), value: Math.log(ratio), censored: true })
  }
  type Fit = { rate: HierarchicalFit; quality?: HierarchicalFit; mean?: HierarchicalFit;
    banding?: HierarchicalFit; time?: HierarchicalFit; encode?: HierarchicalFit }
  const fits = new Map<string, Fit>()
  const laneCache = new Map<string, HierarchicalLaneCache>()
  const channelNames: (keyof HierarchicalChannels)[] = ['rate', 'q', 'cost', 'mean', 'banding']
  if (encodingEffort) channelNames.push('encode')
  const candidateKeys = new Set(candidates.map(candidateEncodingKey))
  const measuredCoordinates = measured.map(row => coordinate(row.point))
  const forecasts: OptimStreamAdaptiveForecast[] = []
  let economicForecastCount = 0
  const measuredFrontier = sharedParetoEnvelope(frontier)
  const timed = measured.flatMap(row => Number.isFinite(row.probeMs) && row.probeMs! > 0 ? [row.probeMs! / 1000] : [])
  const meanMeasuredSeconds = timed.length ? timed.reduce((sum, seconds) => sum + seconds, 0) / timed.length : undefined
  const hasIncumbent = measuredFrontier.length > 0
  let fallback: HierarchicalPrediction | undefined, fallbackProbability = -Infinity
  let best: HierarchicalPrediction | undefined, bestTier = -1, bestProbability = -Infinity,
    bestGain = -Infinity, bestRate = Infinity, bestSeconds = Infinity, bestCompression = -Infinity
  const economic = policy.economics && !policy.calibration && !filtered ? policy.economics : undefined
  const economicValue = economic && (economic.bytesPerComputeSecond ?? observedComputeOpportunity(measured.map(row => row.point), history, cap))
  const utilityScale = economic ? economic.sourceDurationSeconds * cap : 0
  const evidence = economic && economicValue !== undefined && Number.isFinite(economicValue) && economicValue >= 0 &&
    Number.isFinite(utilityScale) && utilityScale > 0
    ? economicEvidence(measured.map(row => row.point), cap, objectives) : []
  const missingEncodeEffortObservations = encodingEffort ? measured.filter(({ point }) =>
    point.outputBytes / point.sampledDurationSeconds <= cap && measuredEncodeEffort(point) === undefined).length : 0
  // Use only actual encoding durations, never transfer probe wall time into
  // this terminal objective. The log-time prior uses the existing unit-scale
  // regularization with one prior degree of freedom.
  const effortRows = encodingEffort ? [...groups.values()].flatMap(group => group.encode.map(row => row.value)) : []
  const effortMean = effortRows.length ? effortRows.reduce((sum, value) => sum + value, 0) / effortRows.length : undefined
  const effortPrior = effortMean === undefined ? undefined : { mean: effortMean,
    sd: Math.sqrt((1 + effortRows.reduce((sum, value) => sum + (value - effortMean) ** 2, 0)) / effortRows.length) }
  // Compute once per lane and channel. Transfer priors are derived from
  // current-title evidence only; unrelated titles still enter the GP's
  // existing scoped transfer model. Calibration keeps its frozen contract.
  const channelPriors = new Map<string, { rate?: Gaussian; quality?: Gaussian; mean?: Gaussian }>()
  const priorsFor = (key: string) => {
    let priors = channelPriors.get(key)
    if (!priors) {
      const other = [...groups].filter(([lane]) => lane !== key).map(([, group]) => group)
      const values = (channel: 'quality' | 'mean') => other.map(group => group[channel]
        .filter(row => row.source === '' && !row.censored && row.value >= 0 && row.value <= 1).map(row => row.value))
      priors = economic ? { rate: weakLogRatePrior, quality: titleLaneQualityPrior(values('quality')), mean: titleLaneQualityPrior(values('mean')) } : {}
      channelPriors.set(key, priors)
    }
    return priors
  }
  const dimensions = objectives.length
  const boxes = evidence.length ? uncoveredParetoBoxes(evidence, dimensions) : []
  const expectedGain = prepareParetoGain(boxes, dimensions)
  const utilityUpper = boxes.reduce((sum, box) => sum +
    box.upper.reduce((volume, upper, i) => volume * (upper - box.lower[i]), 1), 0) * utilityScale
  const measuredEncodingSeconds = measured.flatMap(row => Number.isFinite(row.point.encodingDurationMs) && row.point.encodingDurationMs! > 0
    ? [row.point.encodingDurationMs! / 1000] : [])
  // Hybrid's terminal encode effort must not substitute for missing search wall time.
  const fallbackSeconds = meanMeasuredSeconds ?? (!encodingEffort && measuredEncodingSeconds.length ?
    measuredEncodingSeconds.reduce((sum, seconds) => sum + seconds, 0) / measuredEncodingSeconds.length : undefined)
  const fitFor = function* (key: string): Generator<void, Fit, unknown> {
    let fit = fits.get(key)
    if (!fit) {
      const fitStart = performance.now()
      const g = groups.get(key)!
      const priors = priorsFor(key)
      // The fitted conditional posterior is immutable. Reuse only the
      // Hybrid channels whose existing prediction signature is unchanged.
      const saved = encodingEffort ? (laneCache.get(key)!.fits ??= {}) : undefined
      const fitChannel = function* (channel: keyof HierarchicalChannels, rows: HierarchicalRow[],
        kind: Parameters<typeof learnedHierarchicalChannel>[1], enabled: boolean, prior?: Gaussian) {
        if (saved && Object.hasOwn(saved, channel)) {
          if (saved[channel]) cachedFits++
          return saved[channel]
        }
        const result = enabled ? yield* learnedHierarchicalChannel(rows, kind, cache, prior) : undefined
        if (saved) {
          saved[channel] = result
          if (result) freshFits++
        }
        return result
      }
      fit = { rate: (yield* fitChannel('rate', g.rate, 'rate', true, priors.rate))!,
        quality: yield* fitChannel('q', g.quality, 'quality', Boolean(g.quality.length || priors.quality), priors.quality),
        mean: yield* fitChannel('mean', g.mean, 'mean', Boolean(g.mean.length || priors.mean), priors.mean),
        banding: yield* fitChannel('banding', g.banding, 'banding', g.banding.length > 0),
        time: yield* fitChannel('cost', g.time, 'time', g.time.length > 0),
        encode: yield* fitChannel('encode', g.encode, 'encode', Boolean(effortPrior), effortPrior) }
      fits.set(key, fit)
      fittingMs += performance.now() - fitStart
    }
    return fit
  }
  type LookaheadCandidate = { point: CandidateEncodingParameters; key: string; x: SourceCoordinate;
    axes: GaussianUtilityAxis[]; cost: number; net: number; seconds: number; proposal?: () => HierarchicalPrediction }
  // Two best immediate-value anchors per compression tercile of each lane,
  // plus its cheapest measurement. Keep diverse sequences without a
  // quadratic expansion of the hundreds-of-thousands coordinate catalogue.
  const strictCoverage = economic?.lookaheadRefinement?.requireCoverage === true
  const strictPayoffBound = strictCoverage ? preparePositiveParetoPayoffBound(boxes, dimensions) : undefined
  const binLimit = strictCoverage || encodingEffort ? 3 : 2
  const laneBounds = new Map<string, { count: number; minCost: number; maxGain: number; sumPositiveGain: number; maxAdjustedNet: number }>()
  const lookaheadBins = new Map<string, LookaheadCandidate[]>()
  const cheapestByLane = new Map<string, LookaheadCandidate>()
  const nominatedLookahead: LookaheadCandidate[] = []
  // Only Hybrid supplies nominations. Under a deadline retain the two
  // strongest immediate actions (the horizon needs two) and its nominees.
  const boundedLookahead = Boolean(budget && (encodingEffort || policy.acquisitionNominations?.size) && !policy.coverageOnly)
  const immediateActions: LookaheadCandidate[] = []
  const boundedLaneLeaders = new Map<string, LookaheadCandidate>()
  const fantasyCount = 16
  let lookahead: OptimStreamEconomicAssessment['lookahead']
  let shortlistCoverage: OptimStreamEconomicAssessment['shortlistCoverage']
  let computationLimited = false
  let economicBest: HierarchicalPrediction | undefined
  let bestEligibleNet = -Infinity
  let globalBest: { point: CandidateEncodingParameters; gain: number; cost: number; net: number; gainIsUpperBound: boolean } | undefined
  let fittingMs = 0, predictionMs = 0, utilityMs = 0, cachedPredictions = 0, freshPredictions = 0, cachedChannels = 0, freshChannels = 0
  let cachedFits = 0, freshFits = 0
  let unknownCost = false
  let costAdmissibleActions = 0, maximumFirstGain = 0, minimumFirstCost = Infinity
  let maximumQualityUpper = 0, maximumQualityCoordinate: CandidateEncodingParameters | undefined
  let maximumQualityForecast: OptimStreamEconomicAssessment['maximumQualityForecast']
  let qualityBlockingCount = 0
  let qualityBlockingCoordinate: CandidateEncodingParameters | undefined
  let qualityBlockingBounds: OptimStreamEconomicAssessment['qualityBlockingBounds']
  for (const candidate of forecastPoints) {
    yield
    const key = candidateDeviceKey(candidate), encodingKey = candidateEncodingKey(candidate)
    const numeric = numericCoordinate(candidate)
    let cached = laneCache.get(key)
    if (!cached) {
      const g = group(key), priors = priorsFor(key)
      // Only model inputs participate in the signature. Measurement
      // diagnostics, output fingerprints and unrelated channels cannot
      // change this channel's fitted posterior.
      const signature = (rows: HierarchicalRow[], prior?: Gaussian) => JSON.stringify([
        rows.map(row => [row.source, row.logCapRatio, row.coordinate.numeric,
          row.coordinate.categorical, [...row.coordinate.controls].sort(), row.value, Boolean(row.censored)]), prior,
      ])
      const signatures = { rate: signature(g.rate, priors.rate), q: signature(g.quality, priors.quality),
        cost: signature(g.time), mean: signature(g.mean, priors.mean), banding: signature(g.banding), encode: signature(g.encode, effortPrior) }
      const previous = cache.hierarchical.get(key)
      if (previous) {
        const changed = channelNames.filter(channel => previous.signatures[channel] !== signatures[channel])
        if (changed.length === channelNames.length) previous.predictions.clear()
        else if (changed.length) {
          for (const prediction of previous.predictions.values()) {
            for (const channel of changed) delete prediction[channel]
          }
        }
        if (previous.fits) {
          // Invalidate the optional fifth channel even if a four-axis
          // strategy temporarily uses this cache between Hybrid decisions.
          for (const channel of Object.keys(previous.fits) as (keyof HierarchicalChannels)[])
            if (previous.signatures[channel] !== signatures[channel]) delete previous.fits[channel]
        }
        previous.signatures = signatures
      }
      cached = previous ?? { signatures, predictions: new Map() }
      cache.hierarchical.set(key, cached)
      laneCache.set(key, cached)
    }
    const predictionKey = JSON.stringify([encodingKey, numeric])
    const channels = cached.predictions.get(predictionKey) ?? {}
    const missing = channelNames.filter(channel => !Object.hasOwn(channels, channel))
    cachedChannels += channelNames.length - missing.length
    freshChannels += missing.length
    if (missing.length) {
      freshPredictions++
      const fit = yield* fitFor(key)
      const predictStart = performance.now()
      // Undefined is itself a cached prediction for unavailable channels.
      const models = { rate: fit.rate, q: fit.quality, cost: fit.time, mean: fit.mean, banding: fit.banding, encode: fit.encode }
      const x = current(candidate)
      for (const channel of missing) channels[channel] = models[channel]?.predict(x)
      cached.predictions.set(predictionKey, channels)
      predictionMs += performance.now() - predictStart
    } else cachedPredictions++
    const { rate, q, cost, mean, banding, encode } = channels as HierarchicalChannels
    const z = 1.6448536269514722
    const forecast = { point: candidate, logRateLower: rate.mean - z * rate.sd,
      logRateUpper: rate.mean + z * rate.sd, qualityUpper: q ? Math.min(1, Math.max(0, q.mean + z * q.sd)) : 1 }
    if (policy.calibration) forecasts.push(forecast)
    policy.onForecast?.(forecast)
    const meanUpper = mean && Math.min(1, Math.max(0, mean.mean + z * mean.sd))
    const cambiLower = banding && Math.max(0, banding.mean - z * banding.sd)
    let net: number | undefined, economicProbeSeconds: number | undefined
    let lookaheadEntry: LookaheadCandidate | undefined
    let boundedAxes: GaussianUtilityAxis[] | undefined, boundedCost: number | undefined
    if (economic && evidence.length && economicValue !== undefined) {
      const utilityStart = performance.now()
      const residual = economic.observedResiduals
      // Adaptive residuals widen the predictive distribution in channel units.
      // This is conservative modeling, not independent calibration.
      const p5Upper = Math.min(1, forecast.qualityUpper + (residual?.p5 ?? 0))
      const meanBound = meanUpper === undefined ? 1 : Math.min(1, meanUpper + (residual?.mean ?? 0))
      const bandingBound = cambiLower === undefined ? 0 : Math.max(0, Math.expm1(cambiLower - (residual?.logCambi ?? 0)))
      if (forecast.logRateLower - (residual?.logRate ?? 0) <= 0) {
        if (!maximumQualityCoordinate || p5Upper > maximumQualityUpper) {
          maximumQualityUpper = p5Upper; maximumQualityCoordinate = candidate
          maximumQualityForecast = { nominalUpper: forecast.qualityUpper, mean: q?.mean, sd: q?.sd, residual: residual?.p5 ?? 0 }
        }
        if (!evidence.some(row => row[1] >= p5Upper && row[2] >= meanBound && row[3] >= 1 / (1 + bandingBound))) {
          qualityBlockingCount++
          if (!qualityBlockingBounds || p5Upper > qualityBlockingBounds.p5) {
            qualityBlockingCoordinate = candidate
            qualityBlockingBounds = { p5: p5Upper, mean: meanBound, cambi: bandingBound }
          }
        }
      }
      const predictedSeconds = cost && sampleSeconds ? Math.exp(cost.mean + cost.sd ** 2 / 2) * sampleSeconds : undefined
      const expectedSeconds = predictedSeconds !== undefined && Number.isFinite(predictedSeconds) && predictedSeconds > 0
        ? predictedSeconds : fallbackSeconds
      if (expectedSeconds === undefined) unknownCost = true
      else {
        const probeCost = economicValue * expectedSeconds
        // A global remaining-volume bound can prove a probe unprofitable
        // without evaluating its Gaussian integrals. Never use it to rank
        // profitable probes. In the unprofitable case it bounds net value.
        economicProbeSeconds = expectedSeconds
        const widen = (g: Gaussian, miss: number | undefined, transform: GaussianUtilityAxis['transform']): GaussianUtilityAxis =>
          ({ mean: g.mean, sd: g.sd + (miss ?? 0) / z, transform })
        const gainIsUpperBound = utilityUpper <= probeCost
        const axes: GaussianUtilityAxis[] | undefined = gainIsUpperBound ? undefined : [
          widen(rate, residual?.logRate, 'survival'),
          widen(q ?? { mean: .5, sd: 1 / Math.sqrt(12) }, residual?.p5, 'identity'),
          widen(mean ?? { mean: .5, sd: 1 / Math.sqrt(12) }, residual?.mean, 'identity'),
          widen(banding ?? { mean: 0, sd: 1 }, residual?.logCambi, 'inverse-exp'),
          ...(encodingEffort ? [widen(encode!, residual?.logEncodeEffort, 'inverse-exp')] : []),
        ]
        const gain = axes ? expectedGain(axes) * utilityScale : utilityUpper
        if (!gainIsUpperBound) {
          costAdmissibleActions++
          maximumFirstGain = Math.min(utilityUpper, Math.max(maximumFirstGain, gain))
          minimumFirstCost = Math.min(minimumFirstCost, probeCost)
        }
        net = bayesianProbeValue(gain, probeCost)
        if (boundedLookahead && candidateKeys.has(encodingKey)) {
          boundedAxes = axes
          boundedCost = probeCost
        }
        if (!globalBest || net > globalBest.net) globalBest = { point: candidate, gain, cost: probeCost, net, gainIsUpperBound }
        economicForecastCount++
        // Total two-step gross improvement cannot exceed the entire
        // uncovered volume, so a first cost at or above that bound is
        // unprofitable even with perfect subsequent information.
        if (!budget && axes) {
          const bound = laneBounds.get(key) ?? { count: 0, minCost: Infinity, maxGain: 0, sumPositiveGain: 0, maxAdjustedNet: -Infinity }
          bound.count++
          bound.minCost = Math.min(bound.minCost, probeCost)
          bound.maxGain = Math.min(utilityUpper, Math.max(bound.maxGain, gain))
          const chord = positiveGainUpperBound(utilityUpper, Math.min(utilityUpper, gain), probeCost)
          const perfectInformation = strictPayoffBound && utilityScale > 0
            ? Math.min(chord, strictPayoffBound(axes, probeCost / utilityScale) * utilityScale) : chord
          bound.sumPositiveGain += perfectInformation
          bound.maxAdjustedNet = Math.max(bound.maxAdjustedNet, net - perfectInformation)
          laneBounds.set(key, bound)
          // Most forecasts never enter a shortlist. Allocate their full
          // model coordinate and retained action only if selected.
          let retained: LookaheadCandidate | undefined
          const entry = () => retained ??= { point: candidate, key, x: current(candidate), axes, cost: probeCost, net: net!, seconds: expectedSeconds }
          const bin = JSON.stringify([key, Math.min(2, Math.floor(numeric * 3))])
          const entries = lookaheadBins.get(bin) ?? []
          if (entries.length < binLimit || net > entries[entries.length - 1].net) {
            entries.push(entry())
            entries.sort((a,b) => b.net - a.net)
            if (entries.length > binLimit) entries.pop()
            lookaheadBins.set(bin, entries)
            lookaheadEntry = entry()
          }
          if (candidateKeys.has(encodingKey) && policy.acquisitionNominations?.has(encodingKey)) {
            nominatedLookahead.push(entry())
            lookaheadEntry = entry()
          }
          const cheapest = cheapestByLane.get(key)
          if (!cheapest || probeCost < cheapest.cost) {
            cheapestByLane.set(key, entry())
            lookaheadEntry = entry()
          }
        }
      }
      utilityMs += performance.now() - utilityStart
    }
    if (!candidateKeys.has(encodingKey)) continue
    const available = budget ? Math.min(budget.remainingMs, budget.candidateMs?.(candidate) ?? budget.remainingMs) : Infinity
    if (!(available > 0) || !Number.isFinite(rate.mean) || !Number.isFinite(rate.sd)) continue
    const logP = rate.sd < Number.EPSILON ? rate.mean <= 0 ? 0 : -Infinity : logNormalCdf(-rate.mean / rate.sd)
    const upperLogRate = rate.mean + 1.6448536269514722 * rate.sd
    const logSeconds = cost && sampleSeconds ? cost.mean + cost.sd ** 2 / 2 + Math.log(sampleSeconds) : undefined
    const seconds = logSeconds === undefined ? Infinity : Math.exp(logSeconds)
    // Keep the complete economic forecast above, including coordinates that
    // cannot fit today. Only dispatch eligibility uses the shared time gate.
    if (budget?.enforceDispatchFit && optimStreamDispatchBudgetBlock(available, seconds * 1000)) {
      budget.onPredictedNoFit?.()
      continue
    }
    const logFinish = budget && cost && sampleSeconds ? cost.sd < Number.EPSILON
      ? Number(cost.mean + Math.log(sampleSeconds) <= Math.log(available / 1000)) ? 0 : -Infinity
      : logNormalCdf((Math.log(available / 1000 / sampleSeconds) - cost.mean) / cost.sd) : 0
    if (logFinish === -Infinity) continue
    const tier = upperLogRate <= 0 ? 1 : 0
    const estimatedRate = Math.exp(rate.mean)
    const proposal = (): HierarchicalPrediction => {
      const x = coordinate(candidate)
      return { point: candidate,
      prediction: q && Number.isFinite(seconds) ? {
        p5: Math.max(0, Math.min(100, q.mean * 100)), qualityBasis: filtered ? 'symmetric-filtered' : 'primary-reference',
        outputBytesPerSecond: estimatedRate * cap, probeWallMs: seconds * 1000,
        support: measuredCoordinates.some(row => squaredDistance(row, x) -
          (row.numeric - x.numeric) ** 2 < Number.EPSILON) ? 'observed-categories' : 'unobserved-categories',
        calibration: 'unvalidated', sizeFeasibility: Math.exp(logP),
        sizeUpperBytesPerSecond: Math.exp(upperLogRate) * cap,
        sizeLowerBytesPerSecond: Math.exp(forecast.logRateLower) * cap,
        qualityUpper: forecast.qualityUpper, meanUpper,
        cambiLower: cambiLower === undefined ? undefined : Math.expm1(cambiLower),
        ...(encode ? { encodeEffortLower: Math.max(0, Math.expm1(encode.mean - z * encode.sd)) } : {}),
        selectionMode: tier === 1 && hasIncumbent ? 'conservative' : 'feasibility-discovery',
      } : undefined,
      ...(budget && Number.isFinite(seconds) ? { completionProbability: Math.exp(logFinish), expectedProbeMs: seconds * 1000 } : {}) }
    }
    if (lookaheadEntry) lookaheadEntry.proposal = proposal
    if (boundedAxes && boundedCost !== undefined && net !== undefined && economicProbeSeconds !== undefined &&
        Number.isFinite(economicProbeSeconds) && economicProbeSeconds > 0 &&
        !optimStreamDispatchBudgetBlock(available, economicProbeSeconds * 1000)) {
      const nominated = policy.acquisitionNominations?.has(encodingKey)
      const leading = immediateActions.length < 2 || net > immediateActions[immediateActions.length - 1].net
      const laneLeader = encodingEffort && (!boundedLaneLeaders.has(key) || net > boundedLaneLeaders.get(key)!.net)
      if (nominated || leading || laneLeader) {
        const entry = { point: candidate, key, x: current(candidate), axes: boundedAxes, cost: boundedCost,
          net, seconds: economicProbeSeconds, proposal }
        if (nominated) nominatedLookahead.push(entry)
        if (laneLeader) boundedLaneLeaders.set(key, entry)
        if (leading) {
          immediateActions.push(entry)
          immediateActions.sort((a,b) => b.net - a.net)
          if (immediateActions.length > 2) immediateActions.pop()
        }
      }
    }
    if (net !== undefined && net > bestEligibleNet) {
      bestEligibleNet = net
      economicBest = { ...proposal(), gainPerSecond: net / economicProbeSeconds! }
    }
    // A priced proposal has already been ranked on the Bayesian objective.
    if (net !== undefined) continue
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
    const gap = hasIncumbent && corner ? paretoCoverGap(measuredFrontier, { x: corner.quality, y: corner.savings }) : 0
    const probeSeconds = logSeconds === undefined ? meanMeasuredSeconds : seconds
    const logGain = logCostAwareImprovement(hasIncumbent ? gap : 0, logP, logFinish, probeSeconds)
    const discovery = !hasIncumbent
    const probability = logP + logFinish
    const preferable = prefersAcquisition(
      { tier, logProbability: probability, logGain, burden: estimatedRate, seconds, preference: numeric },
      { tier: bestTier, logProbability: bestProbability, logGain: bestGain, burden: bestRate, seconds: bestSeconds, preference: bestCompression },
      discovery,
    )
    if (!preferable) continue
    bestTier = tier; bestProbability = probability; bestGain = logGain; bestRate = estimatedRate
    bestSeconds = seconds; bestCompression = numeric
    best = { ...proposal(), ...(hasIncumbent && probeSeconds !== undefined ? { gainPerSecond: Math.exp(logGain) } : {}) }
  }
  if (policy.calibration && calibrationEligible && !filtered && hasIncumbent &&
    forecasts.length === forecastPoints.length) {
    const gap = calibratedAdaptiveParetoGap(measuredFrontier.map(row => ({ quality: row.x, savings: row.y })), forecasts, policy.calibration.residual)
    if (gap !== undefined) {
      policy.onConvergenceBound?.(gap)
      if (gap <= policy.calibration.toleranceParetoPercent) return undefined
    }
  }
  if (economic) {
    const shortlist = [...new Set((boundedLookahead ? immediateActions :
      [...lookaheadBins.values()].flatMap(entries => entries.slice(0, 2)).concat([...cheapestByLane.values()])).concat(nominatedLookahead))]
    const initialCandidates = shortlist.length
    // Predict the number of action pairs affordable at the initial quadrature
    // resolution from the preceding actual workload. This is a work estimate,
    // not a pruning or stopping proof. Explicit numerical replay is unchanged.
    const previous = encodingEffort && !economic.lookaheadRefinement ? economic.previousLookahead : undefined
    const previousWork = previous ? previous.candidates * (previous.candidates - 1) * previous.fantasies : 0
    const priorPairFantasyMs = previous && previousWork > 0 ? previous.wallMs / previousWork : undefined
    const cheapestProbeMs = shortlist.reduce((min, row) => Math.min(min, row.seconds * 1000), Infinity)
    const estimatedWorkBudget = Math.min(cheapestProbeMs, Math.max(0, decisionDeadline - performance.now()))
    const capacity = priorPairFantasyMs !== undefined && priorPairFantasyMs > 0 && Number.isFinite(priorPairFantasyMs) &&
      Number.isFinite(estimatedWorkBudget) && estimatedWorkBudget > 0
      ? Math.max(2, Math.floor((1 + Math.sqrt(1 + 4 * estimatedWorkBudget / (priorPairFantasyMs * fantasyCount))) / 2))
      : undefined
    let removedCandidates = 0
    const trimToCapacity = () => {
      if (capacity === undefined || shortlist.length <= capacity) return
      const ranked = [...shortlist].sort((a,b) => b.net - a.net)
      const bestByLane = new Map<string, LookaheadCandidate>()
      for (const row of ranked) if (!bestByLane.has(row.key)) bestByLane.set(row.key, row)
      // Preserve the strongest immediate action, legal solver nominations
      // and lane diversity before spending capacity on repeated refinement.
      const preferred = [...new Set([ranked[0], ...ranked.filter(row => policy.acquisitionNominations?.has(candidateEncodingKey(row.point))),
        ...bestByLane.values(), ...ranked])].slice(0, capacity)
      removedCandidates += shortlist.length - preferred.length
      shortlist.splice(0, shortlist.length, ...preferred)
    }
    if (boundedLookahead && capacity !== undefined && capacity > shortlist.length) {
      const existing = new Set(shortlist)
      for (const row of boundedLaneLeaders.values()) if (!existing.has(row)) { shortlist.push(row); existing.add(row) }
    } else if (!budget && encodingEffort && capacity !== undefined && capacity > shortlist.length &&
        globalBest && globalBest.net > 0 && Number.isFinite(minimumFirstCost)) {
      const existing = new Set(shortlist)
      // A further anchor is useful only if its optimistic two-step value
      // can compete with the full-domain immediate leader.
      for (const entries of lookaheadBins.values()) {
        const extra = entries[2]
        if (extra && !existing.has(extra) && twoStepNetUpperBound(utilityUpper,
          Math.max(0, Math.min(utilityUpper, extra.net + extra.cost)), extra.cost, minimumFirstCost) > globalBest.net) {
          shortlist.push(extra)
          existing.add(extra)
        }
      }
    }
    // For a bounded horizon every possible pair in the retained set must
    // fit the available wall time. Keep the strongest immediate action and
    // admit other actions only while the two largest estimates fit.
    const pairMs = (entries: readonly LookaheadCandidate[]) => entries.map(row => row.seconds * 1000)
      .sort((a,b) => b - a).slice(0, 2).reduce((sum, ms) => sum + ms, 0)
    if (boundedLookahead && shortlist.length > 1) {
      const leader = immediateActions[0]
      const candidates = shortlist.filter(row => row !== leader).sort((a,b) => b.net - a.net)
      shortlist.length = 0
      if (leader) {
        shortlist.push(leader)
        for (const candidate of candidates)
          if (pairMs([...shortlist, candidate]) < decisionDeadline - performance.now()) shortlist.push(candidate)
      }
    }
    if (budget || !globalBest || globalBest.net > 0) trimToCapacity()
    // Across lanes the posterior marginals are independent. If every
    // immediate net value is nonpositive, independent second actions
    // cannot yield positive continuation after any first observation.
    // For a lane with omitted cost-admissible actions, conservatively
    // bound every first action in that lane using its max gain and min cost.
    // Cost >= remaining utility excludes either position in a positive sequence.
    if (!budget && globalBest && globalBest.net <= 0) {
      const unresolved = (entries: readonly LookaheadCandidate[]) => {
        const covered = new Map<string, number>()
        for (const entry of entries) covered.set(entry.key, (covered.get(entry.key) ?? 0) + 1)
        let omitted = 0, upper: number | undefined
        const lanes = new Set<string>()
        for (const [key, bound] of laneBounds) {
          const missing = bound.count - (covered.get(key) ?? 0)
          if (missing <= 0) continue
          omitted += missing
          // Perfect-information ceiling: sum the positive payoff bounds
          // of all other actions, excluding the first action itself.
          // The maximum adjusted first value permits a linear-time reduction.
          const value = Math.min(twoStepNetUpperBound(utilityUpper, bound.maxGain, bound.minCost, bound.minCost),
            bound.sumPositiveGain + bound.maxAdjustedNet)
          upper = Math.max(upper ?? -Infinity, value)
          // The analytic gain evaluation is approximate: retain a
          // conservative floating-point margin, not a numerical certificate.
          if (value >= -64 * Number.EPSILON * Math.max(1, utilityUpper)) lanes.add(key)
        }
        return { omitted, upper, lanes }
      }
      const initialCount = shortlist.length
      const initial = unresolved(shortlist)
      if ((strictCoverage || encodingEffort) && initial.lanes.size) {
        const existing = new Set(shortlist)
        for (const entries of lookaheadBins.values()) {
          const extra = entries[2]
          if (extra && initial.lanes.has(extra.key) && !existing.has(extra)) {
            shortlist.push(extra)
            existing.add(extra)
          }
        }
      }
      const expanded = shortlist.length - initialCount
      trimToCapacity()
      const final = unresolved(shortlist)
      shortlistCoverage = { status: final.omitted === 0 ? 'enumerated' : final.lanes.size ? 'unresolved-omissions' : 'bounded-omissions',
        omitted: final.omitted, expanded,
        maxOmittedLaneUpperBytes: final.upper, strictReplay: strictCoverage }
    }
    // A full-domain optional-continuation ceiling is valid before any
    // restricted numerical lookahead. Current decision time is sunk.
    const fullDomainUpper = encodingEffort && costAdmissibleActions > 0 &&
      Number.isFinite(minimumFirstCost) && minimumFirstCost > 0 && utilityUpper > 0
      ? twoStepNetUpperBound(utilityUpper, maximumFirstGain, minimumFirstCost,
        costAdmissibleActions === 1 ? utilityUpper : minimumFirstCost) : undefined
    const fullDomainStop = fullDomainUpper !== undefined &&
      fullDomainUpper < -64 * Number.EPSILON * Math.max(1, utilityUpper)
    if (!policy.coverageOnly && !fullDomainStop && shortlist.length > 1 && utilityScale > 0 && globalBest) {
      const began = performance.now()
      // Rebuild a fit only if its predictions were cached but its
      // cross-covariance is now needed for the shortlisted coordinates.
      for (const key of new Set(shortlist.map(row => row.key))) yield* fitFor(key)
      const covariance = (i: number, j: number, axis: number) => {
        const a = shortlist[i], b = shortlist[j]
        if (a.key !== b.key) return 0 // independent lane GPs conditional on fixed title priors
        const fit = fits.get(a.key)!
        const channel = [fit.rate, fit.quality, fit.mean, fit.banding, fit.encode][axis]
        if (channel) return channel.posteriorCovariance(a.x,b.x)
        // A missing channel has the existing weak prior kernel. Residual
        // widening is independent discrepancy, not extra cross-covariance.
        const scale = axis === 3 ? 1 : 1 / Math.sqrt(12)
        return scale ** 2 * hierarchicalCovariance(a.x,b.x,{ shared: .5, bandwidth: 1 })
      }
      const previousSelectionMs = economic.previousSelectionMs
      const continuationDecisionCostBytes = encodingEffort && previousSelectionMs !== undefined &&
        Number.isFinite(previousSelectionMs) && previousSelectionMs > 0 && economicValue !== undefined
        ? economicValue * previousSelectionMs / 1000 : 0
      const actions = shortlist.map(row => ({ axes: row.axes, cost: row.cost / utilityScale,
        ...(encodingEffort ? { continuationCost: continuationDecisionCostBytes / utilityScale } : {}) }))
      // Positive immediate value already justifies continuing. When it
      // does not, resolve the sign of the two-step continuation using
      // nested refinement rather than a fixed 16-fantasy stopping test.
      // Numerical resolution is in utility units, not a quality gate.
      const positiveCosts = actions.map(action => action.cost).filter(cost => cost > 0)
      const automaticTolerance = positiveCosts.length ? Math.min(...positiveCosts) / 100 : undefined
      const automatic = (encodingEffort || globalBest.net <= 0) && automaticTolerance !== undefined &&
        Number.isFinite(automaticTolerance) && automaticTolerance > 0
        ? { initialFantasyCount: fantasyCount, maxFantasyCount: 256, absoluteTolerance: automaticTolerance,
          ...(encodingEffort ? { resolveRanking: true } : {}) }
        : undefined
      const explicitRefinement = economic.lookaheadRefinement && 'initialFantasyCount' in economic.lookaheadRefinement
        ? economic.lookaheadRefinement : undefined
      const refinementOptions = explicitRefinement ?? automatic
      let refinement: ParetoRefinementResult | undefined
      let values: ReturnType<typeof twoStepParetoValuesSteps> extends Generator<void, infer T, unknown> ? T | undefined : never
      let budgeted: NonNullable<OptimStreamEconomicAssessment['lookahead']>['budgeted']
      // Spend at most the predicted duration of the cheapest actual probe
      // on optional Hybrid lookahead; an explicit replay keeps its requested
      // numerical resolution. A deadline also reserves the predicted pair.
      const estimatedPairMs = boundedLookahead ? pairMs(shortlist) : 0
      const computeBudgetMs = encodingEffort && !explicitRefinement
        ? Math.min(...shortlist.map(row => row.seconds * 1000)) : undefined
      const computeDeadline = Math.min(decisionDeadline - estimatedPairMs,
        computeBudgetMs === undefined ? Infinity : began + computeBudgetMs)
      if (refinementOptions && (!boundedLookahead || encodingEffort)) {
        const steps = twoStepParetoRefinementSteps(evidence, actions, covariance, {
          ...refinementOptions, observationMode: 'first-survival-censored',
        }, stage => { refinement = stage })
        while (performance.now() < computeDeadline) {
          const step = steps.next()
          if (step.done) { refinement = step.value; break }
          yield
        }
        computationLimited = performance.now() >= computeDeadline
        steps.return(undefined as never)
        values = refinement?.values
      } else if (boundedLookahead || computeBudgetMs !== undefined) {
        const steps = twoStepParetoValuesSteps(evidence, actions, covariance, fantasyCount)
        while (performance.now() < computeDeadline) {
          const step = steps.next()
          if (step.done) {
            if (performance.now() < computeDeadline) values = step.value
            break
          }
          yield
        }
        computationLimited = !values
        steps.return(undefined as never)
      } else values = yield* twoStepParetoValuesSteps(evidence, actions, covariance, fantasyCount)
      if (boundedLookahead) budgeted = { status: values ? 'completed' : 'insufficient-time',
        remainingMs: Math.max(0, decisionDeadline - performance.now()), estimatedPairMs }
      let selectedContinuation = 0, selectedImmediate = globalBest.net
      for (let i = 0; values && i < shortlist.length; i++) {
        const entry = shortlist[i], value = values[i]
        // The first-step value was integrated on the full catalogue already.
        // Add only the conditional option value; retain the exact baseline.
        const continuation = value.continuation * utilityScale
        const net = entry.net + continuation
        if (net > globalBest.net) {
          selectedImmediate = entry.net
          selectedContinuation = continuation
          globalBest = { point: entry.point, gain: net + entry.cost, cost: entry.cost, net, gainIsUpperBound: false }
          if (entry.proposal) {
            bestEligibleNet = net
            economicBest = { ...entry.proposal(), point: entry.point, gainPerSecond: net / entry.seconds }
          }
        }
      }
      lookahead = { horizon: 2, candidates: shortlist.length, fantasies: refinement?.fantasyCount ?? (values ? fantasyCount : 0),
        continuationNetBytes: selectedContinuation, oneStepNetBytes: selectedImmediate,
        wallMs: performance.now() - began, restricted: true,
        ...(encodingEffort ? { allocation: { initialCandidates, addedCandidates: Math.max(0, shortlist.length - initialCandidates),
          nominationCount: policy.acquisitionNominations?.size ?? 0, computeBudgetMs, candidateCapacity: capacity,
          removedCandidates, computationLimited, continuationDecisionCostBytes } } : {}),
        ...(budgeted ? { budgeted } : {}),
        ...(refinement ? { refinement: { status: refinement.status, history: refinement.history,
          rankingStable: refinement.rankingStable, optimalityCertified: refinement.optimalityCertified,
          absoluteTolerance: refinementOptions!.absoluteTolerance,
          basis: explicitRefinement ? 'explicit-replay' : 'probe-cost-relative' } } : {}) }
    }
    const completeForecast = resolvedTrajectory && evidence.length > 0 && !unknownCost && !missingEncodeEffortObservations &&
      economicForecastCount === forecastPoints.length && globalBest !== undefined
    // With fixed forecast costs, even perfect subsequent information cannot
    // add more than the remaining utility after the first measurement. The
    // shared optional-continuation bound uses the maximum affordable first
    // expected gain and the minimum cost across that entire action set.
    // If only one cost-admissible action exists, all other actions cost at
    // least the entire remaining volume and cannot be useful continuations.
    const minimumContinuationCost = costAdmissibleActions === 1 ? utilityUpper : minimumFirstCost
    const boundedContinuation = budget && completeForecast && costAdmissibleActions > 0 &&
      Number.isFinite(minimumFirstCost) && minimumFirstCost > 0 && Number.isFinite(utilityUpper) && utilityUpper > 0
      ? { remainingUtilityBytes: utilityUpper, maximumFirstGainBytes: maximumFirstGain,
        minimumFirstCostBytes: minimumFirstCost, minimumContinuationCostBytes: minimumContinuationCost,
        upperNetBytes: twoStepNetUpperBound(utilityUpper, maximumFirstGain, minimumFirstCost, minimumContinuationCost),
        costAdmissibleActions }
      : undefined
    const boundedStop = boundedContinuation !== undefined &&
      boundedContinuation.upperNetBytes < -64 * Number.EPSILON * Math.max(1, utilityUpper)
    const complete = completeForecast && (!budget || costAdmissibleActions === 0 || boundedStop)
    // A refined but unresolved sign cannot authorize economic
    // stopping. A supported negative sign is still only a restricted,
    // model-based two-step estimate, not a global convergence certificate.
    const refinementBlocksStop = !fullDomainStop && (lookahead?.refinement !== undefined &&
      lookahead.refinement.status !== 'stop-supported' || encodingEffort && computationLimited)
    const coverageBlocksStop = !fullDomainStop && (strictCoverage || encodingEffort && !budget) &&
      (!shortlistCoverage || shortlistCoverage.status === 'unresolved-omissions')
    const canStop = complete && economicValue !== undefined && economicValue > 0 &&
      globalBest!.net <= 0 && !refinementBlocksStop && !coverageBlocksStop
    const assessment: OptimStreamEconomicAssessment = {
      status: canStop ? 'economical-to-stop' : !evidence.length ? 'insufficient-evidence' :
        globalBest && globalBest.net > 0 ? 'benefit-exceeds-cost' :
          unknownCost ? 'unknown-probe-cost' :
            completeForecast ? 'continuation-value-unresolved' : 'incomplete-evidence',
      ...(encodingEffort ? { terminalObjectives: objectives, missingEncodeEffortObservations,
        stopEvidence: { completeForecast, refinementBlocksStop, coverageBlocksStop,
          fullDomainUpperNetBytes: fullDomainUpper, previousSelectionMs: economic.previousSelectionMs } } : {}),
      bytesPerComputeSecond: economicValue,
      valuationBasis: economic.bytesPerComputeSecond === undefined ? 'observed-opportunity-cost' : 'configured',
      observedForecasts: economic.observedForecasts, observedResiduals: economic.observedResiduals,
      forecastCoverage: { resolvedTrajectory, priced: economicForecastCount, total: forecastPoints.length },
      boundedContinuation,
      maximumQualityUpper, maximumQualityCoordinate, maximumQualityForecast,
      qualityBlockingCount, qualityBlockingCoordinate, qualityBlockingBounds,
      expectedAdditionalUtilityBytes: globalBest?.gainIsUpperBound ? undefined : globalBest?.gain,
      gainIsUpperBound: globalBest?.gainIsUpperBound, optimisticAdditionalBytes: globalBest?.gainIsUpperBound ? globalBest.gain : undefined,
      probeCostBytes: globalBest?.cost,
      objectiveTiming: { fittingMs, predictionMs, utilityMs, cachedPredictions, freshPredictions, cachedChannels, freshChannels,
        ...(encodingEffort ? { cachedFits, freshFits } : {}) },
      netValueBytes: globalBest?.net, valueOfInformationCoordinate: globalBest?.point, lookahead, shortlistCoverage,
    }
    policy.onEconomicAssessment?.(assessment)
    if (canStop) {
      // Legacy receipt field names denote the first-step gain plus estimated
      // conditional continuation net value, paired with first-probe cost,
      // not separate extrema or a calibrated quality certificate.
      policy.onEconomicStop?.(boundedStop || fullDomainStop ? {
        optimisticAdditionalBytes: Math.max(0, minimumFirstCost + (boundedStop ? boundedContinuation!.upperNetBytes : fullDomainUpper!)),
        minimumEstimatedProbeCostBytes: minimumFirstCost,
      } : { optimisticAdditionalBytes: globalBest!.gain,
        minimumEstimatedProbeCostBytes: globalBest!.cost })
      return undefined
    }
    if (economicBest) return economicBest
  }
  return best ?? fallback
}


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

/** Actual encoding seconds per media second, excluding search/scoring time. */
function measuredEncodeEffort(row: MeasuredCandidate): number | undefined {
  const effort = (row.encodingDurationMs ?? NaN) / 1000 / row.sampledDurationSeconds
  return Number.isFinite(effort) && effort > 0 ? effort : undefined
}

/** Normalized measured Pareto utility: savings, P5, mean, inverse CAMBI,
 * and the strategy's optional terminal encode effort. The size cap is a
 * hard constraint; no forecast qualifies output. */
function economicEvidence(measured: readonly MeasuredCandidate[], cap: number, objectives: OptimStreamTerminalObjectives): number[][] {
  const evidence = measured.flatMap(row => {
    const rate = row.outputBytes / row.sampledDurationSeconds
    if (!(rate > 0 && rate <= cap && Number.isFinite(row.vmafP5) && row.vmafP5 >= 0 && row.vmafP5 <= 100 &&
        Number.isFinite(row.vmafMean) && row.vmafMean >= 0 && row.vmafMean <= 100 &&
        Number.isFinite(row.cambiMean) && row.cambiMean >= 0)) return []
    const utility = [1 - rate / cap, row.vmafP5 / 100, row.vmafMean / 100, 1 / (1 + row.cambiMean)]
    if (objectives.length === 5) {
      const effort = measuredEncodeEffort(row)
      if (effort === undefined) return []
      utility.push(1 / (1 + effort))
    }
    return [utility]
  })
  return evidence.filter((row, i) => !evidence.some((other, j) => i !== j &&
    other.every((v, k) => v >= row[k]) && (j < i || other.some((v, k) => v > row[k]))))
}

type ParetoPoint = { quality: number; savings: number }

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
  const measured = frontier.map(row => ({ x: row.quality, y: row.savings }))
  const corners: { x: number; y: number }[] = []
  for (const row of forecasts) {
    if (![row.logRateLower, row.logRateUpper, row.qualityUpper].every(Number.isFinite) ||
        row.logRateLower > row.logRateUpper || row.qualityUpper < 0 || row.qualityUpper > 1) return
    const corner = optimisticParetoPoint(row, residual)
    if (corner) corners.push({ x: corner.quality, y: corner.savings })
  }
  const result = normalizedParetoGap(measured, corners)
  return result === undefined ? undefined : 100 * result.gap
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
  const decisionDeadline = budget ? performance.now() + budget.remainingMs : Infinity
  // Cached evidence may inform scoring, not waive the first live hardware probe.
  const gpuFirst = firstProbe && pending.some(point => point.gpuId !== undefined)
  const candidates = gpuFirst ? pending.filter(point => point.gpuId !== undefined) : pending
  const range = new Map<string, [number, number]>()
  for (const p of catalogue) {
    yield
    const [min, max] = range.get(p.encoder) ?? [p.quality, p.quality]
    range.set(p.encoder, [Math.min(min, p.quality), Math.max(max, p.quality)])
  }
  const numericCoordinate = (point: CandidateEncodingParameters) => {
    const [min, max] = range.get(point.encoder)!
    return max === min ? 0.5 : (point.quality - min) / (max - min)
  }
  const coordinate = (point: CandidateEncodingParameters): Coordinate => {
    return { point, numeric: numericCoordinate(point),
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
    const forecastPoints = !feasibilityPolicy.coverageOnly && (feasibilityPolicy.calibration || feasibilityPolicy.onForecast || feasibilityPolicy.economics)
      ? catalogue.filter(point => {
        const key = candidateEncodingKey(point)
        return !resolved.has(key) && !feasibilityPolicy.unsupportedKeys?.has(key)
      }) : candidates
    // Resolve trajectory completeness independently of the operational time
    // budget. The objective separately gates calibrated and economic stopping.
    const resolvedTrajectory = !feasibilityPolicy.coverageOnly && attempted.every(point =>
      resolved.has(candidateEncodingKey(point)) || feasibilityPolicy.unsupportedKeys?.has(candidateEncodingKey(point)))
    return yield* hierarchicalObjectiveSteps(candidates, measured, bounds, coordinate, numericCoordinate, history, byteRateCap, budget,
      posteriorCache, forecastPoints, feasibilityPolicy, resolvedTrajectory, decisionDeadline)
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
    if (budget?.enforceDispatchFit && optimStreamDispatchBudgetBlock(available, seconds * 1000)) {
      budget.onPredictedNoFit?.()
      continue
    }
    const logDeadline = Math.log(available / 1000)
    const finish = budget ? survivalWeight(point, available) * (cost.sd < Number.EPSILON
      ? Number(cost.mean <= logDeadline) : normalCdf((logDeadline - cost.mean) / cost.sd)) : 1
    if (!(finish > 0)) continue
    const sizeEvidence = sizeEvidenceWeight(point)
    const gain = finish * feasible * sizeEvidence * boundedQualityImprovement(incumbent, q.mean, q.sd) / seconds
    const sizeGain = finish * sizeEvidence * boundedExpectedImprovement(0, size.mean, size.sd, 1)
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
