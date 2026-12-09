import { selectWarmStart } from '@fluxcommon/optimization'
import {
  getNonDominatedMeasuredCandidates,
  nextCandidateSearch,
  nextOptimStreamProbeAsync,
  candidateEncodingKey,
  candidateFamilyKey,
  selectMeasuredCandidate,
  type CandidateEncodingParameters,
  type MeasuredCandidate,
  type OptimStreamProbeOptions,
} from './MeasuredOptimizationPolicy'
import type { OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'

export const optimizationSolverKinds = ['lexicographic', 'current-adaptive', 'constrained-pareto', 'hierarchical-family'] as const
export type OptimizationSolverKind = typeof optimizationSolverKinds[number]

export interface OptimizationSolverContext {
  readonly catalogue: readonly CandidateEncodingParameters[]
  readonly measurements: readonly MeasuredCandidate[]
  readonly attempted: ReadonlySet<string>
  readonly profile: OptimizationQualityProfile
  readonly maximumOutputBytesPerSecond?: number
  readonly probeOptions?: Omit<OptimStreamProbeOptions, 'maximumOutputBytesPerSecond'>
}

export interface OptimizationSolver {
  readonly kind: OptimizationSolverKind
  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext): Promise<CandidateEncodingParameters | undefined>
  selectFinal(context: OptimizationSolverContext): MeasuredCandidate
}

