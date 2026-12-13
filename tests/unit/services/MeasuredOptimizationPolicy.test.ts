import { describe, expect, it } from 'vitest'
import { CandidateMeasurementError } from '@main/services/transcoding/CandidateMeasurementError'
import { applyMeasuredEncoderControl } from '@main/services/transcoding/OptimizationEncoderPolicy'
import { optimStreamGrainRankingBasis, rankAlternativeMeasuredFinalists, summarizeMeasuredOptimizationQualityChoices, matchesCurrentMeasurementCacheScope, MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION } from '@main/services/MeasuredOptimizationPolicy'
import { createOptimizationEngine } from '@main/services/OptimizationEngine'
import { createOptimizationSolver, optimizationSolverKinds, LexicographicOptimizationSolver, CurrentAdaptiveOptimizationSolver, ConstrainedParetoOptimizationSolver, HierarchicalFamilyOptimizationSolver } from '@main/services/OptimizationSolver'
import { activeOptimStreamSearchCatalogue, buildOptimStreamControlCatalogue, createOptimStreamControlVerification, bestInBudgetOptimStreamObservation, inBudgetOptimStreamTradeoffs, inBudgetOptimStreamChoices, buildMeasuredSearchCatalogue, nextOptimStreamProbeAsync, buildJointComparisonLadder, eligibleCalibrationSeeds, buildAvailableCandidateLadder, buildCandidateLadder, isCompleteCalibrationObservation, calibrationInventoryKey, candidateDeviceKey, candidateFamilyKey, candidateEncodingKey, buildValidatedCalibrationEntries, summarizeCalibrationCoverage, findLongestContinuousLowVmafRun, getImpossibleQualityReason, getNonDominatedMeasuredCandidates, isMeasuredCandidateValidForCalibration, isValidOptimizationCalibrationEntry, nextCandidateSearch, scopedCalibrationEntries, selectCalibrationRepresentatives, selectMeasuredCandidate, type CalibrationCandidateEvidence, type CandidateEncodingParameters, type MeasuredCandidate, type OptimizationCalibrationEntry } from '@main/services/MeasuredOptimizationPolicy'

describe('measurement cache scope', () => {
  const cacheKey = 'a'.repeat(64), sourceSha256 = 'b'.repeat(64)
  const record = { version: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION, cacheKey, sourceSha256, complete: false, candidates: [] }
  it('matches the same current scope for completed and resumable records', () => {
    expect(matchesCurrentMeasurementCacheScope(record, cacheKey, sourceSha256)).toBe(true)
    expect(matchesCurrentMeasurementCacheScope({ ...record, complete: true }, cacheKey, sourceSha256)).toBe(true)
  })
  it('rejects incompatible versions, source, key and malformed record headers', () => {
    for (const invalid of [null, undefined, {}, { ...record, version: MEASUREMENT_VERSION - 1 }, { ...record, searchVersion: OPTIMIZATION_SEARCH_VERSION - 1 },
      { ...record, cacheKey: 'c'.repeat(64) }, { ...record, sourceSha256: 'd'.repeat(64) }, { ...record, complete: undefined }, { ...record, candidates: undefined }]) {
      expect(matchesCurrentMeasurementCacheScope(invalid, cacheKey, sourceSha256)).toBe(false)
    }
    expect(matchesCurrentMeasurementCacheScope(record, cacheKey, undefined)).toBe(false)
  })
})

