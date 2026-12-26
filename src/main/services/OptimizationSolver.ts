import { frontierContrastGroups, proposeThresholdProbe, selectWarmStart } from '@fluxcommon/optimization'
import {
  getNonDominatedMeasuredCandidates,
  nextCandidateSearch,
  indexCandidateSearch,
  nextOptimStreamProbeAsync,
  candidateEncodingKey,
  candidateFamilyKey,
  selectMeasuredCandidate,
  isComparableOptimStreamObservation,
  measuredBytesPerSecond,
  type CandidateEncodingParameters,
  type MeasuredCandidate,
  type OptimStreamProbeOptions,
} from './MeasuredOptimizationPolicy'
import type { OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'

export const optimizationSolverKinds = ['lexicographic', 'current-adaptive', 'constrained-pareto', 'hierarchical-family', 'size-bracket-linear', 'size-bracket-quadratic', 'hybrid-adaptive-lexicographic'] as const
export type OptimizationSolverKind = typeof optimizationSolverKinds[number]

export interface OptimizationSolverContext {
  readonly catalogue: readonly CandidateEncodingParameters[]
  readonly measurements: readonly MeasuredCandidate[]
  readonly attempted: ReadonlySet<string>
  readonly profile: OptimizationQualityProfile
  readonly maximumOutputBytesPerSecond?: number
  readonly probeOptions?: Omit<OptimStreamProbeOptions, 'maximumOutputBytesPerSecond'>
  /** Immutable grouping owned by one Hybrid decision, never retained across probes. */
  readonly candidateSearchIndex?: ReturnType<typeof indexCandidateSearch>
}

export interface OptimizationSolver {
  readonly kind: OptimizationSolverKind
  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext): Promise<CandidateEncodingParameters | undefined>
  selectFinal(context: OptimizationSolverContext): MeasuredCandidate
}

/** Catalogue membership and attempted-coordinate filtering shared by proposal strategies.
 * Strategy-specific budgets, unsupported evidence and measurement filters remain local. */
function isPendingCoordinate(key: string, context: OptimizationSolverContext): boolean {
  const allowed = context.probeOptions?.candidateKeys
  return !context.attempted.has(key) && !context.probeOptions?.unsupportedKeys?.has(key) && (!allowed || allowed.has(key))
}

function pendingCoordinates(context: OptimizationSolverContext): CandidateEncodingParameters[] {
  return context.catalogue.filter(point => isPendingCoordinate(candidateEncodingKey(point), context))
}

/** All strategies select final outcomes under the same measured-quality contract. */
abstract class MeasuredOptimizationSolver implements OptimizationSolver {
  abstract readonly kind: OptimizationSolverKind
  abstract nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext): Promise<CandidateEncodingParameters | undefined>

  selectFinal(context: OptimizationSolverContext) {
    return selectMeasuredCandidate(context.profile, [...context.measurements], context.maximumOutputBytesPerSecond)
  }
}

/** Common ordered coordinate ranking used by the native and bracket proposals.
 * Only the owned Lexico strategy supplies a frontier nomination. */
async function proposeOrderedCoordinate(signal: AbortSignal | undefined, context: OptimizationSolverContext,
  nominate?: (context: OptimizationSolverContext, candidates: readonly CandidateEncodingParameters[],
    propose: (keys: ReadonlySet<string>) => CandidateEncodingParameters | undefined) => { point?: CandidateEncodingParameters;
      allocation: NonNullable<Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0]['lexicographicAllocation']> }) {
  signal?.throwIfAborted()
  const options = context.probeOptions
  const pending = pendingCoordinates(context)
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

  const propose = (keys: ReadonlySet<string>) =>
    nextCandidateSearch([...context.catalogue], [...context.measurements], context.profile,
      Infinity, undefined, context.attempted, context.maximumOutputBytesPerSecond, keys, context.candidateSearchIndex)[0]
  const contrast = !gpuFirst && !software.length && candidates.length && nominate
    ? nominate(context, candidates, propose) : undefined
  const point = warm?.point ?? contrast?.point ?? propose(eligible)
  options?.onDecision?.({ reason: point ? warm ? 'objective-warm-start' : contrast?.point ? 'objective-improvement' : 'objective-coverage' :
    pending.length && budget ? 'objective-no-time-fit' : 'no-eligible-coordinate',
    point, pending: pending.length, observations: context.measurements.length,
    ...(contrast ? { lexicographicAllocation: { ...contrast.allocation, selectedFamily: point && candidateFamilyKey(point) } } : {}),
    expectedProbeMs: warm ? warm.expectedProbeMs : undefined })
  return point
}

