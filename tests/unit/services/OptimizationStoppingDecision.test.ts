import { describe, expect, it } from 'vitest'
import { createOptimizationEngine } from '@main/services/OptimizationEngine'
import { decideOptimizationStopping, isOptimizationSearchComplete, optimStreamDispatchBudgetBlock } from '@main/services/OptimizationStoppingDecision'
import { isOptimizationSearchComplete as isCliSearchComplete } from '@main/services/MeasuredOptimizationPolicy'

describe('decideOptimizationStopping', () => {
  it('reports current engine state through the shared stopping authority', () => {
    const engine = createOptimizationEngine(Infinity)
    expect(engine.stoppingEvidence(10, 4, false).reason).toBe('unresolved-measurements')
    expect(engine.stoppingEvidence(10, 10, false).reason).toBe('catalogue-exhausted')
    expect(engine.stoppingEvidence(10, 4, true).reason).toBe('operational-budget')
    expect(engine.checkDispatch(0)).toBe('deadline')
    expect(engine.stoppingEvidence(10, 4, false).reason).toBe('no-probe-fits-remaining-budget')
    expect(isOptimizationSearchComplete(engine.stoppingEvidence(10, 4, false))).toBe(false)
  })

  it('rechecks dispatch budget using fresh wall time and preserves unknown-cost exploration', () => {
    expect(optimStreamDispatchBudgetBlock(579, 53173)).toBe('predicted-no-fit')
    expect(optimStreamDispatchBudgetBlock(579, 579)).toBeUndefined()
    expect(optimStreamDispatchBudgetBlock(579)).toBeUndefined()
    expect(optimStreamDispatchBudgetBlock(0)).toBe('deadline')
  })
  it('does not claim convergence from an unresolved catalogue', () => {
    expect(decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false }))
      .toEqual({ shouldStop: false, reason: 'unresolved-measurements', optimalityCertified: false, certification: 'not-available' })
  })

  it('distinguishes an exhausted catalogue from an optimum certificate', () => {
    expect(decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 10, searchTimedOut: false, noProbeFitsRemainingBudget: false }))
      .toEqual({ shouldStop: true, reason: 'catalogue-exhausted', optimalityCertified: false, certification: 'catalogue-only' })
  })

  it('reports budget termination as operational, not optimal', () => {
    expect(decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: true, noProbeFitsRemainingBudget: false }))
      .toEqual({ shouldStop: true, reason: 'operational-budget', optimalityCertified: false, certification: 'operational-only' })
  })

  it('reports estimated economic stopping separately from convergence', () => {
    const input = { catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false }
    const result = decideOptimizationStopping({ ...input,
      economicStop: { optimisticAdditionalBytes: 100, minimumEstimatedProbeCostBytes: 100 } })
    expect(result).toEqual({ shouldStop: true, reason: 'estimated-economic-stop', optimalityCertified: false, certification: 'operational-only' })
    expect(isOptimizationSearchComplete(result)).toBe(false)
    expect(decideOptimizationStopping({ ...input,
      economicStop: { optimisticAdditionalBytes: 101, minimumEstimatedProbeCostBytes: 100 } }).shouldStop).toBe(false)
  })

  it('allows near-optimal termination only with a calibrated bound', () => {
    expect(decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false, calibratedOptimalityGapUpperBound: 0.02, optimalityGapTolerance: 0.05 }))
      .toEqual({ shouldStop: true, reason: 'near-optimal-certified', optimalityCertified: true, certification: 'calibrated-bound' })
  })

  it('rejects invalid catalogue counts', () => {
    expect(() => decideOptimizationStopping({ catalogueSize: 2, resolvedCount: 3, searchTimedOut: false, noProbeFitsRemainingBudget: false })).toThrow()
  })

  it('uses one completion interpretation for both clients', () => {
    const completedCatalogue = decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 10, searchTimedOut: false, noProbeFitsRemainingBudget: false })
    const certifiedGap = decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false,
      calibratedOptimalityGapUpperBound: 0.02, optimalityGapTolerance: 0.05 })
    const unresolved = decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false })
    const budgetReached = decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: true, noProbeFitsRemainingBudget: false })
    const noProbeFits = decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: true })

    expect([completedCatalogue.reason, certifiedGap.reason]).toEqual(['catalogue-exhausted', 'near-optimal-certified'])
    expect([completedCatalogue, certifiedGap].map(isOptimizationSearchComplete)).toEqual([true, true])
    expect([completedCatalogue, certifiedGap].map(isCliSearchComplete)).toEqual([true, true])
    expect([unresolved, budgetReached, noProbeFits].map(isOptimizationSearchComplete)).toEqual([false, false, false])
    expect([unresolved, budgetReached, noProbeFits].map(isCliSearchComplete)).toEqual([false, false, false])
  })
})
