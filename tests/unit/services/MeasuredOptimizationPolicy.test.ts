import { verifiedOptimizationDevices } from '@main/services/transcoding/OptimizationEncoderPolicy'
import { describe, expect, it } from 'vitest'
import { bestInBudgetOptimStreamObservation, inBudgetOptimStreamTradeoffs, buildMeasuredSearchCatalogue, nextOptimStreamProbe, buildJointComparisonLadder, eligibleCalibrationSeeds, buildAvailableCandidateLadder, buildCandidateLadder, isCompleteCalibrationObservation, calibrationInventoryKey, candidateDeviceKey, candidateFamilyKey, candidateEncodingKey, buildValidatedCalibrationEntries, summarizeCalibrationCoverage, findLongestContinuousLowVmafRun, getImpossibleQualityReason, getNonDominatedMeasuredCandidates, isMeasuredCandidateValidForCalibration, isValidOptimizationCalibrationEntry, nextCandidateSearch, scopedCalibrationEntries, selectCalibrationRepresentatives, selectMeasuredCandidate, type CalibrationCandidateEvidence, type CandidateEncodingParameters, type MeasuredCandidate, type OptimizationCalibrationEntry } from '@main/services/MeasuredOptimizationPolicy'

describe('OptimStream search catalogue', () => {
  it('keeps explicit 8-bit and 10-bit evidence distinct from each other and from unspecified depth', () => {
    const point = { encoder: 'x265', preset: 'medium', quality: 22 }
    const eight = { ...point, measuredBitDepth: 8 as const }
    const ten = { ...point, measuredBitDepth: 10 as const }
    expect(new Set([point, eight, ten].map(candidateEncodingKey)).size).toBe(3)
    expect(new Set([point, eight, ten].map(candidateFamilyKey)).size).toBe(3)
    const expanded = buildMeasuredSearchCatalogue([eight, ten])
    expect(expanded.map(candidate => candidate.measuredBitDepth)).toEqual([8, 10])
    expect(nextOptimStreamProbe(expanded, [], new Set([candidateEncodingKey(eight)]), 'balanced')).toEqual(ten)
  })

  it('uses the same codec-first seed and resume order for the same snapshot and attempt evidence', () => {
    const gpus = [{ id: 'gpu', vendor: 'NVIDIA' as const }]
    const snapshot = { gpus, deviceEncoders: { gpu: ['nvenc_h265', 'nvenc_av1'], software: ['x265', 'svt_av1'] } }
    const desktopCodec = (codec: 'hevc' | 'av1') => buildMeasuredSearchCatalogue(buildJointComparisonLadder(codec, verifiedOptimizationDevices(codec, snapshot), true))
    const app = desktopCodec('hevc')
    const cli = (['hevc', 'av1'] as const).flatMap(desktopCodec)
    const first = nextOptimStreamProbe(cli, [], new Set(), 'balanced')!
    expect(first.encoder).toBe('nvenc_h265')
    expect(first).toEqual(nextOptimStreamProbe(app, [], new Set(), 'balanced'))
    const attempted = new Set([candidateEncodingKey(first)])
    const second = nextOptimStreamProbe(cli, [], attempted, 'balanced')!
    expect(second.encoder).toBe('nvenc_av1') // A timed-out HEVC still consumes the first codec seed.
    expect(nextOptimStreamProbe(cli, [], attempted, 'balanced', { maxPerFamily: 1 })).toEqual(second)
    const bounded = app.filter(p => candidateFamilyKey(p) === candidateFamilyKey(first))
    expect(nextOptimStreamProbe(bounded, [], attempted, 'balanced', { maxPerFamily: 1 })).toBeUndefined()
    expect(nextOptimStreamProbe(bounded, [], attempted, 'balanced')).toBeDefined()
  })

  it('adds a real NVENC preset without widening the historical comparison mode', () => {
    const devices = [{ encoder: 'nvenc_h265', gpuId: 'gpu' }, { encoder: 'x265' }]
    expect(buildJointComparisonLadder('hevc', devices).some(point => point.preset === 'p4')).toBe(false)
    const p4 = buildJointComparisonLadder('hevc', devices, true).filter(point => point.preset === 'p4')
    expect(p4.length).toBeGreaterThan(0)
    expect(p4.every(point => point.encoder === 'nvenc_h265' && point.gpuId === 'gpu' && !point.measuredRateControlMode)).toBe(true)
  })
  it('resolves every declared point even when the initial observations plateau', () => {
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
      const point = nextOptimStreamProbe(catalogue, evidence, attempted, 'balanced')!
      const key = candidateEncodingKey(point)
      expect(attempted.has(key)).toBe(false)
      attempted.add(key)
      const hiddenWinner = point.encoder === hevc.encoder && !point.measuredRateControlMode && point.quality === 16.5
      evidence.push({ ...point, outputBytes: hiddenWinner ? 70 : 100, sampledDurationSeconds: 3,
        sampleResponseFingerprint: hiddenWinner ? 'distinct' : 'plateau',
        vmafMean: hiddenWinner ? 97 : 90, vmafP5: hiddenWinner ? 96 : 87, cambiMean: 0 })
    }
    expect(nextOptimStreamProbe(catalogue, evidence, attempted, 'balanced')).toBeUndefined()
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

  it('selects highest quality before size among candidates that meet the gates', () => {
    const result = selectMeasuredCandidate('balanced', [
      candidate({ outputBytes: 70, vmafMean: 93, vmafP5: 88 }),
      candidate({ outputBytes: 90, vmafMean: 95, vmafP5: 92 }),
      candidate({ outputBytes: 110, vmafMean: 97, vmafP5: 95 })
    ])

    expect(result.outputBytes).toBe(110)
  })

  it('does not claim a recommendation when measured quality gates fail', () => {
    expect(() => selectMeasuredCandidate('transparent', [candidate({ vmafMean: 94, vmafP5: 90 })]))
      .toThrow('No measured candidate satisfies the transparent quality and playback requirements')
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

  it('plans verified hardware by default and honors explicit device/software overrides', () => {
    const devices = [{ encoder: 'x265' }, { encoder: 'nvenc_h265', gpuId: 'nvidia' }, { encoder: 'qsv_h265', gpuId: 'intel' }]
    const set = (rows: CandidateEncodingParameters[]) => [...new Set(rows.map(row => row.encoder))]
    expect(set(buildAvailableCandidateLadder('hevc', 'automatic', devices))).toEqual(['nvenc_h265', 'qsv_h265'])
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
    ['nvenc_h265', 10],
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
    expect(() => selectMeasuredCandidate('balanced', measured)).toThrow('Partial-window metrics (not ranked)')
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
      .toThrow('No measured candidate satisfies')
  })

  it('never selects a quality-passing candidate with incomplete measurement coverage', () => {
    expect(() => selectMeasuredCandidate('balanced', [candidate({ incompleteMeasurement: true })]))
      .toThrow('No measured candidate satisfies')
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
  const sdr: MeasuredCandidate = { ...old, metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated' } }
  const hdr: MeasuredCandidate = { ...old, metricBasis: { model: 'hdr_vmaf_v1.1.8_3d0h', domain: 'hdr10', vmafMaximum: 100, qualityContract: 'uncalibrated' } }

  it('does not authorize a perfect uncalibrated candidate or borrow gates across models', () => {
    expect(() => selectMeasuredCandidate('balanced', [sdr])).toThrow('no calibrated quality contract')
    expect(() => selectMeasuredCandidate('balanced', [old, sdr])).toThrow('different VMAF models')
    expect(() => selectMeasuredCandidate('balanced', [sdr, hdr])).toThrow('different VMAF models')
    expect(getNonDominatedMeasuredCandidates('balanced', [old, sdr])).toEqual([])
    expect(isMeasuredCandidateValidForCalibration(sdr)).toBe(false)
  })


  it('uses native holdout evidence as a model-scoped search prior without authorizing output', () => {
    const collect = (row: MeasuredCandidate): CalibrationCandidateEvidence[] => [1, 2, 3].map(mediaItemId => ({
      scopeKey: 'scope', sourceCodec: 'h264', targetCodec: 'hevc', role: mediaItemId === 3 ? 'holdout' : 'calibration',
      mediaItemId, measuredCandidate: { ...row, incompleteMeasurement: false, measuredBitDepth: 10 },
      preflightValidated: true, maximumOutputBytesPerSecond: 200,
    }))
    for (const source of [sdr, hdr]) {
      const observations = collect(source)
      const priors = buildValidatedCalibrationEntries(observations, '2026-12-05')
      expect(priors).toHaveLength(1)
      expect(priors[0].metricBasis).toEqual(source.metricBasis)
      expect(priors[0].holdoutCount).toBe(1)
      const point = { encoder: source.encoder, preset: source.preset, quality: source.quality, measuredBitDepth: 10 as const }
      expect(eligibleCalibrationSeeds([point], priors, 'transparent', 'hevc', 200, 10, source.metricBasis)).toEqual([point])
      expect(eligibleCalibrationSeeds([point], priors, 'transparent', 'hevc', 200, 10)).toEqual([])
      expect(() => selectMeasuredCandidate('balanced', observations.map(row => row.measuredCandidate), 200)).toThrow('no calibrated quality contract')
      expect(buildValidatedCalibrationEntries(observations.slice(0, 2), '2026-12-05')).toEqual([])
    }
    expect(buildValidatedCalibrationEntries([...collect(sdr).slice(0, 2), collect(hdr)[2]], '2026-12-05')).toEqual([])
  })

  it('follows valid same-model observations before opening every preset and keeps coverage', () => {
    const hevc = [10, 20, 30].map(quality => ({ ...sdr, encoder: 'nvenc_h265', gpuId: 'gpu', preset: 'p5', quality }))
    const av1 = [24, 30, 36, 42, 48].map(quality => ({ ...sdr, encoder: 'nvenc_av1', gpuId: 'gpu', preset: 'p5', quality }))
    const cpu = { ...sdr, encoder: 'x265', preset: 'slower' }
    const catalogue = [cpu, ...hevc, ...av1]
    const key = candidateEncodingKey
    expect(nextOptimStreamProbe(catalogue, [], new Set(), 'balanced')).toEqual(hevc[1])
    expect(nextOptimStreamProbe(catalogue, [], new Set([key(hevc[1])]), 'balanced')).toEqual(av1[2])
    const h = { ...hevc[1], outputBytes: 90, vmafP5: 82, vmafMean: 89 }
    const a = { ...av1[2], outputBytes: 15, vmafP5: 72, vmafMean: 82 }
    const tried = new Set([key(h), key(a)])
    const picked = nextOptimStreamProbe(catalogue, [h, a], tried, 'balanced', { maximumOutputBytesPerSecond: 100 })
    expect(picked).toEqual(av1[1])
    expect(nextOptimStreamProbe(catalogue, [{ ...h, outputBytes: 101 }, a], tried, 'balanced',
      { maximumOutputBytesPerSecond: 100 })).toEqual(av1[1])
    expect(nextOptimStreamProbe(catalogue, [h, { ...a, incompleteMeasurement: true }], tried, 'balanced',
      { maximumOutputBytesPerSecond: 100 })).toEqual(hevc[0])
    expect(nextOptimStreamProbe(catalogue, [h, a], tried, 'balanced', {
      maximumOutputBytesPerSecond: 100, probeWallMs: new Map([[key(a), 60_000], [key(h), 20]]),
    })).toEqual(hevc[0])
    tried.add(key(picked!))
    expect(nextOptimStreamProbe(catalogue, [h, a], tried, 'balanced',
      { maximumOutputBytesPerSecond: 100 })).toEqual(cpu)
  })

  it('opens verified hardware depth lanes before software and pairs controls with measured coordinates', () => {
    const hw = { encoder: 'nvenc_av1', gpuId: 'gpu' }
    const native = { ...hw, preset: 'p5', quality: 31, measuredBitDepth: 8 as const }
    const high = { ...hw, preset: 'p7', quality: 22, measuredBitDepth: 10 as const }
    const adjusted = { ...high, quality: 20 }
    const spatial = { ...high, measuredEncoderControl: 'spatial-aq-on' as const }
    const other = { ...high, measuredEncoderControl: 'b-refs-off' as const }
    const flagAtOtherQuality = { ...spatial, quality: 21 }
    const cpu = { encoder: 'svt_av1', preset: '6', quality: 24 }
    const points = [native, cpu, high, adjusted, other, spatial, flagAtOtherQuality]
    const key = candidateEncodingKey
    const tried = new Set([key(native)])
    expect(nextOptimStreamProbe(points, [], tried, 'balanced')).toEqual(high)
    tried.add(key(high))
    const measured = { ...sdr, ...high, vmafP5: 95, outputBytes: 80 }
    expect(nextOptimStreamProbe(points, [measured], tried, 'balanced', { maximumOutputBytesPerSecond: 100 })).toEqual(spatial)
    tried.add(key(spatial))
    expect(nextOptimStreamProbe(points, [measured], tried, 'balanced', { maximumOutputBytesPerSecond: 100 })).toEqual(adjusted)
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

  it('can move toward higher CQ to recover space after a measured over-budget probe', () => {
    const points = [18, 20, 22, 24, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const seen = new Set([candidateEncodingKey(sdr)])
    expect(nextOptimStreamProbe(points, [sdr], seen, 'transparent', { maximumOutputBytesPerSecond: 50 })?.quality).toBe(24)
  })

  it('continues probing unseen points without using old thresholds for v1', () => {
    const points = [18, 20, 22, 24, 26].map(quality => ({ encoder: 'x265', preset: 'medium', quality }))
    const attempted = new Set([candidateEncodingKey(sdr)])
    const high = nextOptimStreamProbe(points, [sdr], attempted, 'balanced')
    const low = nextOptimStreamProbe(points, [{ ...sdr, vmafMean: 1, vmafP5: 1 }], attempted, 'balanced')
    expect(high?.quality).toBe(24) // Perfect quality: look for fewer bytes.
    expect(low?.quality).toBe(20) // Quality can improve: look for more fidelity.
    expect(attempted.has(candidateEncodingKey(high!))).toBe(false)
  })
})
it('uses only applicable v1 work to allocate probes, never v0 gates', () => {
  const basis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated' } as const
  const points = ['medium', 'slow'].flatMap(preset => [18, 22, 26].map(quality => ({ encoder: 'x265', preset, quality })))
  const row = (preset: string, quality: number, time: number, bytes = 10): MeasuredCandidate => ({
    encoder: 'x265', preset, quality, metricBasis: basis, encodingDurationMs: time,
    outputBytes: bytes, sampledDurationSeconds: 1, vmafMean: 1, vmafP5: 1, cambiMean: 200,
  })
  const seedKeys = new Set([candidateEncodingKey(row('medium', 22, 20)), candidateEncodingKey(row('slow', 22, 2))])
  expect(nextOptimStreamProbe(points, [], seedKeys, 'transparent')?.preset).toBe('medium')
  const timed = [row('medium', 22, 20), row('slow', 22, 2), row('slow', 99, 1e9)]
  expect(nextOptimStreamProbe(points, timed, seedKeys, 'transparent')?.preset).toBe('slow')
})