export class LexicographicOptimizationSolver extends MeasuredOptimizationSolver {
  readonly kind = 'lexicographic' as const

  nominateProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    return proposeOrderedCoordinate(signal, context, (state, candidates, propose) => {
      // A measured frontier group needs a first contrast before allocating
      // every remaining probe to breadth. Recompute from live evidence.
      const frontier = getNonDominatedMeasuredCandidates(state.profile, [...state.measurements], state.maximumOutputBytesPerSecond)
      const attemptedFamilies = new Map(state.catalogue.filter(point => state.attempted.has(candidateEncodingKey(point)))
        .map(point => [candidateEncodingKey(point), candidateFamilyKey(point)]))
      const responses = frontier.filter(row => state.attempted.has(candidateEncodingKey(row))).map(row => ({
        group: candidateFamilyKey(row),
        // Timing noise alone cannot earn another refinement. The measured
        // frontier already considers encode effort when comparing outcomes.
        response: JSON.stringify([measuredBytesPerSecond(row), row.vmafP5, row.vmafMean, row.cambiMean]),
      }))
      const chronology = [...state.attempted].flatMap(key => {
        const group = attemptedFamilies.get(key)
        return group === undefined ? [] : [group]
      })
      const families = new Set(candidates.map(candidateFamilyKey))
      const groups = new Set(frontierContrastGroups(responses, chronology, [...families]))
      const counts = new Map<string, number>()
      for (const family of chronology) counts.set(family, (counts.get(family) ?? 0) + 1)
      // Within earned refinement credit, prefer the least-refined family.
      // This preserves discovery and never eliminates a legal coordinate.
      const least = Math.min(...[...groups].map(group => counts.get(group) ?? 0))
      const selected = new Set([...groups].filter(group => (counts.get(group) ?? 0) === least))
      return { point: selected.size ? propose(new Set(candidates.filter(point => selected.has(candidateFamilyKey(point))).map(candidateEncodingKey))) : undefined,
        allocation: { eligibleFamilies: families.size, attemptedFamilies: counts.size, earnedContrastFamilies: groups.size,
          selectedContrastFamilies: selected.size } }
    })
  }

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    const started = performance.now()
    let orderedDecision: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0] | undefined
    const options = context.probeOptions
    const point = await this.nominateProbe(signal, { ...context,
      probeOptions: { ...options, onDecision: decision => { orderedDecision = decision } },
    })
    // Preserve ordered family discovery and earned contrast. Once a size
    // cutoff supplies censored evidence, the shared posterior ranks remaining
    // coordinates within that family without treating the prefix as quality.
    if (point && options?.sizeLowerBounds?.length &&
        !(options.firstProbe ?? context.attempted.size === 0) && !options.reserveSoftwareProbe) {
      const family = candidateFamilyKey(point)
      const candidateKeys = new Set(context.catalogue.filter(candidate =>
        candidateFamilyKey(candidate) === family && isPendingCoordinate(candidateEncodingKey(candidate), context))
        .map(candidateEncodingKey))
      return nextOptimStreamProbeAsync(signal, context.catalogue, context.measurements, context.attempted, {
        ...options, candidateKeys, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond,
        timeBudget: options.timeBudget && { ...options.timeBudget,
          remainingMs: Math.max(0, options.timeBudget.remainingMs - (performance.now() - started)) },
        onDecision: decision => options.onDecision?.({ ...decision,
          lexicographicAllocation: orderedDecision?.lexicographicAllocation }),
      })
    }
    if (orderedDecision) options?.onDecision?.(orderedDecision)
    return point
  }
}

export class CurrentAdaptiveOptimizationSolver extends MeasuredOptimizationSolver {
  readonly kind = 'current-adaptive' as const

  nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    return nextOptimStreamProbeAsync(signal, context.catalogue, context.measurements, context.attempted, {
      ...context.probeOptions, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond,
    })
  }
}

export class ConstrainedParetoOptimizationSolver extends MeasuredOptimizationSolver {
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
      if (!isPendingCoordinate(key, context)) continue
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
}

