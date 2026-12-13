import { describe, expect, it } from 'vitest'
import { createOptimizationSolver, optimizationSolverKinds } from '@main/services/OptimizationSolver'
import { candidateEncodingKey, selectMeasuredCandidate, indexCandidateSearch, nextCandidateSearch, type MeasuredCandidate, type OptimStreamProbeOptions } from '@main/services/MeasuredOptimizationPolicy'
import type { OptimStreamEconomicAssessment } from '@main/services/OptimStreamObjective'

const catalogue = Array.from({ length: 11 }, (_, i) => ({ encoder: 'x265', preset: 'medium', quality: 20 + i }))
const observation = (quality: number, outputBytes: number): MeasuredCandidate => ({
  ...catalogue.find(point => point.quality === quality)!, outputBytes, sampledDurationSeconds: 1,
  encodingDurationMs: 100, vmafMean: 97, vmafP5: 96, cambiMean: 1, incompleteMeasurement: false,
})
const context = (measurements: MeasuredCandidate[]) => ({
  catalogue, measurements, attempted: new Set(measurements.map(candidateEncodingKey)),
  profile: 'balanced' as const, maximumOutputBytesPerSecond: 100,
})

it('shares ordered grouping without changing nominations under different restrictions', () => {
  const state = context([observation(30, 90), observation(20, 110)])
  const index = indexCandidateSearch(state.catalogue, state.measurements)
  for (const keys of [undefined, new Set([candidateEncodingKey(catalogue[3])]), new Set<string>()]) {
    const args = [state.catalogue, state.measurements, state.profile, Infinity, undefined,
      state.attempted, state.maximumOutputBytesPerSecond, keys] as const
    expect(nextCandidateSearch(...args, index)).toEqual(nextCandidateSearch(...args))
  }
})

it('Lexico uses censored evidence within its ordered family and preserves deadline reporting', async () => {
  const state = context([observation(25, 90)])
  const decisions: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0][] = []
  const options: OptimStreamProbeOptions = {
    sizeLowerBounds: [{ ...catalogue[0], prefixOutputBytes: 150, plannedSampleDurationSeconds: 1 }],
    onDecision: decision => decisions.push(decision),
  }
  const solver = createOptimizationSolver('lexicographic')
  const point = await solver.nextProbe(undefined, { ...state, probeOptions: options })
  expect(point).toBeDefined()
  expect(point?.preset).toBe('medium')
  expect(state.attempted.has(candidateEncodingKey(point!))).toBe(false)
  expect(decisions).toHaveLength(1)
  expect(decisions[0].lexicographicAllocation).toBeDefined()
  decisions.length = 0
  expect(await solver.nextProbe(undefined, { ...state, probeOptions: {
    ...options, timeBudget: { remainingMs: 0 },
  } })).toBeUndefined()
  expect(decisions.map(decision => decision.reason)).toEqual(['objective-no-time-fit'])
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

describe('automatic measured frontier contrast', () => {
  it('refines a measured frontier group once, then resumes broad coverage', async () => {
    const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
    const state = { ...context([observation(25, 90)]), catalogue: [...catalogue, ...slow] }
    const solver = createOptimizationSolver('lexicographic')
    const decisions: string[] = []
    const next = await solver.nextProbe(undefined, { ...state, probeOptions: { onDecision: d => decisions.push(d.reason) } })
    expect(next?.preset).toBe('medium')
    expect(decisions).toEqual(['objective-improvement'])
    expect(state.attempted.has(candidateEncodingKey(next!))).toBe(false)
    expect(solver.selectFinal(state)).toEqual(selectMeasuredCandidate(state.profile, state.measurements, state.maximumOutputBytesPerSecond))
    const updated = { ...state, attempted: new Set([...state.attempted, candidateEncodingKey(next!)]) }
    expect((await solver.nextProbe(undefined, updated))?.preset).toBe('slow')
  })

  it('respects legal coordinates and preserves the first probe and bracket coverage', async () => {
    const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
    const state = { ...context([observation(25, 90)]), catalogue: [...catalogue, ...slow] }
    const solver = createOptimizationSolver('lexicographic')
    expect((await solver.nextProbe(undefined, { ...state,
      probeOptions: { candidateKeys: new Set(slow.map(candidateEncodingKey)) } }))?.preset).toBe('slow')
    expect(await solver.nextProbe(undefined, context([]))).toEqual(catalogue[5])
    for (const kind of ['size-bracket-linear', 'size-bracket-quadratic'] as const)
      expect((await createOptimizationSolver(kind).nextProbe(undefined, state))?.preset).toBe('slow')
  })
})

it('preserves the reserved software proposal and Hybrid legal-coordinate contract', async () => {
  const gpu = catalogue.map(point => ({ ...point, encoder: 'nvenc_h265', gpuId: 'gpu' }))
  const row = { ...observation(25, 90), ...gpu[5] }
  const state = { ...context([row]), catalogue: [...gpu, ...catalogue], probeOptions: { reserveSoftwareProbe: true } }
  for (const kind of ['lexicographic', 'hybrid-adaptive-lexicographic'] as const) {
    const point = await createOptimizationSolver(kind).nextProbe(undefined, state)
    expect(point).toBeDefined()
    expect(point?.gpuId).toBeUndefined()
  }
  const restricted = { ...context([observation(30, 90), observation(20, 110)]),
    probeOptions: { candidateKeys: new Set([candidateEncodingKey(catalogue[5])]) } }
  expect(await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, restricted)).toEqual(catalogue[5])
})


