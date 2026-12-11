import { describe, expect, it } from 'vitest'
import { createOptimizationSolver, optimizationSolverKinds } from '@main/services/OptimizationSolver'
import { candidateEncodingKey, selectMeasuredCandidate, type MeasuredCandidate } from '@main/services/MeasuredOptimizationPolicy'

const catalogue = Array.from({ length: 11 }, (_, i) => ({ encoder: 'x265', preset: 'medium', quality: 20 + i }))
const observation = (quality: number, outputBytes: number): MeasuredCandidate => ({
  ...catalogue.find(point => point.quality === quality)!, outputBytes, sampledDurationSeconds: 1,
  encodingDurationMs: 100, vmafMean: 97, vmafP5: 96, cambiMean: 1, incompleteMeasurement: false,
})
const context = (measurements: MeasuredCandidate[]) => ({
  catalogue, measurements, attempted: new Set(measurements.map(candidateEncodingKey)),
  profile: 'balanced' as const, maximumOutputBytesPerSecond: 100,
})

describe('experimental size boundary solvers', () => {
  it('proposes a legal in-bracket point using exact same-family size evidence', async () => {
    const state = context([observation(30, 90), observation(20, 110)])
    for (const kind of ['size-bracket-linear', 'size-bracket-quadratic'] as const) {
      const solver = createOptimizationSolver(kind)
      expect(await solver.nextProbe(undefined, state)).toEqual(catalogue[5])
      expect(solver.selectFinal(state)).toEqual(state.measurements[0])
    }
  })

  it('does not eliminate pending points when the observed bracket contradicts the model or closes', async () => {
    const solver = createOptimizationSolver('size-bracket-quadratic')
    for (const rows of [
      [observation(30, 110), observation(20, 90)],
      [observation(26, 90), observation(25, 110)],
    ]) {
      const state = context(rows)
      const point = await solver.nextProbe(undefined, state)
      expect(point).toBeDefined()
      expect(state.attempted.has(candidateEncodingKey(point!))).toBe(false)
    }
  })

  it('never proposes excluded or already attempted coordinates', async () => {
    const state = context([observation(30, 90), observation(20, 110)])
    const only = catalogue[3]
    const point = await createOptimizationSolver('size-bracket-quadratic').nextProbe(undefined, {
      ...state, probeOptions: { candidateKeys: new Set([candidateEncodingKey(only)]) },
    })
    expect(point).toEqual(only)
  })
})


describe('shared measured solver contract', () => {
  it.each(optimizationSolverKinds)('%s applies the common final selection contract', kind => {
    const state = context([observation(30, 90), observation(20, 110), observation(27, 95)])
    expect(createOptimizationSolver(kind).selectFinal(state)).toEqual(
      selectMeasuredCandidate(state.profile, state.measurements, state.maximumOutputBytesPerSecond))
  })

  it.each(['lexicographic', 'hierarchical-family', 'constrained-pareto', 'size-bracket-linear', 'size-bracket-quadratic', 'hybrid-adaptive-lexicographic'] as const)(
    '%s respects the candidate subset and attempted coordinates', async kind => {
      const state = context([observation(30, 90), observation(20, 110)])
      const only = catalogue[5]
      const restricted = { ...state, probeOptions: {
        candidateKeys: new Set([candidateEncodingKey(only), candidateEncodingKey(state.measurements[0])]),
      } }
      const point = await createOptimizationSolver(kind).nextProbe(undefined, restricted)
      // A strategy may abstain; any proposal must be an unattempted member of the subset.
      if (point) expect(point).toEqual(only)
    })
})

it('reports exhausted hierarchical selection as a deadline rather than a family result', async () => {
  const state = context([])
  const decisions: string[] = []
  const point = await createOptimizationSolver('hierarchical-family').nextProbe(undefined, {
    ...state, catalogue: [...state.catalogue, ...state.catalogue.map(row => ({ ...row, preset: 'slow' }))],
    probeOptions: { timeBudget: { remainingMs: 0 }, onDecision: decision => decisions.push(decision.reason) },
  })
  expect(point).toBeUndefined()
  expect(decisions).toEqual(['objective-no-time-fit'])
})