describe('OptimStream search catalogue', () => {
  it('exposes both depth lanes and activates controls only after a root is attempted', () => {
    const native: CandidateEncodingParameters = { encoder: 'nvenc_h265', gpuId: 'gpu-a', preset: 'p7', quality: 18, measuredBitDepth: 8 }
    const depth: CandidateEncodingParameters = { ...native, measuredBitDepth: 10 }
    const control: CandidateEncodingParameters = { ...native, measuredEncoderControl: 'spatial-aq-on' }
    const otherDevice: CandidateEncodingParameters = { ...native, gpuId: 'gpu-b' }
    const otherDepth: CandidateEncodingParameters = { ...otherDevice, measuredBitDepth: 10 }
    const otherPreset: CandidateEncodingParameters = { ...native, preset: 'p4' }
    const otherControl: CandidateEncodingParameters = { ...otherPreset, measuredEncoderControl: 'spatial-aq-on' }
    const catalogue = [native, depth, control, otherDevice, otherDepth, otherPreset, otherControl]
    expect(activeOptimStreamSearchCatalogue(catalogue, [], 8)).toEqual([native, depth, otherDevice, otherDepth, otherPreset])
    expect(activeOptimStreamSearchCatalogue(catalogue, [{ ...native, quality: 20 }], 8)).toEqual([native, depth, control, otherDevice, otherDepth, otherPreset])
    expect(activeOptimStreamSearchCatalogue(catalogue, [depth, otherDevice], 8)).toEqual([native, depth, control, otherDevice, otherDepth, otherPreset])
    expect(activeOptimStreamSearchCatalogue(catalogue, [], 10)).toEqual([native, depth, otherDevice, otherDepth, otherPreset])
    expect(activeOptimStreamSearchCatalogue(catalogue, [], 8, new Set([candidateEncodingKey(native)]))).toContain(control)
    expect(activeOptimStreamSearchCatalogue([control], [], 8)).toEqual([control])
    expect(activeOptimStreamSearchCatalogue([depth], [], undefined)).toEqual([depth])
    expect(activeOptimStreamSearchCatalogue([native, otherControl], [], 8)).toEqual([native, otherControl])
    expect(activeOptimStreamSearchCatalogue([{ ...native, measuredBitDepth: undefined }, otherDepth], [], undefined))
      .toEqual([{ ...native, measuredBitDepth: undefined }, otherDepth])
    expect(activeOptimStreamSearchCatalogue([{ ...native, measuredBitDepth: undefined }, depth], [], undefined))
      .toEqual([{ ...native, measuredBitDepth: undefined }])
  })

  it.each(optimizationSolverKinds)('delegates both the first and subsequent choices to the live %s solver', async solverKind => {
    const first: CandidateEncodingParameters = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20 }
    const second = { ...first, quality: 24 }
    const catalogue = [first, second]
    const attempted = new Set<string>()
    const measurements: MeasuredCandidate[] = []
    const context = { catalogue, measurements, attempted, profile: 'balanced' as const }
    const search = createOptimizationEngine(Infinity, solverKind)
    const solver = createOptimizationSolver(solverKind)
    const initial = await solver.nextProbe(undefined, context)
    expect(initial).toBeDefined()
    expect(await search.nextRound(undefined, context)).toEqual([initial])
    attempted.add(candidateEncodingKey(initial!))
    measurements.push({ ...initial!, outputBytes: 75, sampledDurationSeconds: 1,
      encodingDurationMs: 100, vmafMean: 95, vmafP5: 90, cambiMean: 0 })
    const expected = await solver.nextProbe(undefined, context)
    expect(await search.nextRound(undefined, context)).toEqual(expected ? [expected] : [])
    expect(search.checkDispatch(0)).toBe('deadline')
    expect(search.noProbeFits).toBe(true)
    expect(await search.nextRound(undefined, context)).toEqual([])
  })

  it('continues Lexicographic search after a size-rejected hardware seed with no score', async () => {
    const qsv = { encoder: 'qsv_h265', gpuId: 'intel', preset: 'medium', quality: 16 }
    const nvenc = { encoder: 'nvenc_h265', gpuId: 'nvidia', preset: 'p4', quality: 10 }
    const search = createOptimizationEngine(Infinity, 'lexicographic')
    const attempted = new Set<string>()
    const context = { catalogue: [qsv, nvenc], measurements: [], attempted, profile: 'balanced' as const }
    expect(await search.nextRound(undefined, context)).toEqual([qsv])
    attempted.add(candidateEncodingKey(qsv))
    expect(await search.nextRound(undefined, context)).toEqual([nvenc])
    attempted.add(candidateEncodingKey(nvenc))
    expect(await search.nextRound(undefined, context)).toEqual([])
  })

  it('covers distinct encoder and depth lanes before refining and continues past five live probes', async () => {
    const a = { encoder: 'nvenc_av1', gpuId: 'gpu', preset: 'p7', measuredBitDepth: 8 as const, quality: 18 }
    const b = { ...a, encoder: 'nvenc_h265', measuredBitDepth: 10 as const }
    const catalogue = [...Array.from({ length: 7 }, (_, i) => ({ ...a, quality: 18 + i })), b]
    const attempted = new Set<string>()
    const solver = createOptimizationSolver('lexicographic')
    const context = { catalogue, measurements: [], attempted, profile: 'balanced' as const }
    const first = (await solver.nextProbe(undefined, context))!
    attempted.add(candidateEncodingKey(first))
    expect(await solver.nextProbe(undefined, context)).toEqual(b)
    attempted.add(candidateEncodingKey(b))
    while (attempted.size < catalogue.length) {
      const next = await solver.nextProbe(undefined, context)
      expect(next).toBeDefined()
      attempted.add(candidateEncodingKey(next!))
    }
    expect(await solver.nextProbe(undefined, context)).toBeUndefined()
  })

  it('defers a predicted late dispatch without recording it as attempted or excluding cheaper candidates', async () => {
    const a = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20 }
    const b = { ...a, quality: 21 }
    const attempted = new Set<string>()
    const context = { catalogue: [a, b], measurements: [], attempted, profile: 'balanced' as const,
      probeOptions: { warmStarts: [{ candidateKey: candidateEncodingKey(a), probeWallMs: 100 }] } }
    const search = createOptimizationEngine(performance.now() + 10_000)
    expect(await search.nextRound(undefined, context)).toEqual([a])
    expect(search.checkDispatch(50, a)).toBe('predicted-no-fit')
    expect(search.noProbeFits).toBe(false)
    expect(attempted.size).toBe(0)
    expect(await search.nextRound(undefined, context)).toEqual([b])
    expect(search.dispatchEstimateMs).toBeUndefined()
    attempted.add(candidateEncodingKey(b))
    expect(await search.nextRound(undefined, context)).toEqual([])
    expect(search.noProbeFits).toBe(true)
  })

  it('passes the size ceiling and candidate eligibility into live Lexicographic search', async () => {
    const a = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20 }
    const b = { ...a, quality: 18 }, c = { ...a, quality: 22 }
    const solver = createOptimizationSolver('lexicographic')
    const context = { catalogue: [b, a, c], measurements: [{ ...a, outputBytes: 120, sampledDurationSeconds: 1,
      encodingDurationMs: 100, vmafMean: 99, vmafP5: 98, cambiMean: 0 }],
      attempted: new Set([candidateEncodingKey(a)]), profile: 'balanced' as const, maximumOutputBytesPerSecond: 100 }
    expect(await solver.nextProbe(undefined, context)).toEqual(b)
    expect(await solver.nextProbe(undefined, { ...context, probeOptions: {
      candidateKeys: new Set([candidateEncodingKey(c)]),
    } })).toEqual(c)
  })

  it('runs the same ordered and adaptive dispatch lifecycle through the production engine', async () => {
    const first: CandidateEncodingParameters = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20, measuredBitDepth: 8 }
    const second = { ...first, quality: 24 }
    const catalogue = [first, second]
    const run = async (ordered: boolean) => {
      const attempted = new Set<string>()
      const measurements: MeasuredCandidate[] = []
      const events: string[] = []
      const admission = createOptimStreamControlVerification(async () => { throw new Error('native controls need no smoke probe') }, [], 8, () => undefined)
      await createOptimizationEngine(Infinity).run({
        catalogue, measurements, attempted, admission, profile: 'balanced', nativeBitDepth: 8,
        ordered, enforceBudget: true, probeWallMs: new Map(),
        async measure(point) {
          events.push(`measure-${point.quality}`)
          measurements.push({ ...point, outputBytes: 75, sampledDurationSeconds: 1, encodingDurationMs: 100, vmafMean: 95, vmafP5: 90, cambiMean: 0 })
        },
        afterMeasurement: async () => { events.push('audit') },
        onExhausted: async () => { events.push('exhausted') },
      })
      expect(attempted.size).toBe(2)
      expect(admission.liveProbeCount).toBe(2)
      return events
    }
    expect(await run(true)).toEqual(['measure-20', 'audit', 'measure-24', 'audit', 'exhausted'])
    const adaptive = await run(false)
    expect(adaptive.filter(event => event.startsWith('measure-')).sort()).toEqual(['measure-20', 'measure-24'])
    expect(adaptive.filter(event => !event.startsWith('measure-'))).toEqual(['audit', 'audit', 'exhausted'])
  })

  it('reserves the final bounded live measurement for verified software after a hardware probe', async () => {
    const gpu: CandidateEncodingParameters = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20, measuredBitDepth: 8 }
    const secondGpu: CandidateEncodingParameters = { ...gpu, quality: 24 }
    const software: CandidateEncodingParameters = { encoder: 'x265', preset: 'medium', quality: 20, measuredBitDepth: 8 }
    const run = async (maximumCandidates: number, catalogue = [gpu, secondGpu, software]) => {
      const measurements: MeasuredCandidate[] = []
      const attempted = new Set<string>()
      const admission = createOptimStreamControlVerification(async () => { throw new Error('Unexpected control probe') }, [], 8, () => undefined)
      await createOptimizationEngine(Infinity).run({
        catalogue, measurements, attempted, admission, profile: 'balanced', nativeBitDepth: 8,
        ordered: false, enforceBudget: true, maximumCandidates, probeWallMs: new Map(),
        async measure(point) {
          measurements.push({ ...point, outputBytes: 75, sampledDurationSeconds: 1,
            encodingDurationMs: 100, vmafMean: 95, vmafP5: 90, cambiMean: 0 })
        },
      })
      expect(admission.liveProbeCount).toBe(maximumCandidates)
      return measurements
    }
    expect((await run(1)).map(point => point.encoder)).toEqual(['nvenc_h265'])
    expect((await run(2)).map(point => point.encoder)).toEqual(['nvenc_h265', 'x265'])
    expect((await run(2, [gpu, secondGpu])).map(point => point.encoder)).toEqual(['nvenc_h265', 'nvenc_h265'])
  })

  it('exposes interchangeable lexicographic, adaptive, and constrained Pareto solvers', async () => {
    expect(createOptimizationSolver('lexicographic')).toBeInstanceOf(LexicographicOptimizationSolver)
    expect(createOptimizationSolver('current-adaptive')).toBeInstanceOf(CurrentAdaptiveOptimizationSolver)
    expect(createOptimizationSolver('constrained-pareto')).toBeInstanceOf(ConstrainedParetoOptimizationSolver)
    expect(createOptimizationSolver('hierarchical-family')).toBeInstanceOf(HierarchicalFamilyOptimizationSolver)
    const catalogue: CandidateEncodingParameters[] = [
      { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20 },
      { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 24 },
    ]
    const solver = createOptimizationSolver('current-adaptive')
    expect(await solver.nextProbe(undefined, { catalogue, measurements: [], attempted: new Set(), profile: 'balanced' })).toEqual(catalogue[0])
  })

  it('reports TTL’s three canonical choices without treating a v1 score as calibrated', () => {
    const candidate: MeasuredCandidate = {
      encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p7', quality: 20,
      outputBytes: 75, sampledDurationSeconds: 1, vmafMean: 94, vmafP5: 89,
      cambiMean: 9, incompleteMeasurement: false,
    }
    const source = { complete: true, sourceSize: 1000, sourceDurationSeconds: 10, nonVideoBytesPerSecond: 10 }
    const choices = summarizeMeasuredOptimizationQualityChoices({ ...source, candidates: [candidate] })
    expect(choices.map(({ profile, label, status }) => [profile, label, status])).toEqual([
      ['transparent', 'Higher fidelity', 'available'],
      ['balanced', 'Balanced', 'available'],
      ['maximum_savings', 'Smaller file', 'available'],
    ])
    expect(choices[2]).toMatchObject({ estimatedSavingsBytes: 150, candidate: { gpuId: 'gpu', quality: 20 } })
    const oversized = summarizeMeasuredOptimizationQualityChoices({ ...source, candidates: [{ ...candidate, outputBytes: 91 }] })
    expect(oversized[2].status).toBe('no_positive_savings')
    const v1 = { ...candidate, vmafMean: 99, vmafP5: 99, cambiMean: 0,
      metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated' } as const }
    expect(summarizeMeasuredOptimizationQualityChoices({ ...source, candidates: [v1] }).every(choice =>
      choice.status === 'available' && choice.qualification === 'relative-sample-recommendation' && choice.candidate)).toBe(true)
  })
  it('offers registered control and depth lanes for every preset, without probing during catalogue construction', () => {
    const base = ['p4', 'p6', 'p7'].map(preset => ({ encoder: 'nvenc_h265', gpuId: 'gpu', preset, quality: 18, measuredBitDepth: 8 as const }))
    const expanded = buildOptimStreamControlCatalogue(base, 8, true)
    for (const point of base) {
      expect(expanded).toContainEqual({ ...point, measuredBitDepth: 10, measuredEncoderControl: 'spatial-aq-on' })
      expect(expanded).toContainEqual({ ...point, measuredBitDepth: 10 })
    }
    expect(new Set(expanded.map(candidateEncodingKey)).size).toBe(expanded.length)
    expect(buildOptimStreamControlCatalogue(base, 8, false).every(point => point.measuredBitDepth === 8)).toBe(true)
  })

  it('offers only declared QSV controls to QSV candidates and builds their exact FFmpeg options', () => {
    const hevc = { encoder: 'qsv_h265', gpuId: 'intel-uhd770', preset: 'slow', quality: 24 }
    const av1 = { ...hevc, encoder: 'qsv_av1' }
    const expanded = buildOptimStreamControlCatalogue([hevc, av1], 10, false)
    expect(expanded).toContainEqual({ ...hevc, measuredBitDepth: 10, measuredEncoderControl: 'qsv-lookahead-16' })
    expect(expanded).toContainEqual({ ...av1, measuredBitDepth: 10, measuredEncoderControl: 'qsv-adaptive-b-on' })
    expect(expanded).not.toContainEqual(expect.objectContaining({ encoder: 'qsv_av1', measuredEncoderControl: 'qsv-rdo-on' }))
    const args = ['-i', 'input.mkv', '-c:v', 'hevc_qsv', '-f', 'null', '-']
    applyMeasuredEncoderControl(args, 'qsv_h265', 'qsv-lookahead-16')
    expect(args).toEqual(['-i', 'input.mkv', '-c:v', 'hevc_qsv', '-f', 'null', '-look_ahead_depth', '16', '-extbrc', '1', '-'])
  })

  it('admits the selected control lane and preserves infrastructure errors', async () => {
    const point = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p6', quality: 18,
      measuredBitDepth: 10 as const, measuredEncoderControl: 'spatial-aq-on' as const }
    const reasons: Array<string | undefined> = []
    const probed: CandidateEncodingParameters[] = []
    const report = (row: { reason?: string }) => { reasons.push(row.reason) }
    const verify = createOptimStreamControlVerification(async command => { probed.push(command) }, [], 8, report)
    expect(verify.firstProbe).toBe(true)
    expect(await verify.admit(point, undefined)).toBe(true)
    expect(verify.firstProbe).toBe(false)
    expect(await verify.admit({ ...point, quality: 19 }, undefined)).toBe(true)
    expect(await verify.admit({ ...point, preset: 'p7' }, undefined)).toBe(true)
    expect(probed).toEqual([point, { ...point, preset: 'p7' }])

    const unsupported = new CandidateMeasurementError('encoder rejected the control')
    const broken = new ReferenceError('measurement binding is missing')
    reasons.length = 0
    const rejectControl = createOptimStreamControlVerification(async () => { throw unsupported }, [], 8, report)
    expect(await rejectControl.admit(point, undefined)).toBe(false)
    expect(rejectControl.hasMeasurementSlot(1)).toBe(true)
    expect(rejectControl.liveProbeCount).toBe(0)
    const software = { encoder: 'x265', preset: 'medium', quality: 22 }
    const gpu = { encoder: point.encoder, gpuId: point.gpuId, preset: point.preset, quality: 19 }
    expect(await nextOptimStreamProbeAsync(undefined, [software, gpu, point], [], new Set([candidateEncodingKey(point)]),
      { firstProbe: rejectControl.firstProbe })).toEqual(gpu)
    expect(await rejectControl.admit(gpu, undefined)).toBe(true)
    expect(rejectControl.firstProbe).toBe(false)
    expect(rejectControl.hasMeasurementSlot(1)).toBe(false)
    expect(rejectControl.liveProbeCount).toBe(1)
    expect(reasons).toEqual([unsupported.message])
    const brokenProbe = createOptimStreamControlVerification(async () => { throw broken }, [], 8, report)
    await expect(brokenProbe.admit(point, undefined)).rejects.toBe(broken)
    expect(reasons).toEqual([unsupported.message])
  })

  it('excludes a positively unsupported device feature across presets and control combinations, leaving transient failures unresolved', async () => {
    const { UnsupportedEncoderControlError } = await import('@main/services/transcoding/CandidateMeasurementError')
    const { countResolvedOptimizationCoordinates } = await import('@main/services/MeasuredOptimizationPolicy')
    const { createOptimizationEngine } = await import('@main/services/OptimizationEngine')
    const base = { encoder: 'nvenc_av1', gpuId: 'gpu', preset: 'p5', measuredBitDepth: 10 as const }
    const a = { ...base, quality: 18, measuredEncoderControl: 'weighted-prediction-on' as const }
    const b = { ...a, quality: 19, preset: 'p7' }
    const combined = { ...a, quality: 17, measuredBitDepth: 8 as const, measuredEncoderControl: 'spatial-aq-on+weighted-prediction-on' as const }
    const otherDevice = { ...a, gpuId: 'other-gpu' }
    const c = { ...base, quality: 20, measuredEncoderControl: 'spatial-aq-on' as const }
    const d = { ...c, quality: 21 }
    const baseline = { ...base, quality: 22 }
    const catalogue = [a,b,combined,otherDevice,c,d,baseline]
    const reports: string[] = [], calls: CandidateEncodingParameters[] = []
    const admission = createOptimStreamControlVerification(async point => {
      calls.push(point)
      if (point.gpuId === 'other-gpu') return
      if (point.measuredEncoderControl?.split('+').includes('weighted-prediction-on')) throw new UnsupportedEncoderControlError('Weighted Prediction not supported')
      throw new CandidateMeasurementError('temporarily unavailable')
    }, [], 10, row => reports.push(row.status))
    const search = createOptimizationEngine(Infinity)
    const measurements: MeasuredCandidate[] = [], attempted = new Set<string>()
    const rejected: string[] = []
    await search.run({ catalogue, measurements, attempted, admission, profile: 'balanced',
      maximumOutputBytesPerSecond: 100, nativeBitDepth: 10, ordered: false, enforceBudget: false,
      probeWallMs: new Map(), feasibilityPolicy: { history: [], economics: { sourceDurationSeconds: 10 } },
      onAdmissionRejected: (_point, status) => rejected.push(status),
      async measure(point) { measurements.push({ ...point, outputBytes: 50, sampledDurationSeconds: 1,
        encodingDurationMs: 10, vmafMean: 96, vmafP5: 95, cambiMean: 0 }) },
    })
    expect(calls.filter(row => row.gpuId === 'gpu' && row.measuredEncoderControl?.split('+').includes('weighted-prediction-on'))).toHaveLength(1)
    expect(calls.filter(row => row.gpuId === 'other-gpu')).toHaveLength(1)
    expect(calls.filter(row => row.measuredEncoderControl === 'spatial-aq-on')).toHaveLength(2)
    expect(reports).toContain('unsupported')
    expect(rejected.filter(status => status === 'unverified')).toHaveLength(2)
    expect(search.unsupportedKeys).toEqual(new Set([a,b,combined].map(candidateEncodingKey)))
    expect(countResolvedOptimizationCoordinates(catalogue, measurements, [], search.unsupportedKeys)).toBe(5)
  })

  it('uses one resolution rule for complete observations, definitive rejection and exact size proofs', async () => {
    const { resolvedOptimizationCoordinateKeys, countResolvedOptimizationCoordinates } = await import('@main/services/MeasuredOptimizationPolicy')
    const p = (quality: number) => ({ encoder: 'x265', preset: 'medium', quality })
    const row = (quality: number): MeasuredCandidate => ({ ...p(quality), outputBytes: 50, sampledDurationSeconds: 1,
      encodingDurationMs: 10, vmafMean: 96, vmafP5: 95, cambiMean: 0 })
    const measurements = [row(20), { ...row(21), incompleteMeasurement: true, qualityRejectedReason: 'measured quality rejection' },
      { ...row(22), incompleteMeasurement: true }, { ...row(23), vmafP5: Number.NaN }, row(99)]
    const catalogue = [20, 21, 22, 23, 24, 25].map(p)
    const unsupported = new Set([candidateEncodingKey(p(25))])
    const proofs = [p(24)]
    const resolved = resolvedOptimizationCoordinateKeys(measurements, proofs, unsupported)
    expect(resolved).toEqual(new Set([20, 21, 24, 25, 99].map(q => candidateEncodingKey(p(q)))))
    expect(countResolvedOptimizationCoordinates(catalogue, measurements, proofs, unsupported)).toBe(4)
  })

  it('keeps explicit 8-bit and 10-bit evidence distinct from each other and from unspecified depth', async () => {
    const point = { encoder: 'x265', preset: 'medium', quality: 22 }
    const eight = { ...point, measuredBitDepth: 8 as const }
    const ten = { ...point, measuredBitDepth: 10 as const }
    expect(new Set([point, eight, ten].map(candidateEncodingKey)).size).toBe(3)
    expect(new Set([point, eight, ten].map(candidateFamilyKey)).size).toBe(3)
    const expanded = buildMeasuredSearchCatalogue([eight, ten])
    expect(expanded.map(candidate => candidate.measuredBitDepth)).toEqual([8, 10])
    expect(await nextOptimStreamProbeAsync(undefined, expanded, [], new Set([candidateEncodingKey(eight)]))).toEqual(ten)
  })

  it('can continue past five probes in one family', async () => {
    const hw = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p6' }
    const family = [10, 11, 12, 13, 14, 15].map(quality => ({ ...hw, quality }))
    const attempted = new Set(family.slice(0, 5).map(candidateEncodingKey))
    expect(await nextOptimStreamProbeAsync(undefined, family, [], attempted)).toEqual(family[5])
  })

  it('adds a real NVENC preset without widening the historical comparison mode', () => {
    const devices = [{ encoder: 'nvenc_h265', gpuId: 'gpu' }, { encoder: 'x265' }]
    expect(buildJointComparisonLadder('hevc', devices).some(point => point.preset === 'p4')).toBe(false)
    const p4 = buildJointComparisonLadder('hevc', devices, true).filter(point => point.preset === 'p4')
    expect(p4.length).toBeGreaterThan(0)
    expect(p4.every(point => point.encoder === 'nvenc_h265' && point.gpuId === 'gpu' && !point.measuredRateControlMode)).toBe(true)
  })
  it('resolves every declared point even when the initial observations plateau', async () => {
    const hevc = { encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p6' }
    const av1 = { encoder: 'libsvtav1', preset: '6' }
    const qp = { ...hevc, measuredRateControlMode: 'nvenc-hevc-constqp' as const }
    const catalogue = buildMeasuredSearchCatalogue([
      { ...hevc, quality: 10 }, { ...hevc, quality: 17 },
      { ...av1, quality: 22 }, { ...av1, quality: 24 },
      { ...qp, quality: 14 }, { ...qp, quality: 18 },
    ])
    expect(catalogue).toHaveLength(20)
    expect(catalogue.some(point => point.encoder === hevc.encoder && point.quality === 10.5)).toBe(true)
    expect(catalogue.some(point => point.encoder === av1.encoder && point.quality === 22.5)).toBe(false)
    expect(catalogue.filter(point => point.measuredRateControlMode).map(point => point.quality)).toEqual([14, 18])
    const attempted = new Set<string>()
    const evidence: MeasuredCandidate[] = []
    for (let i = 0; i < catalogue.length; i++) {
      const point = (await nextOptimStreamProbeAsync(undefined, catalogue, evidence, attempted))!
      const key = candidateEncodingKey(point)
      expect(attempted.has(key)).toBe(false)
      attempted.add(key)
      const hiddenWinner = point.encoder === hevc.encoder && !point.measuredRateControlMode && point.quality === 16.5
      evidence.push({ ...point, outputBytes: hiddenWinner ? 70 : 100, sampledDurationSeconds: 3,
        sampleResponseFingerprint: hiddenWinner ? 'distinct' : 'plateau',
        vmafMean: hiddenWinner ? 97 : 90, vmafP5: hiddenWinner ? 96 : 87, cambiMean: 0 })
    }
    expect(await nextOptimStreamProbeAsync(undefined, catalogue, evidence, attempted)).toBeUndefined()
    expect(selectMeasuredCandidate('balanced', evidence).quality).toBe(16.5)
  })
})