it('Hybrid economic acquisition considers the full unresolved domain under a deadline', async () => {
  const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
  const measured = observation(25, 90)
  const state = { ...context([measured]), catalogue: [...catalogue, ...slow] }
  const forecastKeys = new Set<string>()
  const decisions: string[] = []
  const point = await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: {
      timeBudget: { remainingMs: 60000 },
      probeWallMs: new Map([[candidateEncodingKey(measured), 200]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 0 },
        onForecast: forecast => forecastKeys.add(candidateEncodingKey(forecast.point)) },
      onDecision: decision => decisions.push(decision.reason),
    },
  })
  expect(forecastKeys).toEqual(new Set(state.catalogue.map(candidateEncodingKey).filter(key => !state.attempted.has(key))))
  expect(point).toBeDefined()
  expect(forecastKeys.has(candidateEncodingKey(point!))).toBe(true)
  expect(decisions).toHaveLength(1)
})


it('Hybrid automatically considers a bounded two-step continuation when time permits', async () => {
  const measured = observation(25, 90)
  const state = context([measured])
  const assessments: OptimStreamEconomicAssessment[] = []
  const point = await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: {
      timeBudget: { remainingMs: 60000 },
      probeWallMs: new Map([[candidateEncodingKey(measured), 200]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 0 } },
      onDecision: decision => { if (decision.economicAssessment) assessments.push(decision.economicAssessment) },
    },
  })
  expect(point).toBeDefined()
  expect(assessments[0]?.lookahead?.budgeted?.status).toBe('completed')
  expect(assessments[0]?.lookahead?.candidates).toBeGreaterThan(1)
  expect(assessments[0]?.lookahead?.budgeted?.remainingMs).toBeGreaterThan(assessments[0]!.lookahead!.budgeted!.estimatedPairMs)
})

it('Lexico earns additional refinement from distinct surviving tradeoffs after interleaved discovery', async () => {
  const slow = catalogue.map(point => ({ ...point, preset: 'slow' }))
  const slower = catalogue.map(point => ({ ...point, preset: 'slower' }))
  const first = observation(25, 80)
  const second = { ...observation(26, 60), vmafP5: first.vmafP5 - 1, vmafMean: first.vmafMean - 1 }
  const failed = slow[5]
  const state = { ...context([first, second]), catalogue: [...catalogue, ...slow, ...slower],
    attempted: new Set([candidateEncodingKey(first), candidateEncodingKey(second), candidateEncodingKey(failed)]) }
  const solver = createOptimizationSolver('lexicographic')
  const decisions: string[] = []
  const result = await solver.nextProbe(undefined, { ...state, probeOptions: { onDecision: d => decisions.push(d.reason) } })
  expect(result?.preset).toBe('medium')
  expect(decisions).toEqual(['objective-improvement'])
  const duplicate = { ...second, outputBytes: first.outputBytes, vmafP5: first.vmafP5, vmafMean: first.vmafMean }
  expect((await solver.nextProbe(undefined, { ...state, measurements: [first, duplicate] }))?.preset).toBe('slower')
})