/** Selects an encoder/GPU/preset arm before optimizing coordinates within it. */
export class HierarchicalFamilyOptimizationSolver extends MeasuredOptimizationSolver {
  readonly kind = 'hierarchical-family' as const

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    signal?.throwIfAborted()
    const pending = pendingCoordinates(context)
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
      const remainingMs = budget && Math.max(0, budget.remainingMs - (performance.now() - started))
      // Once a shared proposal consumes the selection budget, do not dispatch
      // additional family models that cannot produce an eligible probe.
      if (lastDecision?.reason === 'objective-no-time-fit' && remainingMs === 0) break
      const point = await nextOptimStreamProbeAsync(signal, context.catalogue,
        context.measurements, context.attempted, {
          ...context.probeOptions, candidateKeys, maximumOutputBytesPerSecond: context.maximumOutputBytesPerSecond,
          timeBudget: budget && { ...budget, remainingMs: remainingMs! },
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
}

/** Experimental family-local size-boundary proposals. The existing
 * lexicographic strategy retains global candidate ranking and final selection.
 * A bracket never resolves, eliminates or qualifies an unmeasured coordinate. */
export class SizeBracketOptimizationSolver extends MeasuredOptimizationSolver {
  readonly kind: 'size-bracket-linear' | 'size-bracket-quadratic'

  constructor(private readonly interpolation: 'linear' | 'quadratic') {
    super()
    this.kind = interpolation === 'linear' ? 'size-bracket-linear' : 'size-bracket-quadratic'
  }

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext, useFamilyAdaptiveInterpolation = false) {
    signal?.throwIfAborted()
    const cap = context.maximumOutputBytesPerSecond
    const options = context.probeOptions
    if (cap === undefined || !Number.isFinite(cap) || cap <= 0 ||
        (options?.firstProbe ?? context.attempted.size === 0) || options?.reserveSoftwareProbe) {
      return proposeOrderedCoordinate(signal, context)
    }

    const families = new Map<string, CandidateEncodingParameters[]>()
    for (const point of context.catalogue) {
      const family = candidateFamilyKey(point)
      const rows = families.get(family) ?? []
      rows.push(point)
      families.set(family, rows)
    }
    const byKey = new Map<string, MeasuredCandidate | null>()
    for (const row of context.measurements) {
      const key = candidateEncodingKey(row)
      byKey.set(key, byKey.has(key) ? null : row)
    }
    const preferred = new Set<string>()
    for (const rows of families.values()) {
      signal?.throwIfAborted()
      // The actual supported CRF/CQ/QP axes increase compression with
      // increasing control. Reverse each family's grid for pass-to-fail size.
      const grid = rows.sort((a, b) => b.quality - a.quality)
      const pending: number[] = []
      const observations: { index: number; margin: number }[] = []
      for (const [index, point] of grid.entries()) {
        const key = candidateEncodingKey(point)
        const measured = byKey.get(key)
        if (measured && isComparableOptimStreamObservation(measured)) {
          const rate = measuredBytesPerSecond(measured)
          if (Number.isFinite(rate)) observations.push({ index, margin: cap - rate })
        }
        if (!byKey.has(key) && isPendingCoordinate(key, context) &&
            Math.min(options?.timeBudget?.remainingMs ?? Infinity, options?.timeBudget?.candidateMs?.(point) ?? Infinity) > 0) pending.push(index)
      }
      if (!pending.length) continue
      const proposal = observations.length ? proposeThresholdProbe({
        size: grid.length, seed: Math.floor(grid.length / 2), pending, observations,
        interpolation: useFamilyAdaptiveInterpolation && observations.length < 3 ? 'linear' : this.interpolation,
      }) : undefined
      // Closed, contradictory or unavailable brackets return the full pending
      // family to ordinary search. No monotonicity-based exclusions.
      for (const index of proposal && 'index' in proposal ? [proposal.index] : pending)
        preferred.add(candidateEncodingKey(grid[index]))
    }
    if (!preferred.size) return proposeOrderedCoordinate(signal, context)
    return proposeOrderedCoordinate(signal, { ...context, probeOptions: { ...options, candidateKeys: preferred } })
  }
}

/** Compose cheap lexicographic/bracket nominations with the shared adaptive
 * posterior. Nominations are optional additional lookahead actions, never
 * evidence or global exclusions. Keep initial hardware/warm-start coverage
 * and calibrated stopping entirely in the existing adaptive authority. */
export class HybridAdaptiveLexicographicSolver extends MeasuredOptimizationSolver {
  readonly kind = 'hybrid-adaptive-lexicographic' as const
  private readonly adaptive = new CurrentAdaptiveOptimizationSolver()
  private readonly lexicographic = new LexicographicOptimizationSolver()

