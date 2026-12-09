/**
 * Honest stopping state for OptimStream.
 *
 * A finite catalogue can be exhausted, and an operational budget can expire,
 * but neither is evidence of a global optimum.  A near-optimal stop is only
 * permitted when a caller supplies a calibrated, upper bound on the remaining
 * optimality gap.  In particular, observed plateaus are not certificates.
 */
export type OptimizationStoppingReason =
  | 'catalogue-exhausted'
  | 'operational-budget'
  | 'no-probe-fits-remaining-budget'
  | 'no-predicted-feasible-coordinate'
  | 'estimated-economic-stop'
  | 'unresolved-measurements'
  | 'near-optimal-certified'

export interface OptimizationStoppingInput {
  catalogueSize: number
  resolvedCount: number
  searchTimedOut: boolean
  noProbeFitsRemainingBudget: boolean
  noPredictedFeasibleCoordinate?: boolean
  economicStop?: { optimisticAdditionalBytes: number; minimumEstimatedProbeCostBytes: number }
  /** A calibrated upper confidence bound for the remaining gap, if available. */
  calibratedOptimalityGapUpperBound?: number
  /** Maximum acceptable gap in the same objective units as the bound. */
  optimalityGapTolerance?: number
}

export interface OptimizationStoppingDecision {
  shouldStop: boolean
  reason: OptimizationStoppingReason
  optimalityCertified: boolean
  /** Explicitly explains why no convergence claim was made. */
  certification: 'calibrated-bound' | 'catalogue-only' | 'operational-only' | 'not-available'
}

/** A stopped search is complete only when its catalogue was exhausted or a calibrated gap bound was met. */
export function isOptimizationSearchComplete(decision: OptimizationStoppingDecision): boolean {
  return decision.reason === 'catalogue-exhausted' || decision.reason === 'near-optimal-certified'
}

/** Distinguish a provisional search miss from a measured acceptance failure. */
export class MeasuredSearchIncompleteError extends Error {
  constructor(public readonly stopping: OptimizationStoppingDecision, cause: Error) {
    super(`Search incomplete (${stopping.reason}): no qualifying candidate was observed. ${cause.message}`, { cause })
    this.name = 'MeasuredSearchIncompleteError'
  }
}

export function decideOptimizationStopping(input: OptimizationStoppingInput): OptimizationStoppingDecision {
  if (!Number.isInteger(input.catalogueSize) || input.catalogueSize < 0) {
    throw new Error('catalogueSize must be a non-negative integer')
  }
  if (!Number.isInteger(input.resolvedCount) || input.resolvedCount < 0 || input.resolvedCount > input.catalogueSize) {
    throw new Error('resolvedCount must be an integer within the catalogue')
  }
  const bound = input.calibratedOptimalityGapUpperBound
  const tolerance = input.optimalityGapTolerance
  const hasCalibratedBound = Number.isFinite(bound) && bound! >= 0 && Number.isFinite(tolerance) && tolerance! >= 0
  if (hasCalibratedBound && bound! <= tolerance!) {
    return { shouldStop: true, reason: 'near-optimal-certified', optimalityCertified: true, certification: 'calibrated-bound' }
  }
  if (input.searchTimedOut) {
    return { shouldStop: true, reason: 'operational-budget', optimalityCertified: false, certification: 'operational-only' }
  }
  if (input.noProbeFitsRemainingBudget) {
    return { shouldStop: true, reason: 'no-probe-fits-remaining-budget', optimalityCertified: false, certification: 'operational-only' }
  }
  if (input.economicStop && input.resolvedCount < input.catalogueSize &&
      Number.isFinite(input.economicStop.optimisticAdditionalBytes) && input.economicStop.optimisticAdditionalBytes >= 0 &&
      Number.isFinite(input.economicStop.minimumEstimatedProbeCostBytes) && input.economicStop.minimumEstimatedProbeCostBytes > 0 &&
      input.economicStop.optimisticAdditionalBytes <= input.economicStop.minimumEstimatedProbeCostBytes) {
    return { shouldStop: true, reason: 'estimated-economic-stop', optimalityCertified: false, certification: 'operational-only' }
  }
  if (input.noPredictedFeasibleCoordinate && input.resolvedCount < input.catalogueSize) {
    return { shouldStop: true, reason: 'no-predicted-feasible-coordinate', optimalityCertified: false, certification: 'not-available' }
  }
  if (input.resolvedCount === input.catalogueSize) {
    return { shouldStop: true, reason: 'catalogue-exhausted', optimalityCertified: false, certification: 'catalogue-only' }
  }
  return { shouldStop: false, reason: 'unresolved-measurements', optimalityCertified: false, certification: 'not-available' }
}
/** An operational check, never a guarantee of runtime or search optimality. */
export function optimStreamDispatchBudgetBlock(remainingMs: number, expectedProbeMs?: number):
  'deadline' | 'predicted-no-fit' | undefined {
  if (remainingMs <= 0) return 'deadline'
  if (expectedProbeMs !== undefined && Number.isFinite(expectedProbeMs) && expectedProbeMs > remainingMs) {
    return 'predicted-no-fit'
  }
}