it('Hybrid measures terminal encoding effort separately from probe duration', async () => {
  const measured = observation(25, 90)
  const state = context([measured])
  const assessments: OptimStreamEconomicAssessment[] = []
  let effortLower: number | undefined
  const point = await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: {
      timeBudget: { remainingMs: 60000 },
      probeWallMs: new Map([[candidateEncodingKey(measured), 2000]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 0 } },
      onDecision: decision => {
        if (decision.economicAssessment) assessments.push(decision.economicAssessment)
        effortLower = decision.prediction?.encodeEffortLower
      },
    },
  })
  expect(point).toBeDefined()
  expect(assessments[0]?.terminalObjectives).toEqual(['savings', 'p5', 'mean', 'banding', 'encode-effort'])
  expect(assessments[0]?.missingEncodeEffortObservations).toBe(0)
  expect(effortLower).toBeDefined()
  expect(effortLower!).toBeLessThan(1)
})

it('Hybrid cannot claim an economic stop with missing measured encoding effort', async () => {
  const measured = { ...observation(25, 90), encodingDurationMs: undefined }
  const state = context([measured])
  const assessments: OptimStreamEconomicAssessment[] = []
  await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: {
      timeBudget: { remainingMs: 60000 },
      probeWallMs: new Map([[candidateEncodingKey(measured), 200]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 1000000 } },
      onDecision: decision => { if (decision.economicAssessment) assessments.push(decision.economicAssessment) },
    },
  })
  expect(assessments[0]?.missingEncodeEffortObservations).toBe(1)
  expect(assessments[0]?.status).not.toBe('economical-to-stop')
})


it('Hybrid cannot price search cost from terminal encoding time alone', async () => {
  const measured = observation(25, 90)
  const assessments: OptimStreamEconomicAssessment[] = []
  await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...context([measured]), probeOptions: {
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 1000000 } },
      onDecision: decision => { if (decision.economicAssessment) assessments.push(decision.economicAssessment) },
    },
  })
  expect(assessments[0]?.missingEncodeEffortObservations).toBe(0)
  expect(assessments[0]?.status).toBe('unknown-probe-cost')
  expect(assessments[0]?.forecastCoverage?.priced).toBe(0)
})


it('Hybrid explores unattempted hardware presets before refining an observed preset', async () => {
  const medium = catalogue.map(point => ({ ...point, encoder: 'qsv_h265', gpuId: 'intel' }))
  const slow = medium.map(point => ({ ...point, preset: 'slow' }))
  const veryslow = medium.map(point => ({ ...point, preset: 'veryslow' }))
  const measured = { ...observation(25, 90), ...medium[5] }
  const state = { ...context([measured]), catalogue: [...medium, ...slow, ...veryslow] }
  const decisions: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0][] = []
  const next = await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: { probeWallMs: new Map([[candidateEncodingKey(measured), 200]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10, bytesPerComputeSecond: 0 } },
      onDecision: decision => decisions.push(decision) },
  })
  expect(['slow', 'veryslow']).toContain(next?.preset)
  expect(decisions[0]?.acquisitionScope).toMatchObject({ stage: 'hardware-preset',
    hardwarePresets: { total: 3, attempted: 1, pendingUnattempted: 2 } })
})


it('Hybrid logs nomination origins and prices only future optimizer work', async () => {
  const measured = observation(25, 90)
  const state = context([measured])
  const decisions: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0][] = []
  await createOptimizationSolver('hybrid-adaptive-lexicographic').nextProbe(undefined, {
    ...state, probeOptions: { probeWallMs: new Map([[candidateEncodingKey(measured), 4000]]),
      feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 1000, bytesPerComputeSecond: 1,
        previousSelectionMs: 250, previousLookahead: { candidates: 20, fantasies: 16, wallMs: 100000 } } },
      onDecision: decision => decisions.push(decision) },
  })
  expect(decisions).toHaveLength(1)
  expect(decisions[0].hybridNominations?.map(row => row.strategy)).toEqual(['lexicographic', 'size-bracket'])
  expect(decisions[0].hybridNominations?.every(row => row.wallMs >= 0)).toBe(true)
  const allocation = decisions[0].economicAssessment?.lookahead?.allocation
  expect(allocation?.continuationDecisionCostBytes).toBe(.25)
  expect(allocation?.candidateCapacity).toBeGreaterThanOrEqual(2)
  expect(decisions[0].economicAssessment?.lookahead?.candidates).toBeLessThanOrEqual(allocation!.candidateCapacity!)
  expect(decisions[0].economicAssessment?.stopEvidence?.previousSelectionMs).toBe(250)
})
