import {
  getNonDominatedMeasuredCandidates,
  nextCandidateSearch,
  nextOptimStreamProbeAsync,
  candidateEncodingKey,
  selectMeasuredCandidate,
  type CandidateEncodingParameters,
  type MeasuredCandidate,
  type OptimStreamProbeOptions,
} from './MeasuredOptimizationPolicy'
import type { OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'
import { optimStreamDispatchBudgetBlock } from './OptimizationStoppingDecision'

export type OptimizationSolverKind = 'lexicographic' | 'current-adaptive' | 'constrained-pareto' | 'hierarchical-family'

const optimizationFamilyKey = (candidate: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId' | 'preset'>) =>
  JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset])

export interface OptimizationSolverContext {
  readonly catalogue: readonly CandidateEncodingParameters[]
  readonly measurements: readonly MeasuredCandidate[]
  readonly attempted: ReadonlySet<string>
  readonly profile: OptimizationQualityProfile
  readonly maximumOutputBytesPerSecond?: number
  readonly probeOptions?: OptimStreamProbeOptions
}

export interface OptimizationSolver {
  readonly kind: OptimizationSolverKind
  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext): Promise<CandidateEncodingParameters | undefined>
  selectFinal(context: OptimizationSolverContext): MeasuredCandidate
}

export class LexicographicOptimizationSolver implements OptimizationSolver {
  readonly kind = 'lexicographic' as const

  async nextProbe(_signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    return nextCandidateSearch([...context.catalogue], [...context.measurements], context.profile)
      .find(candidate => !context.attempted.has(candidateEncodingKey(candidate)))
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

export class CurrentAdaptiveOptimizationSolver implements OptimizationSolver {
  readonly kind = 'current-adaptive' as const

  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    return nextOptimStreamProbeAsync(signal, context.catalogue, context.measurements, context.attempted, context.probeOptions)
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

export class ConstrainedParetoOptimizationSolver implements OptimizationSolver {
  readonly kind = 'constrained-pareto' as const

  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    const frontier = getNonDominatedMeasuredCandidates(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
    const frontierFamilies = new Set(frontier.map(candidate => JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset])))
    const constrainedCatalogue = context.catalogue.filter(candidate =>
      frontierFamilies.size === 0 || frontierFamilies.has(JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset])) || candidate.gpuId !== undefined)
    return nextOptimStreamProbeAsync(signal, constrainedCatalogue, context.measurements, context.attempted, context.probeOptions)
  }

  selectFinal(context: OptimizationSolverContext) {
    const frontier = getNonDominatedMeasuredCandidates(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
    if (!frontier.length) return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
    return frontier[0]
  }
}

/** Selects an encoder/GPU/preset arm before optimizing coordinates within it. */
export class HierarchicalFamilyOptimizationSolver implements OptimizationSolver {
  readonly kind = 'hierarchical-family' as const

  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    const pending = context.catalogue.filter(candidate => !context.attempted.has(candidateEncodingKey(candidate)))
    const measurementsByFamily = new Map<string, MeasuredCandidate[]>()
    for (const measurement of context.measurements) {
      const key = optimizationFamilyKey(measurement)
      const family = measurementsByFamily.get(key) ?? []
      family.push(measurement)
      measurementsByFamily.set(key, family)
    }
    const families = [...new Set(pending.map(optimizationFamilyKey))]
      .map(key => {
        const evidence = measurementsByFamily.get(key) ?? []
        const points = pending.filter(candidate => optimizationFamilyKey(candidate) === key)
        const bestMean = evidence.reduce((best, point) => Math.max(best, point.vmafMean), 0)
        const uncertainty = 1 / (1 + evidence.length)
        return { key, points, priority: uncertainty * (1 + bestMean / 100) }
      })
      .sort((left, right) => right.priority - left.priority || left.key.localeCompare(right.key))
    const family = families[0]
    if (!family) return Promise.resolve(undefined)
    return nextOptimStreamProbeAsync(signal, family.points, context.measurements, context.attempted, context.probeOptions)
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

export function createOptimizationSolver(kind: OptimizationSolverKind): OptimizationSolver {
  switch (kind) {
    case 'lexicographic': return new LexicographicOptimizationSolver()
    case 'current-adaptive': return new CurrentAdaptiveOptimizationSolver()
    case 'constrained-pareto': return new ConstrainedParetoOptimizationSolver()
    case 'hierarchical-family': return new HierarchicalFamilyOptimizationSolver()
  }
}

/** One adaptive proposal and dispatch-budget authority for live optimization. */
export function createAdaptiveOptimizationSearch(deadline: number) {
  const solver = createOptimizationSolver('current-adaptive')
  let noProbeFits = false
  let dispatchEstimateMs: number | undefined
  return {
    get noProbeFits() { return noProbeFits },
    get dispatchEstimateMs() { return dispatchEstimateMs },
    async nextRound(
      signal: AbortSignal | undefined,
      context: OptimizationSolverContext,
      explicitFirstProbe?: CandidateEncodingParameters,
    ): Promise<CandidateEncodingParameters[]> {
      if (noProbeFits) return []
      if (explicitFirstProbe && !context.attempted.size) return [explicitFirstProbe]
      const point = await solver.nextProbe(signal, {
        ...context,
        probeOptions: {
          ...context.probeOptions,
          timeBudget: { remainingMs: Math.max(0, deadline - performance.now()) },
          onDecision: decision => {
            noProbeFits = decision.reason === 'objective-no-time-fit'
            dispatchEstimateMs = decision.prediction?.probeWallMs ?? decision.expectedProbeMs
            context.probeOptions?.onDecision?.(decision)
          },
        },
      })
      return point ? [point] : []
    },
    checkDispatch(remainingMs: number) {
      const reason = optimStreamDispatchBudgetBlock(remainingMs, dispatchEstimateMs)
      if (reason) noProbeFits = true
      return reason
    },
  }
}
