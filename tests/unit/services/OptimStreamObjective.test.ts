import { describe, expect, it } from 'vitest'
import { solveOptimStreamProbe } from '@main/services/OptimStreamObjective'
import type { CandidateEncodingParameters, MeasuredCandidate } from '@main/services/MeasuredOptimizationPolicy'

const point = (preset: string, quality: number): CandidateEncodingParameters => ({
  encoder: 'encoder', gpuId: 'device', preset, quality, measuredBitDepth: 10,
})
const measured = (p: CandidateEncodingParameters, overrides: Partial<MeasuredCandidate> = {}): MeasuredCandidate => ({
  ...p, sampledDurationSeconds: 1, outputBytes: 80, encodingDurationMs: 3000,
  vmafP5: 90, vmafMean: 96, cambiMean: 0, ...overrides,
})

describe('objective-driven OptimStream proposals', () => {
  it('explores an unresolved dimension without a preset-specific rule when no timings exist', () => {
    const a = point('a', 20), b = point('b', 20), close = point('a', 21)
    expect(solveOptimStreamProbe([a, b, close], [a, b, close], [], [])?.point).toBe(a)
    expect(solveOptimStreamProbe([a, b, close], [b, close], [a], [])?.point).toBe(b)
  })

  it('starts with verified hardware when available, but allows software after the first probe', () => {
    const a = { ...point('first', 20), gpuId: undefined }, b = point('second', 20)
    expect(solveOptimStreamProbe([a, b], [a, b], [], [], 100)?.point).toBe(b)
    expect(solveOptimStreamProbe([a, b], [a], [b], [], 100)?.point).toBe(a)
    expect(solveOptimStreamProbe([a], [a], [], [], 100)?.point).toBe(a)
  })

  it('changes the next proposal when observed probe costs reverse', () => {
    const a = point('one', 20), b = point('two', 20)
    const nextA = point('one', 21), nextB = point('two', 21)
    const all = [a, b, nextA, nextB, point('one', 0), point('two', 50)]
    const next = (aMs: number, bMs: number) => solveOptimStreamProbe(all, [nextB, nextA], [a, b], [
      { point: measured(a), probeMs: aMs }, { point: measured(b), probeMs: bMs },
    ], 100)
    expect(next(1000, 10000)?.point).toBe(nextA)
    expect(next(10000, 1000)?.point).toBe(nextB)
    expect(next(1000, 10000)?.gainPerSecond).toBeGreaterThan(0)
  })

  it('prefers feasible quality improvement to an oversized high-scoring neighbor', () => {
    const a = point('within budget', 20), b = point('over budget', 20)
    const nextA = point('within budget', 20.5), nextB = point('over budget', 20.5)
    const all = [a, b, nextA, nextB, point('within budget', 0), point('over budget', 50)]
    const result = solveOptimStreamProbe(all, [nextB, nextA], [a, b], [
      { point: measured(a, { outputBytes: 75, vmafP5: 90 }), probeMs: 1000 },
      { point: measured(b, { outputBytes: 150, vmafP5: 99 }), probeMs: 1000 },
    ], 100)
    expect(result?.point).toBe(nextA)
  })

  it('seeks better quality instead of extra savings far below the feasible incumbent', () => {
    const small = { ...point('small', 20), encoder: 'small' }
    const sharp = { ...point('sharp', 20), encoder: 'sharp' }
    const nextSmall = { ...small, quality: 20.5 }
    const nextSharp = { ...sharp, quality: 20.5 }
    const all = [small, sharp, nextSmall, nextSharp, { ...small, quality: 51 }, { ...sharp, quality: 51 }]
    const result = solveOptimStreamProbe(all, [nextSmall, nextSharp], [small, sharp], [
      { point: measured(small, { outputBytes: 10, vmafP5: 87 }), probeMs: 1000 },
      { point: measured(sharp, { outputBytes: 93, vmafP5: 96 }), probeMs: 1500 },
    ], 100)
    expect(result?.point).toBe(nextSharp)
  })

  it('does not remove an unmeasured setting even when its neighbor exceeded the cap', () => {
    const a = point('single', 20), b = point('single', 21)
    expect(solveOptimStreamProbe([a, b], [b], [a], [
      { point: measured(a, { outputBytes: 500 }), probeMs: 1000 },
    ], 100)?.point).toBe(b)
  })
})


describe('objective-driven probe deadlines', () => {
  it('does not propose a probe after the wall clock is exhausted', () => {
    const a = point('p', 20)
    expect(solveOptimStreamProbe([a], [a], [], [], 100, { remainingMs: 0 })).toBeUndefined()
  })

  it('skips a near-certain late probe without calling it low quality or excluding a longer run', () => {
    const a = point('p', 20)
    const neighbor = point('p', 20.00001)
    const catalogue = [a, neighbor, point('p', 50)]
    const observations = [{ point: measured(a, { vmafP5: 97 }), probeMs: 10_000 }]
    expect(solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, { remainingMs: 1000 })).toBeUndefined()
    const pick = solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, { remainingMs: 20_000 })
    expect(pick?.point).toBe(neighbor)
    expect(pick?.expectedProbeMs).toBeCloseTo(10_000, -1)
    expect(pick?.completionProbability).toBeGreaterThan(0.99)
  })

  it('discounts a timeout only within the relevant encoder branch and budget', () => {
    const a = point('p', 20), expensive = point('p', 21)
    const other = { ...expensive, encoder: 'different-encoder' }
    const origin = point('p', 50)
    const all = [a, expensive, other, origin]
    const censor = [{ point: a, waitedMs: 8000 }]
    expect(solveOptimStreamProbe(all, [expensive, other], [a], [], 100, { remainingMs: 4000, censored: censor })?.point).toBe(other)
    expect(solveOptimStreamProbe(all, [expensive], [a], [], 100, { remainingMs: 10_000, censored: censor })?.point).toBe(expensive)
  })

  it('uses the per-candidate allocation rather than the full remaining search time', () => {
    const a = point('p', 20), neighbor = point('p', 20.00001)
    const catalogue = [a, neighbor, point('p', 50)]
    const observations = [{ point: measured(a), probeMs: 10_000 }]
    expect(solveOptimStreamProbe(catalogue, [neighbor], [a], observations, 100, {
      remainingMs: 20_000, candidateMs: () => 5000,
    })).toBeUndefined()
  })
})
