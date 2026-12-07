import { describe, expect, it } from 'vitest'
import { decideOptimizationStopping, optimStreamDispatchBudgetBlock } from '@main/services/OptimizationStoppingDecision'

describe('decideOptimizationStopping', () => {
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

  it('allows near-optimal termination only with a calibrated bound', () => {
    expect(decideOptimizationStopping({ catalogueSize: 10, resolvedCount: 4, searchTimedOut: false, noProbeFitsRemainingBudget: false, calibratedOptimalityGapUpperBound: 0.02, optimalityGapTolerance: 0.05 }))
      .toEqual({ shouldStop: true, reason: 'near-optimal-certified', optimalityCertified: true, certification: 'calibrated-bound' })
  })

  it('rejects invalid catalogue counts', () => {
    expect(() => decideOptimizationStopping({ catalogueSize: 2, resolvedCount: 3, searchTimedOut: false, noProbeFitsRemainingBudget: false })).toThrow()
  })
})