describe('calibration observation acceptance', () => {
  it('retains complete observations even when one profile has no suitable candidate', () => {
    for (const decisionStatus of ['sample_required', 'quality_threshold_unmet', 'no_positive_savings', 'incompatible', 'no_savings']) {
      expect(isCompleteCalibrationObservation(true, { sourceSha256: 'source', decisionStatus })).toBe(true)
    }
  })

  it('rejects infrastructure failures, invalid source identity and incomplete catalogues', () => {
    expect(isCompleteCalibrationObservation(true, { sourceSha256: 'source', decisionStatus: 'measurement_failed' })).toBe(false)
    expect(isCompleteCalibrationObservation(true, { decisionStatus: 'sample_required' })).toBe(false)
    expect(isCompleteCalibrationObservation(false, { sourceSha256: 'source', decisionStatus: 'sample_required' })).toBe(false)
    expect(isCompleteCalibrationObservation(true, undefined)).toBe(false)
  })
})

describe('selectMeasuredCandidate', () => {
  const candidate = (overrides: Partial<MeasuredCandidate>): MeasuredCandidate => ({
    encoder: 'x265',
    preset: 'medium',
    quality: 20,
    outputBytes: 90,
    sampledDurationSeconds: 30,
    vmafMean: 95,
    vmafP5: 92,
    cambiMean: 0,
    ...overrides
  })

  it('selects the dynamic Pareto leader before size', () => {
    const result = selectMeasuredCandidate('balanced', [
      candidate({ outputBytes: 70, vmafMean: 93, vmafP5: 88 }),
      candidate({ outputBytes: 90, vmafMean: 95, vmafP5: 92 }),
      candidate({ outputBytes: 110, vmafMean: 97, vmafP5: 95 })
    ])

    expect(result.outputBytes).toBe(110)
  })

  it('selects a complete candidate without fixed quality gates', () => {
    expect(selectMeasuredCandidate('transparent', [candidate({ vmafMean: 94, vmafP5: 90 })]).vmafMean).toBe(94)
  })

  it('accepts calibration evidence only when quality, completeness and playback pass', () => {
    expect(isMeasuredCandidateValidForCalibration(candidate({}))).toBe(true)
    expect(isMeasuredCandidateValidForCalibration(candidate({ vmafP5: 91 }))).toBe(false)
    expect(isMeasuredCandidateValidForCalibration(candidate({ incompleteMeasurement: true }))).toBe(false)
    expect(isMeasuredCandidateValidForCalibration(candidate({ playbackBlockers: ['incompatible'] }))).toBe(false)
  })

  it('builds candidates only for the explicitly selected encoder policy', () => {
    expect(buildCandidateLadder('hevc', 'software').every(item => item.encoder === 'x265')).toBe(true)
    expect(buildCandidateLadder('hevc', 'hardware', 'nvenc_h265').every(item => item.encoder === 'nvenc_h265')).toBe(true)
  })

  it('uses codec-specific quality domains for QSV and keeps quality points independent of presets', () => {
    const ladder = buildCandidateLadder('hevc', 'hardware', 'qsv_h265')
    const qualities = new Set(ladder.map(item => item.quality))
    expect(qualities).toContain(14)
    expect(qualities).toContain(26)
    for (const preset of new Set(ladder.map(item => item.preset))) {
      expect(new Set(ladder.filter(item => item.preset === preset).map(item => item.quality))).toEqual(qualities)
    }
    expect([...new Set(buildCandidateLadder('av1', 'software').map(item => item.quality))]).toEqual([1, 18, 24, 32, 40, 63])
  })

  it('selects a playback compatible candidate even when a smaller encode passes quality', () => {
    const compatible = candidate({ outputBytes: 100 })
    expect(selectMeasuredCandidate('balanced', [candidate({ outputBytes: 80, playbackBlockers: ['Target cannot play this output'] }), compatible])).toBe(compatible)
  })

  it('distinguishes incompatibility and quality rejection from a proven size miss', () => {
    const blocked = candidate({ playbackBlockers: ['Target cannot play this output'] })
    const incomplete = candidate({ incompleteMeasurement: true })
    const rejected = candidate({ qualityRejectedReason: 'Measured quality rejected' })
    const oversized = candidate({ outputBytes: 120, sampledDurationSeconds: 30 })
    for (const [rows, decisionStatus] of [
      [[blocked], 'incompatible'],
      [[incomplete], 'incompatible'],
      [[blocked, rejected], 'quality_threshold_unmet'],
      [[blocked, oversized], 'no_positive_savings'],
    ] as const) {
      expect(() => selectMeasuredCandidate('balanced', [...rows], 3)).toThrowError(expect.objectContaining({ decisionStatus }))
    }
  })

  it('allows equal size, rejects larger outputs, and breaks quality ties by size', () => {
    const positiveSaving = candidate({ outputBytes: 89, sampledDurationSeconds: 30 })
    const equalSize = candidate({ outputBytes: 90, sampledDurationSeconds: 30 })
    const larger = candidate({ outputBytes: 120, sampledDurationSeconds: 30, vmafMean: 99, vmafP5: 98 })

    expect(selectMeasuredCandidate('balanced', [equalSize, larger, positiveSaving], 3)).toBe(positiveSaving)
    expect(getNonDominatedMeasuredCandidates('balanced', [equalSize, larger, positiveSaving], 3)).toEqual([positiveSaving])
    const higherQualityAtCeiling = { ...equalSize, vmafP5: 94 }
    expect(selectMeasuredCandidate('balanced', [higherQualityAtCeiling, larger, positiveSaving], 3)).toBe(higherQualityAtCeiling)
    expect(bestInBudgetOptimStreamObservation([higherQualityAtCeiling, larger, positiveSaving], 3)).toBe(higherQualityAtCeiling)
    expect(bestInBudgetOptimStreamObservation([larger], 3)).toBeUndefined()
    expect(bestInBudgetOptimStreamObservation([higherQualityAtCeiling], undefined)).toBeUndefined()
  })

  it('uses scoped calibration to change the first measured quality while preserving final measurement authority', () => {
    const domain = [10, 14, 18, 24, 30].map(quality => ({ encoder: 'nvenc_h265', gpuId: 'nvidia', preset: 'p6', quality }))
    const entry = {
      scopeKey: 'library-A/HDR10/profile-1', sourceCodec: 'H.264', targetCodec: 'hevc' as const,
      ...domain[3], outputBytesPerSecond: 80 / 30, vmafMean: 95, vmafP5: 92, cambiMean: 0, trainingCount: 2, holdoutCount: 2, measuredAt: new Date().toISOString(),
    }
    expect(nextCandidateSearch(domain, [], 'balanced')).toEqual([domain[2]])
    expect(nextCandidateSearch(domain, [], 'balanced', 2, { entries: scopedCalibrationEntries([entry], entry.scopeKey), targetCodec: 'hevc', maximumOutputBytesPerSecond: 3 })).toEqual([domain[3]])
    expect(nextCandidateSearch(domain, [], 'balanced', 2, { entries: scopedCalibrationEntries([entry], 'library-B/SDR/profile-2'), targetCodec: 'hevc', maximumOutputBytesPerSecond: 3 })).toEqual([domain[2]])
    const rejected = candidate({ ...domain[3], vmafP5: 80, outputBytes: 40 })
    const accepted = candidate({ ...domain[0], outputBytes: 100 })
    expect(nextCandidateSearch(domain, [rejected], 'balanced', 2, { entries: [entry], targetCodec: 'hevc', maximumOutputBytesPerSecond: 3 })).toEqual([domain[0]])
    expect(selectMeasuredCandidate('balanced', [rejected, accepted])).toBe(accepted)
  })

  it('learns profile choices from the same independently validated frontier', () => {
    const candidates = [
      candidate({ quality: 18, outputBytes: 90, vmafMean: 97, vmafP5: 95 }),
      candidate({ quality: 22, outputBytes: 80, vmafMean: 95, vmafP5: 92 }),
      candidate({ quality: 26, outputBytes: 70, vmafMean: 93, vmafP5: 88 }),
    ]
    const evidence: CalibrationCandidateEvidence[] = [1, 2, 3, 4].flatMap(mediaItemId =>
      candidates.map(measuredCandidate => ({
        scopeKey: 'scope-a', sourceCodec: 'H.264', targetCodec: 'hevc', role: mediaItemId <= 2 ? 'calibration' : 'holdout',
        mediaItemId, measuredCandidate, preflightValidated: true, maximumOutputBytesPerSecond: 10,
      })))
    const timestamp = new Date().toISOString()
    const entries = buildValidatedCalibrationEntries(evidence, timestamp)
    const coverage = summarizeCalibrationCoverage([...evidence, { scopeKey: 'failed-scope' }, { scopeKey: 'failed-scope' }], entries)
    expect(coverage.observedScopeCount).toBe(2)
    expect(coverage.validatedScopeCount).toBe(1)
    expect(coverage.uncoveredScopes).toEqual(['failed-scope'])
    expect(coverage.missingProfiles).toEqual([])
    expect(coverage.candidateObservations).toBe(evidence.length)
    expect(coverage.recordedSampleSeconds).toEqual({ total: evidence.length * 30, observations: evidence.length })
    expect(coverage.recordedEncodeMs.observations).toBe(0)
    expect(buildValidatedCalibrationEntries(evidence.map(entry => ({ ...entry, sourceCodec: 'H.265' })), timestamp)).toEqual([])
    expect(buildValidatedCalibrationEntries(evidence.map((entry, index) => index === 0 ? { ...entry, sourceCodec: 'AV1' } : entry), timestamp)).toEqual([])
    expect(entries).toHaveLength(3)
    const domain = candidates.map(({ encoder, preset, quality }) => ({ encoder, preset, quality }))
    for (const [profile, quality] of [['transparent', 18], ['balanced', 22], ['maximum_savings', 26]] as const) {
      expect(nextCandidateSearch(domain, [], profile, 5, { entries, targetCodec: 'hevc', maximumOutputBytesPerSecond: 10 })[0].quality).toBe(quality)
    }
    expect(buildValidatedCalibrationEntries(evidence.filter(entry => entry.mediaItemId < 3), timestamp)).toEqual([])
    const missing = evidence.filter(entry => !(entry.mediaItemId === 4 && entry.measuredCandidate.quality === 26))
    expect(buildValidatedCalibrationEntries(missing, timestamp).some(entry => entry.quality === 26)).toBe(false)
    const failed = evidence.map(entry => entry.mediaItemId === 4 && entry.measuredCandidate.quality === 26
      ? { ...entry, measuredCandidate: { ...entry.measuredCandidate, playbackBlockers: ['incompatible'] } } : entry)
    expect(buildValidatedCalibrationEntries(failed, timestamp).some(entry => entry.quality === 26)).toBe(false)
    const limits = [1000, 4000, 2000, 3000]
    const bounded = buildValidatedCalibrationEntries(evidence.map(entry => ({ ...entry, rateLimit: limits[entry.mediaItemId! - 1] })), timestamp)
    expect(scopedCalibrationEntries(bounded, 'scope-a', { [candidates[0].encoder]: 2500 }).length).toBeGreaterThan(0)
    expect(scopedCalibrationEntries(bounded, 'scope-a', { [candidates[0].encoder]: 1500 })).toEqual([])
    expect(scopedCalibrationEntries(bounded, 'scope-a', { [candidates[0].encoder]: 3500 })).toEqual([])
    expect(scopedCalibrationEntries(bounded, 'scope-a')).toEqual([])
    const mixed = buildValidatedCalibrationEntries([...evidence.map(entry => ({ ...entry, measuredCandidate: { ...entry.measuredCandidate, encoder: 'x265', gpuId: undefined }, rateLimit: limits[entry.mediaItemId! - 1] })), ...evidence.map(entry => ({ ...entry, measuredCandidate: { ...entry.measuredCandidate, encoder: 'nvenc_h265', gpuId: 'nvidia' } }))], timestamp)
    expect(mixed).toHaveLength(6)
    expect(scopedCalibrationEntries(mixed, 'scope-a', { x265: 2500 })).toHaveLength(6)
    expect(scopedCalibrationEntries(mixed, 'scope-a', { x265: 1500 }).every(entry => entry.encoder === 'nvenc_h265')).toBe(true)
    expect(scopedCalibrationEntries(mixed, 'scope-a', { x265: 1500 })).toHaveLength(3)
  })

  it('validates persisted calibration entries without accepting incomplete evidence', () => {
    expect(isValidOptimizationCalibrationEntry({
      scopeKey: 'library-A/SDR/profile-1', sourceCodec: 'H.264', targetCodec: 'hevc', encoder: 'x265', preset: 'medium', quality: 22,
      outputBytesPerSecond: 100 / 30, vmafMean: 95, vmafP5: 92, cambiMean: 0, trainingCount: 2, holdoutCount: 2, measuredAt: new Date().toISOString(),
    })).toBe(true)
    expect(isValidOptimizationCalibrationEntry({ sourceCodec: 'H.264', targetCodec: 'hevc' })).toBe(false)
  })

  it('classifies an exhausted search without positive savings separately from quality rejection', () => {
    const candidates = [candidate({ outputBytes: 91, sampledDurationSeconds: 30 })]

    expect(() => selectMeasuredCandidate('balanced', candidates, 3)).toThrowError(expect.objectContaining({ decisionStatus: 'no_positive_savings' }))
  })

  it('compares equivalent rates instead of absolute bytes across unequal sample durations', () => {
    const short = candidate({ outputBytes: 60, sampledDurationSeconds: 10, encodingDurationMs: 1000 })
    const long = candidate({ outputBytes: 90, sampledDurationSeconds: 30, encodingDurationMs: 1500 })
    expect(selectMeasuredCandidate('balanced', [short, long])).toBe(long)
    expect(getNonDominatedMeasuredCandidates('balanced', [short, long])).toEqual([long])
  })

  it('ranks equal-rate frontier candidates like selection regardless of arrival order', () => {
    const slower = candidate({ quality: 18, outputBytes: 100, vmafMean: 99, encodingDurationMs: 300 })
    const faster = candidate({ quality: 22, outputBytes: 100, vmafMean: 97, encodingDurationMs: 150 })
    expect(getNonDominatedMeasuredCandidates('balanced', [slower, faster])).toEqual([slower, faster])
    expect(selectMeasuredCandidate('balanced', [slower, faster])).toBe(slower)

    const tiedFirst = candidate({ quality: 18, outputBytes: 100, encodingDurationMs: 150 })
    const tiedSecond = candidate({ quality: 22, outputBytes: 100, encodingDurationMs: 150 })
    const ordered = getNonDominatedMeasuredCandidates('balanced', [tiedFirst, tiedSecond])
    expect(getNonDominatedMeasuredCandidates('balanced', [tiedSecond, tiedFirst])).toEqual(ordered)
    expect(selectMeasuredCandidate('balanced', [tiedSecond, tiedFirst])).toBe(ordered[0])
  })

  it('retains fast and high-quality choices under the size ceiling, with comparable known encode times', () => {
    const fast = candidate({ quality: 24, outputBytes: 90, encodingDurationMs: 300 })
    const high = candidate({ quality: 20, outputBytes: 80, vmafP5: 96, encodingDurationMs: 3000 })
    const dominated = candidate({ quality: 26, outputBytes: 45, sampledDurationSeconds: 15, encodingDurationMs: 200 })
    const oversized = candidate({ quality: 16, outputBytes: 91, vmafP5: 99, encodingDurationMs: 10 })
    const untimed = candidate({ quality: 18, outputBytes: 30, vmafP5: 100 })
    expect(inBudgetOptimStreamTradeoffs([fast, high, dominated, oversized, untimed], 3)).toEqual([high, fast])
    expect(inBudgetOptimStreamTradeoffs([fast], undefined)).toEqual([])
  })

  it('retains non-dominated measured choices across size, quality, and encode time', () => {
    const smaller = candidate({ outputBytes: 80, encodingDurationMs: 1200 })
    const higherFidelity = candidate({ outputBytes: 100, vmafMean: 98, vmafP5: 96, encodingDurationMs: 1800 })
    const dominated = candidate({ outputBytes: 110, vmafMean: 96, vmafP5: 94, encodingDurationMs: 2200 })

    expect(getNonDominatedMeasuredCandidates('balanced', [dominated, higherFidelity, smaller]))
      .toEqual([higherFidelity, smaller])
  })

  it('uses symmetric VMAF only for comparable native source grain and keeps raw rejection', () => {
    const basis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100,
      qualityContract: 'calibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } as const
    const window = (vmafP5: number, signalledFrames?: number) => ({
      sampleIndex: 0,
      source: { status: 'measured' as const, ...(signalledFrames === undefined ? {} : { signalledFrames }), sourceRemoved: { frames: 24, bitDepth: 8 as const,
        normalizedRms: { y: .01, u: .005, v: .005 } } },
      structural: { frames: 24, vmafP5, vmafMean: vmafP5, cambiMean: 0 },
      acceptanceEvaluated: false as const,
    })
    const raw = candidate({ metricBasis: basis, quality: 20, vmafP5: 97, grainDiagnostics: [window(92, 2)] })
    const filtered = candidate({ metricBasis: basis, quality: 22, vmafP5: 94, grainDiagnostics: [window(96, 2)] })
    const ambiguous = { ...filtered, grainDiagnostics: [{ ...window(96), source: { ...window(96).source, sourceRemoved: { ...window(96).source.sourceRemoved, frames: 0 } } }] }
    expect(optimStreamGrainRankingBasis([raw, filtered])).toMatchObject({ mode: 'symmetric-filtered', grainSimilarityEvaluated: false })
    expect(selectMeasuredCandidate('balanced', [raw, filtered])).toBe(filtered)
    const unclassifiedRaw = { ...raw, grainDiagnostics: [window(92)] }
    const unclassifiedFiltered = { ...filtered, grainDiagnostics: [window(96)] }
    expect(optimStreamGrainRankingBasis([unclassifiedRaw, unclassifiedFiltered])).toMatchObject({ mode: 'symmetric-filtered', grainSimilarityEvaluated: false })
    expect(selectMeasuredCandidate('balanced', [unclassifiedRaw, unclassifiedFiltered])).toBe(unclassifiedFiltered)
    expect(optimStreamGrainRankingBasis([raw, ambiguous])).toMatchObject({ mode: 'primary-reference', grainSimilarityEvaluated: false })
    expect(selectMeasuredCandidate('balanced', [raw, ambiguous])).toBe(raw)
    expect(selectMeasuredCandidate('balanced', [raw, { ...filtered, qualityRejectedReason: 'Raw reference rejected' }])).toBe(raw)

    // The economically excluded row still belongs to the comparison cohort.
    // Its ambiguous grain evidence must not switch only the Pareto filter to structural scoring.
    const bestRaw = { ...raw, outputBytes: 60, vmafMean: 99, encodingDurationMs: 1000 }
    const lesserRaw = { ...filtered, outputBytes: 70, vmafMean: 96, encodingDurationMs: 1000 }
    const uneconomic = { ...ambiguous, quality: 24, outputBytes: 89, encodingDurationMs: 300000 }
    const choices = inBudgetOptimStreamChoices([bestRaw, lesserRaw, uneconomic], 3,
      { sourceDurationSeconds: 1000, bytesPerComputeSecond: 1 })
    expect(choices).toHaveLength(1)
    expect(choices[0].objectives).toEqual(['highest-quality', 'balanced', 'smallest-file'])
    expect(choices[0].candidate.quality).toBe(bestRaw.quality)
  })

  it('keeps a dominated but eligible tuning point available for independent finalist audit', () => {
    const front = candidate({ quality: 20, outputBytes: 70, vmafMean: 98, vmafP5: 95, encodingDurationMs: 100 })
    const alternate = candidate({ quality: 22, outputBytes: 80, vmafMean: 96, vmafP5: 93, encodingDurationMs: 200 })
    const oversized = candidate({ quality: 10, outputBytes: 100, vmafMean: 99, vmafP5: 98, encodingDurationMs: 100 })
    expect(getNonDominatedMeasuredCandidates('balanced', [alternate, oversized, front], 3)).toEqual([front])
    expect(rankAlternativeMeasuredFinalists([alternate, oversized, front], 3)).toEqual([front, alternate])
  })

  it('does not index incomplete observations as pass/fail bracket endpoints', () => {
    const domain = [18, 22, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const complete = candidate({ ...domain[0], vmafMean: 99, vmafP5: 98 })
    const incomplete = candidate({ ...domain[1], incompleteMeasurement: true })
    const attempted = new Set([candidateEncodingKey(complete), candidateEncodingKey(incomplete)])
    expect(nextCandidateSearch(domain, [complete, incomplete], 'balanced', Infinity, undefined, attempted)).toEqual([domain[2]])
  })

  it('keeps interleaved device families ordered and skips a family outside the explicit proposal subset', () => {
    const first = { encoder: 'nvenc_h265', gpuId: 'a', preset: 'p4', quality: 18 }
    const other = { encoder: 'qsv_h265', gpuId: 'b', preset: 'medium', quality: 18 }
    const domain = [first, other, { ...first, quality: 22 }, { ...other, quality: 22 },
      { ...first, quality: 26 }, { ...other, quality: 26 }]
    expect(nextCandidateSearch(domain, [], 'balanced')).toEqual([domain[2]])
    expect(nextCandidateSearch(domain, [], 'balanced', Infinity, undefined, undefined, undefined,
      new Set([candidateEncodingKey(domain[3])]))).toEqual([domain[3]])
    expect(nextCandidateSearch(domain, [], 'balanced', Infinity, undefined,
      new Set([candidateEncodingKey(first)]))).toEqual([domain[3]])
  })

  it('starts at the configured middle quality, then expands to endpoints and refines the selected profile boundary', () => {
    const domain: CandidateEncodingParameters[] = [18, 22, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    expect(nextCandidateSearch(domain, [], 'balanced')).toEqual([domain[1]])
    const middle = candidate({ quality: 22, vmafMean: 95, vmafP5: 92 })
    expect(nextCandidateSearch(domain, [middle], 'balanced')).toEqual([domain[2]])
    const endpoints = [candidate({ quality: 18, vmafMean: 97, vmafP5: 95 }), candidate({ quality: 26, vmafMean: 92, vmafP5: 88 })]
    expect(nextCandidateSearch(domain, [middle, ...endpoints], 'balanced')).toEqual([{ encoder: 'x265', preset: 'medium', quality: 24 }])
  })

  it('uses integers inside the active pass/fail bracket and enumerates a contradictory bracket', () => {
    const domain: CandidateEncodingParameters[] = Array.from({ length: 9 }, (_, quality) => ({ encoder: 'x265', preset: 'medium', quality: quality + 18 }))
    const measured = [candidate({ quality: 18, vmafMean: 97, vmafP5: 95 }), candidate({ quality: 26, vmafMean: 92, vmafP5: 88 })]
    expect(nextCandidateSearch(domain, measured, 'balanced')).toEqual([domain[4]])
    const contradictory = [measured[0], candidate({ quality: 22, vmafMean: 98, vmafP5: 96 }), measured[1]]
    expect(nextCandidateSearch(domain, contradictory, 'balanced')).toEqual([domain[2]])
  })

  it('bounds contradictory quality measurements instead of enumerating every integer quality', () => {
    const domain: CandidateEncodingParameters[] = [18, 22, 26, 30, 34].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const measured = [
      candidate({ quality: 18, vmafMean: 97, vmafP5: 95 }),
      candidate({ quality: 22, vmafMean: 98, vmafP5: 96 }),
      candidate({ quality: 26, vmafMean: 92, vmafP5: 88 }),
    ]
    expect(nextCandidateSearch(domain, measured, 'balanced')).toHaveLength(1)
    const next = nextCandidateSearch(domain, [
      ...measured,
      candidate({ quality: 20, vmafMean: 96, vmafP5: 94 }),
      candidate({ quality: 24, vmafMean: 94, vmafP5: 90 }),
    ], 'balanced')
    expect(next).toEqual([])
  })

  it('retains the NVIDIA device when contradictory scores select an off-ladder midpoint', () => {
    const device = { encoder: 'nvenc_h265', gpuId: 'nvidia-device', preset: 'p6' }
    const domain = [18, 24, 30].map(quality => ({ ...device, quality }))
    const measured = [
      candidate({ ...device, quality: 18, vmafMean: 93.18, vmafP5: 83.99 }),
      candidate({ ...device, quality: 24, vmafMean: 92, vmafP5: 84.08 }),
    ]
    expect(nextCandidateSearch(domain, measured, 'balanced')).toEqual([{ ...device, quality: 21 }])
  })

  it('chooses one calibrated preset per verified device without expanding automatic search', () => {
    const devices = [{ encoder: 'nvenc_h265', gpuId: 'nvidia-a' }, { encoder: 'nvenc_h265', gpuId: 'nvidia-b' }]
    const prior = { scopeKey: 'scope', sourceCodec: 'H.264', targetCodec: 'hevc' as const, encoder: 'nvenc_h265', gpuId: 'nvidia-a',
      preset: 'p7', quality: 24, outputBytesPerSecond: 2, vmafMean: 95, vmafP5: 92, cambiMean: 0,
      trainingCount: 2, holdoutCount: 1, measuredAt: '2026-11-29' }
    const domain = (entries: typeof prior[], profile: 'balanced' | 'transparent' = 'balanced', ceiling = 3) =>
      buildCandidateLadder('hevc', 'automatic', undefined, devices, { entries, profile, maximumOutputBytesPerSecond: ceiling })
    const selected = domain([prior])
    expect(new Set(selected.filter(item => item.gpuId === 'nvidia-a').map(item => item.preset))).toEqual(new Set(['p7']))
    expect(new Set(selected.filter(item => item.gpuId === 'nvidia-b').map(item => item.preset))).toEqual(new Set(['p6']))
    expect(selected).toHaveLength(domain([]).length)
    expect(eligibleCalibrationSeeds(selected, [prior], 'balanced', 'hevc', 3)).toEqual([{ encoder: 'nvenc_h265', gpuId: 'nvidia-a', preset: 'p7', quality: 24 }])
    const nativeLane = selected.map(point => ({ ...point, measuredBitDepth: 8 as const }))
    const alternate = selected.map(point => ({ ...point, measuredBitDepth: 10 as const }))
    const controlled = nativeLane.map(point => ({ ...point, measuredEncoderControl: 'spatial-aq-on' as const }))
    expect(eligibleCalibrationSeeds([...alternate, ...controlled, ...nativeLane], [prior], 'balanced', 'hevc', 3, 8))
      .toEqual([{ encoder: 'nvenc_h265', gpuId: 'nvidia-a', preset: 'p7', quality: 24, measuredBitDepth: 8 }])
    expect(eligibleCalibrationSeeds(selected, [prior], 'balanced', 'hevc', 2)).toEqual([])
    expect(eligibleCalibrationSeeds(selected, [prior], 'transparent', 'hevc', 3)).toEqual([])
    expect(eligibleCalibrationSeeds(domain([]), [prior], 'balanced', 'hevc', 3)).toEqual([])
    expect(nextCandidateSearch(selected, [], 'balanced', 5, { entries: [prior], targetCodec: 'hevc', maximumOutputBytesPerSecond: 3 })[0]).toMatchObject({ gpuId: 'nvidia-a', preset: 'p7', quality: 24 })
    expect(domain([prior], 'transparent')).toEqual(domain([]))
    expect(domain([prior], 'balanced', 2)).toEqual(domain([]))
    expect(domain([{ ...prior, preset: 'unsupported' }])).toEqual(domain([]))
    expect(domain([{ ...prior, gpuId: 'other-device' }])).toEqual(domain([]))
    const baseline = domain([])
    const seed = (entries: OptimizationCalibrationEntry[], maximumOutputBytesPerSecond = 3) =>
      nextCandidateSearch(baseline, [], 'balanced', 5, { entries, targetCodec: 'hevc', maximumOutputBytesPerSecond })
    const middlePresetPrior = { ...prior, preset: 'p6', quality: 23 }
    expect(seed([middlePresetPrior])[0]).toMatchObject({ gpuId: 'nvidia-a', preset: 'p6', quality: 23 })
    for (const rejected of [
      { ...middlePresetPrior, outputBytesPerSecond: 3 },
      { ...middlePresetPrior, outputBytesPerSecond: 4 },
      { ...middlePresetPrior, targetCodec: 'av1' as const },
      { ...middlePresetPrior, quality: 23.5 },
      { ...middlePresetPrior, quality: 999 },
      { ...middlePresetPrior, vmafP5: 91 },
      { ...middlePresetPrior, gpuId: 'other-device' },
    ]) expect(seed([rejected])).toEqual(seed([]))
    expect(buildCandidateLadder('hevc', 'hardware', 'nvenc_h265', undefined, { entries: [prior], profile: 'balanced', maximumOutputBytesPerSecond: 3 }))
      .toEqual(buildCandidateLadder('hevc', 'hardware', 'nvenc_h265'))
  })

  it('replays per-device calibration across inventory changes but quarantines unverifiable legacy runtime scopes', () => {
    const context = { sourceId: 'source-a', libraryId: 'library-a', mediaType: 'tv', sourceCodec: 'h264', targetCodec: 'hevc' }
    const currentScope = JSON.stringify(context)
    const legacyScope = JSON.stringify({ ...context, capabilityFingerprint: 'old-whole-machine-runtime' })
    const prior = (encoder: string, gpuId: string, preset: string): OptimizationCalibrationEntry => ({
      scopeKey: legacyScope, sourceCodec: 'H.264', targetCodec: 'hevc', encoder, gpuId, preset, quality: 24,
      outputBytesPerSecond: 20, vmafMean: 95, vmafP5: 92, cambiMean: 0,
      trainingCount: 2, holdoutCount: 1, measuredAt: '2026-12-05',
    })
    const nvidiaPoint = { encoder: 'nvenc_h265', gpuId: 'nvidia-5070ti', preset: 'p7', quality: 24 }
    const qsvPoint = { encoder: 'qsv_h265', gpuId: 'intel-uhd770', preset: 'veryslow', quality: 24 }
    const currentInventory = [nvidiaPoint, qsvPoint]
    const nvidia = { ...prior('nvenc_h265', 'nvidia-5070ti', 'p7'), scopeKey: currentScope, deviceFingerprint: 'nvidia-driver-a' }
    const intel = { ...prior('qsv_h265', 'intel-uhd770', 'veryslow'), scopeKey: currentScope, deviceFingerprint: 'intel-driver-a' }
    const currentDeviceFingerprints = {
      [candidateDeviceKey(nvidiaPoint)]: 'nvidia-driver-a',
      [candidateDeviceKey(qsvPoint)]: 'intel-driver-a',
    }
    const restored = scopedCalibrationEntries([nvidia, intel], currentScope, {}, currentDeviceFingerprints, 'new-whole-machine-runtime')
    expect(restored).toEqual([nvidia, intel])
    expect(scopedCalibrationEntries([prior('nvenc_h265', 'nvidia-5070ti', 'p7')], currentScope, {}, currentDeviceFingerprints, 'new-whole-machine-runtime')).toEqual([])
    expect(scopedCalibrationEntries([prior('nvenc_h265', 'nvidia-5070ti', 'p7')], currentScope, {}, currentDeviceFingerprints, 'old-whole-machine-runtime'))
      .toEqual([prior('nvenc_h265', 'nvidia-5070ti', 'p7')])
    expect(eligibleCalibrationSeeds(currentInventory, restored, 'balanced', 'hevc', 100))
      .toEqual([nvidiaPoint, qsvPoint])
    // A newly detected device gets its own live probes; it does not erase the
    // unchanged NVIDIA prior. A removed device cannot seed the current search.
    const deviceAdded = scopedCalibrationEntries([nvidia, intel], currentScope, {}, {
      [candidateDeviceKey(nvidiaPoint)]: 'nvidia-driver-a', [candidateDeviceKey(qsvPoint)]: 'intel-driver-b',
    }, 'another-whole-machine-runtime')
    expect(eligibleCalibrationSeeds(currentInventory, deviceAdded, 'balanced', 'hevc', 100)).toEqual([nvidiaPoint])
    expect(eligibleCalibrationSeeds([nvidiaPoint], restored, 'balanced', 'hevc', 100)).toEqual([nvidiaPoint])
  })

  it('plans verified hardware and software in Automatic and honors explicit overrides', () => {
    const devices = [{ encoder: 'x265' }, { encoder: 'nvenc_h265', gpuId: 'nvidia' }, { encoder: 'qsv_h265', gpuId: 'intel' }]
    const set = (rows: CandidateEncodingParameters[]) => [...new Set(rows.map(row => row.encoder))]
    expect(set(buildAvailableCandidateLadder('hevc', 'automatic', devices))).toEqual(['nvenc_h265', 'qsv_h265', 'x265'])
    expect(set(buildAvailableCandidateLadder('hevc', 'software', devices))).toEqual(['x265'])
    expect(set(buildAvailableCandidateLadder('hevc', 'hardware', devices, 'intel'))).toEqual(['qsv_h265'])
    expect(buildAvailableCandidateLadder('hevc', 'hardware', devices, 'missing')).toEqual([])
    expect(set(buildAvailableCandidateLadder('hevc', 'automatic', [devices[0]]))).toEqual(['x265'])
  })

  it('joint comparison keeps hardware and software as independent legal preset families', () => {
    const hevc = [{ encoder: 'nvenc_h265', gpuId: 'gpu-a' }, { encoder: 'qsv_h265', gpuId: 'gpu-b' }, { encoder: 'x265' }]
    const av1 = [{ encoder: 'nvenc_av1', gpuId: 'gpu-a' }, { encoder: 'svt_av1' }]
    const both = [...buildJointComparisonLadder('hevc', hevc), ...buildJointComparisonLadder('av1', av1)]
    for (const device of [...hevc, ...av1]) {
      const families = new Set(both.filter(point => point.encoder === device.encoder && point.gpuId === device.gpuId).map(candidateFamilyKey))
      expect(families.size).toBeGreaterThan(1)
    }
    expect(new Set(both.map(candidateEncodingKey)).size).toBe(both.length)
    expect(buildJointComparisonLadder('hevc', [])).toEqual([])
  })

  it('keeps optional NVENC HEVC constant-QP coordinates separate from CQ and durable calibration', () => {
    const device = { encoder: 'nvenc_h265', gpuId: 'nvidia' }
    const joint = buildJointComparisonLadder('hevc', [device])
    const mode = joint.filter(point => point.measuredRateControlMode)
    expect(mode.map(point => [point.preset, point.quality])).toEqual([['p6', 14], ['p6', 18], ['p6', 20], ['p6', 22]])
    expect(buildJointComparisonLadder('av1', [{ ...device, encoder: 'nvenc_av1' }]).some(point => point.measuredRateControlMode)).toBe(false)
    const cq = { ...device, preset: 'p6', quality: 14 }
    expect(candidateEncodingKey(cq)).toBe(JSON.stringify(['nvenc_h265', 'nvidia', 'p6', 14]))
    expect(candidateFamilyKey(cq)).not.toBe(candidateFamilyKey(mode[0]))
    expect(candidateEncodingKey(cq)).not.toBe(candidateEncodingKey(mode[0]))
    expect(nextCandidateSearch(mode, [candidate(cq)], 'balanced')).toEqual([mode[1]])
    const centerMiss = candidate({ ...mode[1], vmafP5: 90 })
    expect(nextCandidateSearch(mode, [centerMiss], 'balanced')).toEqual([mode[0]])
    expect(nextCandidateSearch(mode, [centerMiss, candidate({ ...mode[0], vmafP5: 90 })], 'balanced')).toEqual([mode[2]])
    const centerPass = candidate({ ...mode[1], vmafP5: 93 })
    expect(nextCandidateSearch(mode, [centerPass], 'balanced')).toEqual([mode[3]])
    expect(nextCandidateSearch(mode, [centerPass, candidate({ ...mode[3], vmafP5: 91 })], 'balanced')).toEqual([mode[2]])
    const measurements = mode.map(point => candidate({ ...point, vmafP5: 93 }))
    expect(nextCandidateSearch(mode, measurements, 'balanced')).toEqual([])
    expect(isMeasuredCandidateValidForCalibration(measurements[0])).toBe(false)
    expect(selectMeasuredCandidate('balanced', [candidate({ ...cq, outputBytes: 100 }), measurements[0]], 10).measuredRateControlMode).toBe('nvenc-hevc-constqp')
  })

  it('uses one representative preset automatically and all configured presets when hardware is explicitly selected', () => {
    const automatic = buildCandidateLadder('hevc', 'automatic', 'nvenc_h265')
    expect(new Set(automatic.map(item => item.preset)).size).toBe(1)
    expect(new Set(buildCandidateLadder('hevc', 'hardware', 'nvenc_h265').map(item => item.preset)).size).toBeGreaterThan(1)
  })

  it.each([
    ['qsv_h265', 6],
    ['nvenc_h265', 1],
  ] as const)('tests a stronger HEVC setting for %s when the first sample misses quality', (encoder, strongestQuality) => {
    const domain = buildCandidateLadder('hevc', 'automatic', undefined, [{ encoder, gpuId: 'device' }])
    const [initial] = nextCandidateSearch(domain, [], 'balanced')
    const rejected = candidate({ ...initial, vmafP5: 87 })
    expect(nextCandidateSearch(domain, [rejected], 'balanced')).toEqual([{ ...initial, quality: strongestQuality }])
  })

  it('gives unmeasured hardware families a seed before refining an already sampled family', () => {
    const hardware = [
      { encoder: 'nvenc_h265', gpuId: 'gpu-a', preset: 'p6' },
      { encoder: 'nvenc_h265', gpuId: 'gpu-a', preset: 'p7' },
      { encoder: 'nvenc_h265', gpuId: 'gpu-b', preset: 'p6' },
    ]
    const domain = [...hardware, { encoder: 'x265', preset: 'medium' }]
      .flatMap(family => [18, 22, 26].map(quality => ({ ...family, quality })))
    const first = candidate({ ...hardware[0], quality: 22, vmafP5: 85 })
    const second = candidate({ ...hardware[1], quality: 22, vmafP5: 85 })
    const third = candidate({ ...hardware[2], quality: 22, vmafP5: 85 })
    expect(nextCandidateSearch(domain, [first], 'balanced')).toEqual([domain[4]])
    expect(nextCandidateSearch(domain, [first, second], 'balanced')).toEqual([domain[7]])
    expect(nextCandidateSearch(domain, [first, second, third], 'balanced')).toEqual([domain[0]])
  })

  it('moves to the next preset after adaptively completing the earlier preset domain', () => {
    const domain: CandidateEncodingParameters[] = ['medium', 'slow'].flatMap(preset => [18, 22, 26].map(quality => ({ encoder: 'x265', preset, quality })))
    const medium = [18, 20, 22, 24, 26].map(quality => candidate({ preset: 'medium', quality, vmafMean: 90, vmafP5: 85 }))
    expect(nextCandidateSearch(domain, medium, 'balanced')).toEqual([domain[4]])
    expect(nextCandidateSearch(domain, [candidate({ preset: 'medium', quality: 22 })], 'balanced')).toEqual([domain[2]])
  })

  it('uses the existing budget in each family even when early probes all fail or pass', () => {
    const families = ['hardware', 'x265'].flatMap(encoder => ['medium', 'slow'].map(preset => ({ encoder, preset })))
    const domain = families.flatMap(family => [18, 22, 26].map(quality => ({ ...family, quality })))
    const measured: MeasuredCandidate[] = []
    const budget = 5
    for (let index = 0; index < families.length * budget; index++) {
      const [next] = nextCandidateSearch(domain, measured, 'balanced', budget)
      expect(next).toMatchObject(families[Math.floor(index / budget)])
      expect(measured.map(candidateEncodingKey)).not.toContain(candidateEncodingKey(next))
      measured.push(candidate({ ...next, vmafP5: next.encoder === 'hardware' ? 85 : 94 }))
    }
    expect(nextCandidateSearch(domain, measured, 'balanced', budget)).toEqual([])
    expect(measured.slice(0, 5).map(point => point.quality)).toEqual([22, 18, 20, 19, 21])
    expect(measured.slice(10, 15).map(point => point.quality)).toEqual([22, 26, 18, 20, 24])
  })

  it('finds a feasible interior setting despite agreeing failed anchors, without enlarging the cap', () => {
    const domain = [18, 22, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const measured: MeasuredCandidate[] = []
    for (let index = 0; index < 5; index++) {
      const [next] = nextCandidateSearch(domain, measured, 'balanced', 5)
      measured.push(candidate({ ...next, vmafP5: next.quality === 20 ? 94 : 85 }))
    }
    expect(selectMeasuredCandidate('balanced', measured).quality).toBe(20)
    expect(nextCandidateSearch(domain, measured, 'balanced', 5)).toEqual([])
  })

  it('gives a responsive encoder the next probe when the latest observation repeats, without discarding coordinates', () => {
    const hevc = { encoder: 'nvenc_h265', gpuId: 'nvidia', preset: 'p6' }
    const av1 = { encoder: 'nvenc_av1', gpuId: 'nvidia', preset: 'p6' }
    const domain = [hevc, av1].flatMap(family => [10, 18, 26].map(quality => ({ ...family, quality })))
    const response = '1'.repeat(64)
    const result = (family: typeof hevc, quality: number, sampleResponseFingerprint?: string) =>
      candidate({ ...family, quality, sampleResponseFingerprint, incompleteMeasurement: true, vmafP5: 85 })
    const measured = [result(hevc, 18, response), result(av1, 18), result(hevc, 10, response)]

    expect(nextCandidateSearch(domain, measured, 'balanced', 3)).toEqual([{ ...av1, quality: 10 }])
    // Identical summary scores alone are not compared as equivalent sample evidence.
    expect(nextCandidateSearch(domain, [...measured.slice(0, 2), result(hevc, 10)], 'balanced', 3))
      .toEqual([{ ...hevc, quality: 14 }])
    expect(nextCandidateSearch(domain, measured, 'balanced', 3, undefined)).not.toEqual([])
    expect(nextCandidateSearch(domain, [...measured, result(av1, 10), result(av1, 26)], 'balanced', 3))
      .toEqual([{ ...hevc, quality: 14 }])
  })

  it('does not stop exploring presets when an earlier preset has an eligible result', () => {
    const domain: CandidateEncodingParameters[] = ['medium', 'slow'].flatMap(preset => [18, 22, 26].map(quality => ({ encoder: 'x265', preset, quality })))
    const medium = [18, 20, 22, 24, 26].map(quality => candidate({ preset: 'medium', quality, outputBytes: 70 }))

    expect(nextCandidateSearch(domain, medium, 'balanced')).toEqual([domain[4]])
  })

  it('replays the AV1 split-coverage rejection without interpreting partial p5 as a quality trend', () => {
    const family = { encoder: 'nvenc_av1', gpuId: 'gpu', preset: 'p6' }
    const domain = [24, 36, 48].map(quality => ({ ...family, quality }))
    const miss = (quality: number, vmafP5: number, sampledDurationSeconds: number) => candidate({
      ...family, quality, vmafP5, sampledDurationSeconds, incompleteMeasurement: true,
      qualityRejectedReason: 'Final p5 is mathematically impossible',
    })
    const measured = [miss(36, 90.86, 1.001)]
    expect(nextCandidateSearch(domain, measured, 'balanced')).toEqual([{ ...family, quality: 24 }])
    measured.push(miss(24, 90.71, 2.002))
    expect(nextCandidateSearch(domain, measured, 'balanced')).toEqual([{ ...family, quality: 30 }])
    measured.push(miss(30, 89, 1.001))
    expect(nextCandidateSearch(domain, measured, 'balanced')).toEqual([{ ...family, quality: 27 }])
    expect(() => selectMeasuredCandidate('balanced', measured)).toThrow('No complete comparable measured candidate')
  })

  it.each([24, 72])('uses the final zero-based p5 rank for %s expected frames', total => {
    const rank = Math.floor(total * 0.05)
    const floor = 92
    const tail = Array(rank).fill(floor - 0.01)
    expect(getImpossibleQualityReason('balanced', [...tail, floor], [], total)).toBeUndefined()
    expect(getImpossibleQualityReason('balanced', [...tail, floor - 0.01], [], total)).toContain('VMAF p5 cannot reach')
    const complete = [...tail, floor, ...Array(total - rank - 1).fill(100)].sort((a, b) => a - b)
    expect(complete[rank]).toBe(floor)
    expect(getImpossibleQualityReason('balanced', complete, [], total)).toBeUndefined()
    expect(() => getImpossibleQualityReason('balanced', Array(total + 1).fill(100), [], total)).toThrow()
  })

  it('rejects partial candidates only when the full-sample quality gate is mathematically impossible', () => {
    expect(getImpossibleQualityReason('balanced', Array(10).fill(0), [], 10)).toContain('VMAF mean cannot reach')
    expect(getImpossibleQualityReason('balanced', [80], [], 20)).toBeUndefined()
    expect(getImpossibleQualityReason('balanced', Array(2).fill(80), [], 20)).toContain('VMAF p5 cannot reach')
    expect(getImpossibleQualityReason('balanced', [], [9, 9, 9], 3)).toContain('CAMBI cannot reach')
  })

  it('excludes candidates marked as impossible from quality-passing selection', () => {
    expect(() => selectMeasuredCandidate('balanced', [candidate({ qualityRejectedReason: 'VMAF mean cannot reach 95' })]))
      .toThrow('No complete comparable measured candidate')
  })

  it('never selects a quality-passing candidate with incomplete measurement coverage', () => {
    expect(() => selectMeasuredCandidate('balanced', [candidate({ incompleteMeasurement: true })]))
      .toThrow('No complete comparable measured candidate')
  })

})

describe('findLongestContinuousLowVmafRun', () => {
  it('reports the longest contiguous below-profile-p5 run with frame timestamps', () => {
    expect(findLongestContinuousLowVmafRun('balanced', [93, 91, 90, 94, 91, 90, 89], [0, 1, 2, 3, 4, 5, 6])).toEqual({
      frameCount: 3,
      startTimestampSeconds: 4,
      endTimestampSeconds: 6,
      threshold: 92,
    })
  })

  it('does not treat an isolated low frame as a sustained run', () => {
    expect(findLongestContinuousLowVmafRun('balanced', [95, 91, 95], [10, 11, 12])).toEqual({
      frameCount: 1,
      startTimestampSeconds: 11,
      endTimestampSeconds: 11,
      threshold: 92,
    })
  })

  it('rejects mismatched frame evidence instead of inferring timestamps', () => {
    expect(() => findLongestContinuousLowVmafRun('balanced', [91], [])).toThrow('equal lengths')
  })
})

describe('selectCalibrationRepresentatives', () => {
  it('does not count alternate editions or unidentified episodes as independent training titles', () => {
    const common = { file_path: 'file', width: 1920, height: 1080, video_bitrate_kbps: 5000, video_frame_rate: 24 }
    const movies = [1, 2, 3].map(id => ({ ...common, id, type: 'movie' as const, tmdb_id: id <= 2 ? 'shared' : 'different' }))
    expect(selectCalibrationRepresentatives(movies, 4)).toHaveLength(2)
    const unknownEpisodes = [1, 2, 3].map(id => ({ ...common, id, type: 'episode' as const }))
    expect(selectCalibrationRepresentatives(unknownEpisodes, 4)).toEqual([])
  })

  it('separates known Dolby Vision profile, container and color space in inventory cohorts', () => {
    const item = { type: 'movie' as const, video_codec: 'HEVC', hdr_format: 'Dolby Vision', width: 1920, height: 1080, color_bit_depth: 10, video_frame_rate: 24, color_space: 'bt2020nc', dolby_vision_profile: 5, container: 'mkv' }
    expect(calibrationInventoryKey(item)).toBe(calibrationInventoryKey({ ...item, container: 'matroska' }))
    expect(calibrationInventoryKey(item)).not.toBe(calibrationInventoryKey({ ...item, dolby_vision_profile: 8 }))
    expect(calibrationInventoryKey(item)).not.toBe(calibrationInventoryKey({ ...item, container: 'mp4' }))
    expect(calibrationInventoryKey(item)).not.toBe(calibrationInventoryKey({ ...item, color_space: 'bt709' }))
  })
  it('is independent of database order and uses distinct titles spanning technical strata', () => {
    const media = [1, 2, 3, 4, 5, 6].map(id => ({
      id, type: 'episode' as const, series_identity_key: id <= 2 ? 'shared' : String(id),
      file_path: String(id), width: id <= 3 ? 1920 : 3840, height: id <= 3 ? 1080 : 2160,
      video_bitrate_kbps: id * 1000, video_frame_rate: 24,
    }))
    const result = selectCalibrationRepresentatives(media, 4)
    expect(selectCalibrationRepresentatives([...media].reverse(), 4)).toEqual(result)
    expect(new Set(result.map(entry => entry.item.series_identity_key)).size).toBe(4)
    expect(result[0].item.id).toBe(1)
    expect(result.at(-1)?.item.id).toBe(6)
    expect(result.filter(entry => entry.role === 'calibration')).toHaveLength(2)
  })
})

it('preserves distinct device, family and quality identities despite delimiters in GPU IDs', () => {
  const first = { encoder: 'enc', gpuId: 'a/b', preset: 'c', quality: 22 }
  const second = { encoder: 'enc/a', gpuId: 'b', preset: 'c', quality: 22 }
  expect(candidateDeviceKey(first)).not.toBe(candidateDeviceKey(second))
  expect(candidateFamilyKey(first)).not.toBe(candidateFamilyKey(second))
  expect(candidateEncodingKey(first)).not.toBe(candidateEncodingKey({ ...first, quality: 23 }))
  expect(candidateFamilyKey(first)).not.toBe(candidateFamilyKey({ ...first, measuredEncoderControl: 'spatial-aq-on' }))
  expect(candidateEncodingKey(first)).not.toBe(candidateEncodingKey({ ...first, measuredEncoderControl: 'spatial-aq-on' }))
  expect(candidateDeviceKey({ encoder: 'enc' })).not.toBe(candidateDeviceKey({ encoder: 'enc', gpuId: 'software' }))
})

describe('VMAF v1 model-qualified evidence', () => {
  const old: MeasuredCandidate = { encoder: 'x265', preset: 'medium', quality: 22, outputBytes: 100,
    sampledDurationSeconds: 1, vmafMean: 100, vmafP5: 100, cambiMean: 0, encodingDurationMs: 2 }
  const sdr: MeasuredCandidate = { ...old, metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } }
  const hdr: MeasuredCandidate = { ...old, metricBasis: { model: 'hdr_vmaf_v1.1.8_3d0h', domain: 'hdr10', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } }

  it('recommends native measured candidates without borrowing gates across models', () => {
    expect(selectMeasuredCandidate('balanced', [sdr])).toEqual(sdr)
    expect(() => selectMeasuredCandidate('balanced', [old, sdr])).toThrow('different VMAF models')
    expect(() => selectMeasuredCandidate('balanced', [sdr, hdr])).toThrow('different VMAF models')
    expect(getNonDominatedMeasuredCandidates('balanced', [old, sdr])).toEqual([])
    const calibratedSdr: MeasuredCandidate = { ...sdr, metricBasis: { ...sdr.metricBasis!, qualityContract: 'calibrated' } }
    expect(getNonDominatedMeasuredCandidates('balanced', [old, calibratedSdr])).toEqual([])
    expect(rankAlternativeMeasuredFinalists([old, calibratedSdr])).toEqual([])
    expect(isMeasuredCandidateValidForCalibration(sdr)).toBe(false)
  })


  it('uses native holdout evidence as a model-scoped search prior without authorizing output', () => {
    const collect = (row: MeasuredCandidate): CalibrationCandidateEvidence[] => [1, 2, 3].map(mediaItemId => ({
      scopeKey: 'scope', sourceCodec: 'h264', targetCodec: 'hevc', role: mediaItemId === 3 ? 'holdout' : 'calibration',
      mediaItemId, deviceFingerprint: 'software-runtime-a', measuredCandidate: { ...row, incompleteMeasurement: false, measuredBitDepth: 10 },
      preflightValidated: true, maximumOutputBytesPerSecond: 200,
    }))
    for (const source of [sdr]) {
      const observations = collect(source)
      const priors = buildValidatedCalibrationEntries(observations, '2026-12-05')
      expect(priors).toHaveLength(1)
      expect(priors[0].metricBasis).toEqual(source.metricBasis)
      expect(priors[0].deviceFingerprint).toBe('software-runtime-a')
      expect(priors[0].holdoutCount).toBe(1)
      const point = { encoder: source.encoder, preset: source.preset, quality: source.quality, measuredBitDepth: 10 as const }
      expect(eligibleCalibrationSeeds([point], priors, 'transparent', 'hevc', 200, 10, source.metricBasis)).toEqual([point])
      expect(eligibleCalibrationSeeds([point], priors, 'transparent', 'hevc', 200, 10)).toEqual([])
      expect(selectMeasuredCandidate('balanced', observations.map(row => row.measuredCandidate), 200).metricBasis).toEqual(source.metricBasis)
      expect(buildValidatedCalibrationEntries(observations.slice(0, 2), '2026-12-05')).toEqual([])
    }
    expect(buildValidatedCalibrationEntries([...collect(sdr).slice(0, 2), collect(hdr)[2]], '2026-12-05')).toEqual([])
  })

  it('uses comparable native structural scores for proposals and relative recommendations', async () => {
    const grain = { ...sdr, vmafP5: 90, grainDiagnostics: [{
      sampleIndex: 0, source: { status: 'measured' as const, signalledFrames: 2, sourceRemoved: {
        frames: 24, bitDepth: 8 as const, normalizedRms: { y: .01, u: .005, v: .005 } } },
      structural: { frames: 24, vmafP5: 98, vmafMean: 98, cambiMean: 0 }, acceptanceEvaluated: false as const,
    }] }
    const next = { ...sdr, quality: 24 }
    const key = candidateEncodingKey(grain)
    let basis: string | undefined
    let predictedP5: number | undefined
    expect(await nextOptimStreamProbeAsync(undefined, [grain, next], [grain], new Set([key]), {
      maximumOutputBytesPerSecond: 200, probeWallMs: new Map([[key, 1000]]),
      onDecision: decision => { basis = decision.prediction?.qualityBasis; predictedP5 = decision.prediction?.p5 },
    })).toEqual(next)
    expect(basis).toBe('symmetric-filtered')
    expect(predictedP5).toBeCloseTo(98)
    expect(selectMeasuredCandidate('balanced', [grain])).toEqual(grain)
  })

  it('limits native relative recommendation loss without granting absolute calibration', () => {
    const fidelity = { ...sdr, quality: 20, outputBytes: 90, vmafP5: 97, vmafMean: 99 }
    const knee = { ...sdr, quality: 25, outputBytes: 50, vmafP5: 96, vmafMean: 98 }
    const smallest = { ...sdr, quality: 35, outputBytes: 20, vmafP5: 80, vmafMean: 88 }
    const rows = [fidelity, knee, smallest]
    expect(selectMeasuredCandidate('transparent', rows, 100)).toEqual(fidelity)
    expect(selectMeasuredCandidate('balanced', rows, 100)).toEqual(fidelity)
    expect(selectMeasuredCandidate('maximum_savings', rows, 100)).toEqual(knee)
    // The reference is the best comparable size-feasible observation;
    // an all-low-quality panel cannot establish absolute acceptability.
    expect(selectMeasuredCandidate('maximum_savings', rows, 25)).toEqual(smallest)
    expect(inBudgetOptimStreamTradeoffs(rows, 100)).toContainEqual(smallest)
  })

  it('does not hide conflicting model or duplicate evidence for attempted settings', async () => {
    const next = { ...sdr, quality: 24 }
    const catalogue = [sdr, hdr, next].map((row, i) => ({ ...row, quality: [22, 20, 24][i] }))
    const [sdrPoint, hdrPoint] = catalogue
    const attempted = new Set([sdrPoint, hdrPoint].map(candidateEncodingKey))
    await expect(nextOptimStreamProbeAsync(undefined, catalogue, [sdrPoint, hdrPoint], attempted)).rejects.toThrow('mixed scoring models')
    await expect(nextOptimStreamProbeAsync(undefined, catalogue, [sdrPoint, sdrPoint], attempted)).rejects.toThrow('duplicate evidence')
  })

  it('includes both endpoints and the verified high-quality AV1 settings', () => {
    const devices = [{ encoder: 'nvenc_av1', gpuId: 'gpu' }, { encoder: 'svt_av1' }]
    const domain = buildMeasuredSearchCatalogue(buildJointComparisonLadder('av1', devices, true))
    expect(domain).toEqual(expect.arrayContaining([
      expect.objectContaining({ encoder: 'nvenc_av1', preset: 'p7', quality: 0.5 }),
      expect.objectContaining({ encoder: 'nvenc_av1', preset: 'p7', quality: 20 }),
      expect.objectContaining({ encoder: 'nvenc_av1', preset: 'p7', quality: 63 }),
      expect.objectContaining({ encoder: 'svt_av1', preset: '6', quality: 1 }),
      expect.objectContaining({ encoder: 'svt_av1', preset: '6', quality: 18 }),
      expect.objectContaining({ encoder: 'svt_av1', preset: '6', quality: 63 }),
    ]))
  })

  it('ignores evidence outside the current catalogue rather than training on it', async () => {
    const points = [18, 20, 22, 24, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const attempted = new Set([candidateEncodingKey(sdr)])
    const options = { maximumOutputBytesPerSecond: 50, probeWallMs: new Map([[candidateEncodingKey(sdr), 30]]) }
    const baseline = await nextOptimStreamProbeAsync(undefined, points, [sdr], attempted, options)
    expect(await nextOptimStreamProbeAsync(undefined, points, [sdr, { ...hdr, quality: 99 }], attempted, options)).toEqual(baseline)
    expect(baseline).toBeDefined()
    expect(attempted.has(candidateEncodingKey(baseline!))).toBe(false)
  })
})


it('reports all three profile roles and merges coincident diagnostic winners without granting acceptance', () => {
  const basis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } as const
  const row = (quality: number, vmafP5: number, outputBytes: number, encodingDurationMs: number): MeasuredCandidate => ({
    encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p5', quality, metricBasis: basis, incompleteMeasurement: false,
    sampledDurationSeconds: 1, vmafP5, vmafMean: vmafP5, cambiMean: 0, outputBytes, encodingDurationMs,
  })
  const evidence = [row(10, 99, 90, 300), row(20, 96, 40, 200), row(30, 93, 60, 100), row(40, 80, 95, 400)]
  const choices = inBudgetOptimStreamChoices(evidence, 100)
  expect(choices.map(choice => [choice.objectives, choice.candidate.quality, choice.qualification])).toEqual([
    [['highest-quality', 'balanced'], 10, 'diagnostic-only'],
    [['smallest-file'], 20, 'diagnostic-only'],
  ])
  expect(inBudgetOptimStreamChoices([evidence[0]], 100)[0].objectives).toEqual(['highest-quality', 'balanced', 'smallest-file'])
  const separate = [
    row(10, 99, 99, 300),
    row(11, 98.7, 80, 300), row(12, 98, 76, 300),
    { ...row(20, 96.5, 48, 200), vmafMean: 97.5 },
    { ...row(21, 94.2, 40, 200), vmafMean: 96.2 },
    row(30, 30, 10, 100),
  ]
  expect(inBudgetOptimStreamChoices(separate, 100).map(choice => [choice.objectives, choice.candidate.quality])).toEqual([
    [['highest-quality'], 10], [['balanced'], 20], [['smallest-file'], 21],
  ])
  const tiny = inBudgetOptimStreamChoices([row(10, 99, 99, 1000)], 100,
    { sourceDurationSeconds: 10, sourceSizeBytes: 1000, searchWallSeconds: 5 })[0]
  expect(tiny.economics).toMatchObject({ projectedSavingsBytes: 10, projectedSavingsPercent: 1,
    projectedEncodeSeconds: 10, breakEvenBytesPerComputeSecond: 1, fullOperationBreakEven: 10 / 15 })
  const priced = inBudgetOptimStreamChoices([row(10, 99, 99, 1000)], 100,
    { sourceDurationSeconds: 10, searchWallSeconds: 5, bytesPerComputeSecond: 1 })[0]
  expect(priced).toBeUndefined()
  expect(inBudgetOptimStreamChoices([row(10, 99, 99, 1000)], 100,
    { sourceDurationSeconds: 10, bytesPerComputeSecond: 2 })).toEqual([])
  expect(inBudgetOptimStreamChoices([row(10, 99, 99, 1000)], 100,
    { sourceDurationSeconds: 10, bytesPerComputeSecond: .5 })).toHaveLength(1)
  expect(inBudgetOptimStreamChoices(evidence, 30)).toEqual([])
  expect(selectMeasuredCandidate('balanced', evidence, 100)).toEqual(evidence[0])
})