describe('hybrid adaptive lexicographic search', () => {
  it('reuses existing bracket proposals and excludes unsupported coordinates', async () => {
    const state = context([observation(30, 90), observation(20, 110)])
    const blocked = candidateEncodingKey(catalogue[5])
    const solver = createOptimizationSolver('hybrid-adaptive-lexicographic')
    const point = await solver.nextProbe(undefined, {
      ...state, probeOptions: { unsupportedKeys: new Set([blocked]) },
    })
    expect(point).toBeDefined()
    expect(candidateEncodingKey(point!)).not.toBe(blocked)
    expect(state.attempted.has(candidateEncodingKey(point!))).toBe(false)
    expect(solver.selectFinal(state)).toEqual(selectMeasuredCandidate(state.profile, state.measurements, state.maximumOutputBytesPerSecond))
  })
})

describe('experimental measured frontier contrast', () => {
  it('interleaves refinement with coverage while preserving the baseline and final selection', async () => {
    const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
    const state = { ...context([observation(25, 90)]), catalogue: [...catalogue, ...slow] }
    const baseline = createOptimizationSolver('lexicographic')
    const experimental = createOptimizationSolver('lexicographic', true)
    const first = await baseline.nextProbe(undefined, state)
    const next = await experimental.nextProbe(undefined, state)
    expect(first?.preset).toBe('slow')
    expect(next?.preset).toBe('medium')
    expect(state.attempted.has(candidateEncodingKey(next!))).toBe(false)
    expect(experimental.selectFinal(state)).toEqual(baseline.selectFinal(state))
    const updated = { ...state, attempted: new Set([...state.attempted, candidateEncodingKey(next!)]) }
    expect(await experimental.nextProbe(undefined, updated)).toEqual(await baseline.nextProbe(undefined, updated))
  })

  it('respects exclusions and retains first-probe behavior', async () => {
    const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
    const state = { ...context([observation(25, 90)]), catalogue: [...catalogue, ...slow],
      probeOptions: { candidateKeys: new Set(slow.map(candidateEncodingKey)) } }
    const baseline = createOptimizationSolver('lexicographic')
    const experimental = createOptimizationSolver('lexicographic', true)
    expect(await experimental.nextProbe(undefined, state)).toEqual(await baseline.nextProbe(undefined, state))
    const empty = context([])
    expect(await experimental.nextProbe(undefined, empty)).toEqual(await baseline.nextProbe(undefined, empty))
    expect(() => createOptimizationSolver('size-bracket-linear', true)).toThrow(/Lexico and Hybrid/)
  })
})

it('preserves the reserved software proposal and Hybrid legal-coordinate contract', async () => {
  const gpu = catalogue.map(point => ({ ...point, encoder: 'nvenc_h265', gpuId: 'gpu' }))
  const row = { ...observation(25, 90), ...gpu[5] }
  const state = { ...context([row]), catalogue: [...gpu, ...catalogue], probeOptions: { reserveSoftwareProbe: true } }
  for (const kind of ['lexicographic', 'hybrid-adaptive-lexicographic'] as const) {
    const baseline = createOptimizationSolver(kind)
    const experimental = createOptimizationSolver(kind, true)
    expect(await experimental.nextProbe(undefined, state)).toEqual(await baseline.nextProbe(undefined, state))
  }
  const restricted = { ...context([observation(30, 90), observation(20, 110)]),
    probeOptions: { candidateKeys: new Set([candidateEncodingKey(catalogue[5])]) } }
  expect(await createOptimizationSolver('hybrid-adaptive-lexicographic', true).nextProbe(undefined, restricted)).toEqual(catalogue[5])
})