export class LexicographicOptimizationSolver implements OptimizationSolver {
  readonly kind = 'lexicographic' as const

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    signal?.throwIfAborted()
    const options = context.probeOptions
    const pending = context.catalogue.filter(point => !context.attempted.has(candidateEncodingKey(point)) &&
      (!options?.candidateKeys || options.candidateKeys.has(candidateEncodingKey(point))))
    const budget = options?.timeBudget
    const allowed = pending.filter(point => Math.min(budget?.remainingMs ?? Infinity, budget?.candidateMs?.(point) ?? Infinity) > 0)
    const gpuFirst = (options?.firstProbe ?? context.attempted.size === 0) && pending.some(point => point.gpuId !== undefined)
    const choices = gpuFirst ? allowed.filter(point => point.gpuId !== undefined) : allowed
    const software = options?.reserveSoftwareProbe && !gpuFirst &&
      context.measurements.some(point => point.gpuId !== undefined) &&
      !context.measurements.some(point => point.gpuId === undefined)
      ? choices.filter(point => point.gpuId === undefined) : []
    const candidates = software.length ? software : choices
    const eligible = new Set(candidates.map(candidateEncodingKey))
    const warm = gpuFirst && options?.warmStarts ? selectWarmStart(options.warmStarts,
      new Map(candidates.map(point => [candidateEncodingKey(point), point])),
      point => Math.min(budget?.remainingMs ?? Infinity, budget?.candidateMs?.(point) ?? Infinity), () => true) : undefined
    const point = warm ? warm.point :
      nextCandidateSearch([...context.catalogue], [...context.measurements], context.profile,
        Infinity, undefined, context.attempted, context.maximumOutputBytesPerSecond, eligible)[0]
    options?.onDecision?.({ reason: point ? warm ? 'objective-warm-start' : 'objective-coverage' :
      pending.length && budget ? 'objective-no-time-fit' : 'no-eligible-coordinate',
      point, pending: pending.length, observations: context.measurements.length,
      expectedProbeMs: warm ? warm.expectedProbeMs : undefined })
    return point
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

export class CurrentAdaptiveOptimizationSolver implements OptimizationSolver {
  readonly kind = 'current-adaptive' as const

  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    return nextOptimStreamProbeAsync(signal, context.catalogue, context.measurements, context.attempted, {
      ...context.probeOptions, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond,
    })
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

export class ConstrainedParetoOptimizationSolver implements OptimizationSolver {
  readonly kind = 'constrained-pareto' as const

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    signal?.throwIfAborted()
    const options = { ...context.probeOptions, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond }
    const propose = (probeOptions: OptimStreamProbeOptions) =>
      nextOptimStreamProbeAsync(signal, context.catalogue, context.measurements, context.attempted, probeOptions)
    const frontier = getNonDominatedMeasuredCandidates(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
    if (!frontier.length || options.reserveSoftwareProbe || options.firstProbe) return propose(options)
    const frontierFamilies = new Set(frontier.map(candidateFamilyKey))
    // Prefer promising families, but never discard unresolved coordinates based on
    // a measured frontier. Keep all measurements and coordinate ranges in the model.
    const preferred = new Set<string>()
    const remaining = new Set<string>()
    for (const candidate of context.catalogue) {
      const key = candidateEncodingKey(candidate)
      if (context.attempted.has(key) || options.candidateKeys && !options.candidateKeys.has(key)) continue
      const group = candidate.gpuId !== undefined || frontierFamilies.has(candidateFamilyKey(candidate)) ? preferred : remaining
      group.add(key)
    }
    if (!preferred.size || !remaining.size) return propose(options)
    const startedAt = performance.now()
    let decision: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0] | undefined
    const point = await propose({ ...options, candidateKeys: preferred, onDecision: value => { decision = value } })
    if (point) {
      if (decision) options.onDecision?.(decision)
      return point
    }
    const budget = options.timeBudget
    return propose({ ...options, candidateKeys: remaining,
      timeBudget: budget && { ...budget, remainingMs: Math.max(0, budget.remainingMs - (performance.now() - startedAt)) },
    })
  }

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

/** Selects an encoder/GPU/preset arm before optimizing coordinates within it. */
export class HierarchicalFamilyOptimizationSolver implements OptimizationSolver {
  readonly kind = 'hierarchical-family' as const

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    signal?.throwIfAborted()
    const pending = context.catalogue.filter(candidate => !context.attempted.has(candidateEncodingKey(candidate)) &&
      (!context.probeOptions?.candidateKeys || context.probeOptions.candidateKeys.has(candidateEncodingKey(candidate))))
    const hardwareFirst = (context.probeOptions?.firstProbe ?? context.attempted.size === 0) &&
      pending.some(candidate => candidate.gpuId !== undefined)
    const groups = new Map<string, Set<string>>()
    const counts = new Map<string, number>()
    for (const candidate of context.catalogue) if (context.attempted.has(candidateEncodingKey(candidate))) {
      const family = candidateFamilyKey(candidate)
      counts.set(family, (counts.get(family) ?? 0) + 1)
    }
    for (const candidate of pending) {
      if (hardwareFirst && candidate.gpuId === undefined) continue
      const key = candidateFamilyKey(candidate)
      const keys = groups.get(key) ?? new Set<string>()
      keys.add(candidateEncodingKey(candidate))
      groups.set(key, keys)
    }
    // Give the least-explored family the next opportunity. The shared objective
    // still chooses the coordinate using evidence from the entire catalogue.
    const families = [...groups].sort(([a], [b]) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0))
    // Preserve the full coordinate domain and evidence. A failed family must not stop the whole search.
    let lastDecision: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0] | undefined
    const started = performance.now()
    for (const [, candidateKeys] of families) {
      const budget = context.probeOptions?.timeBudget
      const point = await nextOptimStreamProbeAsync(signal, context.catalogue,
        context.measurements, context.attempted, {
          ...context.probeOptions, candidateKeys, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond,
          timeBudget: budget && { ...budget, remainingMs: Math.max(0, budget.remainingMs - (performance.now() - started)) },
          onDecision: decision => { lastDecision = decision },
        })
      if (point) {
        if (lastDecision) context.probeOptions?.onDecision?.(lastDecision)
        return point
      }
    }
    if (lastDecision) context.probeOptions?.onDecision?.(lastDecision)
    return undefined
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
