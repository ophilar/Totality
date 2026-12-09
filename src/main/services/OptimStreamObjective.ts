import type { CandidateEncodingParameters, MeasuredCandidate } from './MeasuredOptimizationPolicy'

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
  probeSecondsPerSampleSecond?: number
}
export type OptimStreamFeasibilityPolicy = { history: readonly OptimStreamTransferObservation[] }

export type OptimStreamProbePrediction = {
  p5: number
  qualityBasis?: 'symmetric-filtered' | 'primary-reference'
  outputBytesPerSecond: number
  probeWallMs: number
  support: 'observed-categories' | 'unobserved-categories'
  calibration: 'unvalidated'
  sizeFeasibility?: number
  sizeUpperBytesPerSecond?: number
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

/** The local likelihood remains nonzero on either side of a measured point.
 * Directional support favors the expected size trend but is a soft prior. */
export function compressionEvidenceWeights(delta: number, fits: boolean, categoricalDistance: number) {
  const contrary = fits ? Math.min(0, delta) : Math.max(0, delta)
  return {
    directional: Math.exp(-2 * categoricalDistance - 0.5 * (contrary / 0.1) ** 2),
    local: Math.exp(-2 * categoricalDistance - 0.5 * (delta / 0.1) ** 2),
  }
}

function* fitPosterior(x: Coordinate[], observations: number[][], logProbeSeconds: number[], factor: PosteriorFactor,
  trendDirections?: readonly (-1 | 1)[]) {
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
  const numericMean = x.reduce((sum, row) => sum + row.numeric, 0) / x.length
  const channels = observations.map((values, channel) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    const direction = trendDirections?.[channel]
    const slope = direction === undefined ? 0 : softCompressionSlope(x.map((row, i) => ({
      family: JSON.stringify([...row.categorical, [...row.controls].sort()]),
      compression: row.numeric, value: values[i],
    })), direction)
    const residual = values.map((y, i) => y - mean - slope * (x[i].numeric - numericMean))
    const sd = Math.sqrt(residual.reduce((v, y) => v + y ** 2, 0) / Math.max(1, values.length - 1))
    return { mean, slope, scale: sd || 1 / Math.sqrt(12), white: whiten(residual) }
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
    return [...channels.map(channel => ({ mean: channel.mean + channel.slope * (point.numeric - numericMean) + dot(w, channel.white), sd: latentSd * channel.scale })), { mean, sd }]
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

/** Seek higher quality under the size cap per observed second of search.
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
  const safeSearch = feasibilityPolicy !== undefined && cap !== undefined && Number.isFinite(cap) && cap > 0
  // A directional generalized-Bayes prior: higher CQ/CRF/QP generally
  // reduces rate, but contradictory evidence remains possible.
  type SizeEvidence = { coordinate: Coordinate; fits: boolean; weight: number; history?: OptimStreamTransferObservation }
  const familyEvidence = new Map<string, SizeEvidence[]>()
  const laneKey = (point: Coordinate) => JSON.stringify(point.categorical.slice(0, 2))
  const addEvidence = (row: SizeEvidence) => {
    const key = laneKey(row.coordinate)
    const rows = familyEvidence.get(key) ?? []
    rows.push(row)
    familyEvidence.set(key, rows)
  }
  if (safeSearch) {
    const history = feasibilityPolicy.history.filter(row => range.has(row.point.encoder) &&
      Number.isFinite(row.rateRatio) && row.rateRatio > 0 &&
      Number.isFinite(row.sourceRateRatio) && row.sourceRateRatio > 0)
    const sourceCounts = new Map<string, number>()
    for (const row of history) sourceCounts.set(row.sourceSha256, (sourceCounts.get(row.sourceSha256) ?? 0) + 1)
    for (const row of history) addEvidence({
      coordinate: coordinate(row.point), fits: row.rateRatio <= 1,
      weight: Math.exp(-Math.abs(Math.log(row.sourceRateRatio))) / sourceCounts.get(row.sourceSha256)!,
      history: row,
    })
    for (const { point } of measured) addEvidence({
      coordinate: coordinate(point), fits: point.outputBytes / point.sampledDurationSeconds <= cap!, weight: 1,
    })
    for (const point of rejected) addEvidence({ coordinate: point, fits: false, weight: 1 })
  }
  type Distribution = { mean: number; sd: number }
  const priorMoments = (values: Array<{ value: number; weight: number }>, scale: number) => {
    const mass = values.reduce((sum, row) => sum + row.weight, 0)
    if (!(mass > Number.EPSILON)) return undefined
    const mean = values.reduce((sum, row) => sum + row.weight * row.value, 0) / mass
    const variance = values.reduce((sum, row) => sum + row.weight * (row.value - mean) ** 2, 0) / mass
    return { mean, sd: Math.sqrt(variance + scale ** 2 / (1 + mass)), mass }
  }
  const transferDistribution = (local: Distribution, prior: ReturnType<typeof priorMoments>, liveMass: number): Distribution => {
    if (!prior) return local
    const weight = prior.mass / (1 + prior.mass) / (1 + liveMass)
    const mean = (1 - weight) * local.mean + weight * prior.mean
    const variance = (1 - weight) * (local.sd ** 2 + (local.mean - mean) ** 2) +
      weight * (prior.sd ** 2 + (prior.mean - mean) ** 2)
    return { mean, sd: Math.sqrt(variance) }
  }
  const directionalEvidence = (point: Coordinate) => {
    let directionalPositive = 0, directionalNegative = 0, localPositive = 0, localNegative = 0, liveMass = 0
    const rates: Array<{ value: number; weight: number }> = [], qualities: typeof rates = [], times: typeof rates = []
    for (const row of familyEvidence.get(laneKey(point)) ?? []) {
      const delta = point.numeric - row.coordinate.numeric
      const categoricalDistance = Math.max(0, squaredDistance(point, row.coordinate) - delta ** 2)
      const weights = compressionEvidenceWeights(delta, row.fits, categoricalDistance)
      const w = row.weight * weights.directional
      const local = row.weight * weights.local
      if (row.fits) { directionalPositive += w; localPositive += local }
      else { directionalNegative += w; localNegative += local }
      if (!row.history) { liveMass += local; continue }
      if (row.history.censored) continue
      rates.push({ value: 1 - row.history.rateRatio, weight: local })
      if (row.history.p5 !== undefined && Number.isFinite(row.history.p5)) {
        qualities.push({ value: row.history.p5 / 100, weight: local })
      }
      if (row.history.probeSecondsPerSampleSecond !== undefined && row.history.probeSecondsPerSampleSecond > 0 &&
        Number.isFinite(row.history.probeSecondsPerSampleSecond)) {
        times.push({ value: Math.log(row.history.probeSecondsPerSampleSecond), weight: local })
      }
    }
    // A purely directional kernel would force the entire probability curve
    // to be monotone even when local measurements contradict that rule.
    // Shrink its extra extrapolation as local live evidence accumulates.
    const directionalStrength = 1 / (1 + liveMass)
    const positive = localPositive + directionalStrength * (directionalPositive - localPositive)
    const negative = localNegative + directionalStrength * (directionalNegative - localNegative)
    return { probability: (1 + positive) / (2 + positive + negative), liveMass,
      size: priorMoments(rates, 1 / Math.sqrt(12)), quality: priorMoments(qualities, 1 / Math.sqrt(12)),
      time: priorMoments(times, 1) }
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
      const prior = safeSearch ? directionalEvidence(point) : undefined
      if (prior && (prior.probability < 0.5 || prior.size && prior.size.mass >= 0.5 && prior.size.mean < 0)) continue
      const value = prior ? prior.probability * finish : gap(point) * finish * sizeEvidenceWeight(point)
      if (value > priority || value === priority && safeSearch && best && point.numeric > best.numeric) {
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
    timed.map(row => Math.log(row.probeMs! / 1000)), posteriorCache.full,
    safeSearch ? (jointQuality ? [-1, 1] : [1]) : undefined)
  const predictQuality = jointQuality ? undefined : yield* fitPosterior(qualityRows.map(row => coordinate(row.point)),
    [quality], qualityRows.map(row => Math.log(row.probeMs! / 1000)), posteriorCache.quality,
    safeSearch ? [-1] : undefined)
  // Cached measurements without comparable timing still establish quality
  // incumbents; timing affects training, not the measured improvement target.
  const incumbent = measured.reduce((best, { point, rankingP5 }) => {
    const score = filtered ? rankingP5 : point.vmafP5
    return score !== undefined && Number.isFinite(score) &&
      point.outputBytes / point.sampledDurationSeconds <= byteRateCap
      ? Math.max(best, Math.min(1, score / 100)) : best
  }, 0)
  const sampleSeconds = timed.reduce((sum, row) => sum + row.point.sampledDurationSeconds, 0) / timed.length
  let best: Coordinate | undefined, bestGain = -1, bestSavings = -1, bestCost = Infinity, bestFinish = 1
  let bestTier = -1, bestFeasibility = -1
  let prediction: OptimStreamProbePrediction | undefined
  for (const candidate of candidates) {
    yield
    const point = coordinate(candidate)
    const channels = predict(point)
    let [q, size, cost] = predictQuality ? [predictQuality(point)[0], ...channels] : channels
    const transfer = safeSearch ? directionalEvidence(point) : undefined
    if (transfer) {
      size = transferDistribution(size, transfer.size, transfer.liveMass)
      if (!filtered) q = transferDistribution(q, transfer.quality, transfer.liveMass)
      const timePrior = transfer.time && { ...transfer.time, mean: transfer.time.mean + Math.log(sampleSeconds) }
      cost = transferDistribution(cost, timePrior, transfer.liveMass)
    }
    const feasible = size.sd < Number.EPSILON ? Number(size.mean >= 0) : normalCdf(size.mean / size.sd)
    const seconds = Math.exp(cost.mean + cost.sd ** 2 / 2)
    // Integrate only through the metric maximum; the surrogate itself is unbounded.
    const available = availableMs(point)
    const logDeadline = Math.log(available / 1000)
    const finish = budget ? survivalWeight(point, available) * (cost.sd < Number.EPSILON
      ? Number(cost.mean <= logDeadline) : normalCdf((logDeadline - cost.mean) / cost.sd)) : 1
    if (!(finish > 0)) continue
    const prior = transfer?.probability
    const sizeEvidence = prior ?? sizeEvidenceWeight(point)
    // Nominal one-sided 95% Gaussian bound, not empirically calibrated.
    const lowerSavings = size.mean - 1.6448536269514722 * size.sd
    if (prior !== undefined && (size.mean < 0 || prior < 0.5)) continue
    const tier = prior !== undefined && lowerSavings >= 0 ? 1 : 0
    const probability = prior === undefined ? feasible : Math.min(feasible, prior)
    const gain = finish * feasible * sizeEvidence * boundedQualityImprovement(incumbent, q.mean, q.sd) / seconds
    const sizeGain = finish * sizeEvidence * (improvementAt(0, size.mean, size.sd) - improvementAt(1, size.mean, size.sd))
    const betterQuality = gain > bestGain || gain === bestGain &&
      (sizeGain > bestSavings || sizeGain === bestSavings &&
        (seconds < bestCost || seconds === bestCost && best !== undefined && gap(point) > gap(best)))
    const discovery = safeSearch && (tier === 0 || incumbent === 0)
    if (tier > bestTier || tier === bestTier && (discovery
      ? probability > bestFeasibility || probability === bestFeasibility && betterQuality
      : betterQuality)) {
      bestTier = tier
      bestFeasibility = probability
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
        ...(prior !== undefined ? { sizeFeasibility: probability,
          sizeUpperBytesPerSecond: Math.max(0, (1 - lowerSavings) * byteRateCap),
          selectionMode: tier === 1 && incumbent > 0 ? 'conservative' : 'feasibility-discovery' } as const : {}),
      } : undefined
    }
  }
  return best ? { point: best.point, gainPerSecond: bestGain, prediction, ...(budget ? {
    completionProbability: bestFinish, expectedProbeMs: bestCost * 1000,
  } : {}) } : undefined
}
