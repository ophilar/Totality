import { decideOptimizationStopping as decideSharedStopping, type OptimizationStoppingInput as SharedStoppingInput, type OptimizationStoppingDecision } from '@fluxcommon/optimization'
export { isOptimizationSearchComplete, dispatchBudgetBlock as optimStreamDispatchBudgetBlock } from '@fluxcommon/optimization'
export type { OptimizationStoppingDecision, OptimizationStoppingReason } from '@fluxcommon/optimization'

/** The media adapter expresses economic gain and evaluation cost in bytes. */
export type OptimizationStoppingInput = Omit<SharedStoppingInput, 'economicStop'> & {
  economicStop?: { optimisticAdditionalBytes: number; minimumEstimatedProbeCostBytes: number }
}

/** Distinguish a provisional search miss from a measured acceptance failure. */
export class MeasuredSearchIncompleteError extends Error {
  constructor(public readonly stopping: OptimizationStoppingDecision, cause: Error) {
    super(`Search incomplete (${stopping.reason}): no qualifying candidate was observed. ${cause.message}`, { cause })
    this.name = 'MeasuredSearchIncompleteError'
  }
}

export function decideOptimizationStopping(input: OptimizationStoppingInput): OptimizationStoppingDecision {
  const { economicStop, ...rest } = input
  return decideSharedStopping({
    ...rest,
    economicStop: economicStop && {
      optimisticAdditionalUtility: economicStop.optimisticAdditionalBytes,
      minimumEstimatedProbeCost: economicStop.minimumEstimatedProbeCostBytes,
    },
  })
}