  async nextProbe(signal: AbortSignal | undefined, context: OptimizationSolverContext) {
    signal?.throwIfAborted()
    const options = context.probeOptions
    const policy = options?.feasibilityPolicy
    // This is Hybrid's objective contract, not a configurable feature flag.
    const feasibilityPolicy = policy?.economics && !policy.calibration ? {
      ...policy, economics: { ...policy.economics, terminalObjectives: ['savings', 'p5', 'mean', 'banding', 'encode-effort'] as const },
    } : policy
    if ((options?.firstProbe ?? context.attempted.size === 0) || options?.reserveSoftwareProbe ||
        policy?.calibration || !context.measurements.length) {
      return this.adaptive.nextProbe(signal, { ...context, probeOptions: { ...options, feasibilityPolicy } })
    }
    const started = performance.now()
    context = { ...context, candidateSearchIndex: indexCandidateSearch(context.catalogue, context.measurements) }
    const budget = () => options?.timeBudget && {
      ...options.timeBudget, remainingMs: Math.max(0, options.timeBudget.remainingMs - (performance.now() - started)),
    }
    type Decision = Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0]
    const nominationReceipts: NonNullable<Decision['hybridNominations']> = []
    const nominations = new Set<string>()
    const nominate = async (strategy: NonNullable<Decision['hybridNominations']>[number]['strategy'],
      propose: (context: OptimizationSolverContext) => Promise<CandidateEncodingParameters | undefined>) => {
      signal?.throwIfAborted()
      if (budget()?.remainingMs === 0) return
      const began = performance.now()
      let decision: Decision | undefined
      const point = await propose({ ...context, probeOptions: { ...options, timeBudget: budget(),
        onDecision: value => { decision = value } } })
      if (point && isPendingCoordinate(candidateEncodingKey(point), context)) nominations.add(candidateEncodingKey(point))
      nominationReceipts.push({ strategy, point, wallMs: performance.now() - began,
        reason: decision?.reason, allocation: decision?.lexicographicAllocation })
    }
    const publish = (decision: Decision) => options?.onDecision?.({ ...decision, hybridNominations: nominationReceipts })
    // The shared Bayesian lookahead already models the size boundary. Running
    // the bracket solver here as a second nomination duplicated catalogue
    // fitting and consumed search budget without adding independent evidence.
    // Lexico remains the single advisory nomination. It never restricts the
    // domain, and the adaptive pass still evaluates every legal coordinate.
    await nominate('lexicographic', context => this.lexicographic.nominateProbe(signal, context))
    // Hierarchical economic search evaluates the full domain and incorporates
    // the nomination in its existing Bayesian lookahead. Never reinterpret a
    // restricted stop.
    if (nominations.size && !policy) {
      let decision: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0] | undefined
      const point = await this.adaptive.nextProbe(signal, {
        ...context, probeOptions: { ...options, timeBudget: budget(), candidateKeys: nominations,
          onDecision: value => { decision = value } },
      })
      if (point) {
        if (decision) publish(decision)
        return point
      }
    }
    return this.adaptive.nextProbe(signal, { ...context,
      probeOptions: { ...options, feasibilityPolicy, timeBudget: budget(), acquisitionNominations: nominations, onDecision: publish },
    })
  }
}

export function createOptimizationSolver(kind: OptimizationSolverKind): OptimizationSolver {
  switch (kind) {
    case 'lexicographic': return new LexicographicOptimizationSolver()
    case 'current-adaptive': return new CurrentAdaptiveOptimizationSolver()
    case 'constrained-pareto': return new ConstrainedParetoOptimizationSolver()
    case 'hierarchical-family': return new HierarchicalFamilyOptimizationSolver()
    case 'size-bracket-linear': return new SizeBracketOptimizationSolver('linear')
    case 'size-bracket-quadratic': return new SizeBracketOptimizationSolver('quadratic')
    case 'hybrid-adaptive-lexicographic': return new HybridAdaptiveLexicographicSolver()
  }
}
