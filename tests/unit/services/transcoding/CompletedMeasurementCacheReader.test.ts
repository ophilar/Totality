import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from 'electron'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getDatabase } from '@main/database/getDatabase'
import { TranscodingService } from '@main/services/TranscodingService'
import { measuredSampleStem } from '@main/services/MeasuredOptimizationService'
import { MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION, type CachedMeasurement } from '@main/services/MeasuredOptimizationPolicy'
import { resolveOptimizationMetricBasis } from '@main/services/OptimizationMetricBasis'
import { hasQualifiedCachedCandidate } from '@main/services/transcoding/MeasuredCacheEvidence'

vi.mock('@main/database/getDatabase')
vi.mock('@main/services/LoggingService', () => ({ getLoggingService: () => ({ warn: vi.fn(), info: vi.fn() }) }))

describe('desktop completed measurement cache', () => {
  let root: string
  let directory: string
  let cached: CachedMeasurement
  const cacheKey = '1'.repeat(64), sourceSha256 = '2'.repeat(64)
  const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
  const deleteSetting = vi.fn()
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'totality-completed-cache-'))
    vi.stubEnv('TOTALITY_OPTIMSTREAM_DATA_DIR', root)
    directory = path.join(root, 'transcoding-samples', 'cache', cacheKey)
    await fs.mkdir(directory, { recursive: true })
    vi.spyOn(app, 'getPath').mockReturnValue(root)
    deleteSetting.mockReset()
    vi.mocked(getDatabase).mockReturnValue({ getSetting: async () => JSON.stringify(cached), deleteSetting } as never)
    const source = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001, durationSeconds: 1,
      width: 1440, height: 1080, pixelFormat: 'yuv420p', colorTransfer: 'bt709', colorPrimaries: 'bt709', colorSpace: 'bt709', colorRange: 'tv' }
    const metricBasis = resolveOptimizationMetricBasis(source)
    const point = { encoder: 'x265', preset: 'medium', quality: 22 }
    const samplePaths = [0, 1].map(index => path.join(directory, measuredSampleStem(point, index) + '.mkv'))
    await Promise.all(samplePaths.map((file, index) => fs.writeFile(file, String(index))))
    cached = {
      version: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION, cacheKey, sourceSha256, complete: true,
      sourcePreparation: { metricBasis, samples: [0, 1].map(() => ({ source, reference: source, sourceSelfVmaf: 100, sourceCambiMean: 0 })) },
      candidates: [{ ...point, metricBasis, samplePaths, outputBytes: 2, sampledDurationSeconds: 2, encodingDurationMs: 1,
        vmafMean: 99, vmafP5: 98, cambiMean: 0, incompleteMeasurement: false, sampleResponseFingerprint: digest('scores') }],
      sampleHashes: [[digest('0'), digest('1')]], partialSamples: [], partialSampleHashes: [],
    }
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })
  const read = () => (new TranscodingService() as unknown as {
    getCachedMeasurement(key: string, source: string, directory: string, windows: number): Promise<CachedMeasurement | undefined>
  }).getCachedMeasurement(cacheKey, sourceSha256, directory, 2)

  it('reuses a matching current-model full row with verified on-disk sample bytes', async () => {
    await expect(read()).resolves.toEqual(cached)
    expect(deleteSetting).not.toHaveBeenCalled()
  })

  it('qualifies a complete audited candidate from a partial search without marking the search complete', () => {
    cached.complete = false
    const row = cached.candidates[0]
    const selected = { ...row, finalistValidation: { plan: { independent: true, overlaps: [], positions: [.25], windows: [{ startSeconds: 4, durationSeconds: 1 }] }, measurement: { ...row, samplePaths: undefined } } }
    expect(hasQualifiedCachedCandidate(cached, 0, selected, row.samplePaths!)).toBe(true)
    expect(hasQualifiedCachedCandidate(cached, 0, row, row.samplePaths!)).toBe(false)
    expect(hasQualifiedCachedCandidate(cached, 0, { ...selected, finalistValidation: { ...selected.finalistValidation, measurement: { ...row, incompleteMeasurement: true } } }, row.samplePaths!)).toBe(false)
    expect(hasQualifiedCachedCandidate(cached, 0, selected, row.samplePaths!.slice(0, 1))).toBe(false)
    row.incompleteMeasurement = true
    expect(hasQualifiedCachedCandidate(cached, 0, selected, row.samplePaths!)).toBe(false)
    expect(cached.complete).toBe(false)
  })

  it('rejects noncomparable tuning or held-out metrics at the cached qualification boundary', () => {
    const row = cached.candidates[0]
    const paths = row.samplePaths!
    const plan = { independent: true, overlaps: [], positions: [.25], windows: [{ startSeconds: 4, durationSeconds: 1 }] }
    const selected = { ...row, finalistValidation: { plan, measurement: { ...row, samplePaths: undefined } } }
    expect(hasQualifiedCachedCandidate(cached, 0, selected, paths)).toBe(true)
    cached.complete = false
    expect(hasQualifiedCachedCandidate(cached, 0, selected, paths)).toBe(true)
    for (const invalid of [
      { vmafMean: 101 }, { vmafP5: -1 }, { cambiMean: NaN },
      { outputBytes: 0 }, { sampledDurationSeconds: Infinity },
      { qualityRejectedReason: 'failed audit' }, { playbackBlockers: ['decode failed'] },
    ]) {
      expect(hasQualifiedCachedCandidate(cached, 0, {
        ...selected, finalistValidation: { plan, measurement: { ...selected.finalistValidation.measurement, ...invalid } },
      }, paths)).toBe(false)
      cached.candidates[0] = { ...row, ...invalid }
      expect(hasQualifiedCachedCandidate(cached, 0, selected, paths)).toBe(false)
      cached.complete = true
      expect(hasQualifiedCachedCandidate(cached, 0, selected, paths)).toBe(false)
      cached.complete = false
      cached.candidates[0] = row
    }
  })

  it('preserves explicitly incomplete candidate evidence without inventing coverage', async () => {
    const row = cached.candidates[0]
    row.incompleteMeasurement = true
    row.samplePaths!.pop()
    cached.sampleHashes[0].pop()
    row.outputBytes = 1
    row.sampledDurationSeconds = 1
    await expect(read()).resolves.toEqual(cached)
  })

  it.each(['missing-model', 'different-model', 'out-of-range', 'missing-window', 'source-model-mismatch', 'changed-sample', 'wrong-byte-total', 'stale-version', 'invalid-timing', 'nonfinite-duration', 'invalid-source-score', 'empty-paths', 'invalid-hash', 'out-of-directory'] as const)
    ('does not reuse or delete evidence for %s', async kind => {
      const candidate = cached.candidates[0]
      const originalFirstPath = candidate.samplePaths![0]
      if (kind === 'missing-model') delete candidate.metricBasis
      if (kind === 'different-model') candidate.metricBasis = { model: 'hdr_vmaf_v1.1.8_3d0h', domain: 'hdr10', vmafMaximum: 100, qualityContract: 'uncalibrated' }
      if (kind === 'out-of-range') candidate.vmafMean = 101
      if (kind === 'missing-window') { candidate.samplePaths!.pop(); cached.sampleHashes[0].pop() }
      if (kind === 'source-model-mismatch') cached.sourcePreparation!.samples[1].reference.colorTransfer = 'arib-std-b67'
      if (kind === 'changed-sample') await fs.writeFile(originalFirstPath, 'changed')
      if (kind === 'wrong-byte-total') candidate.outputBytes = 5
      if (kind === 'stale-version') cached.version--
      if (kind === 'invalid-timing') cached.sourcePreparation!.samples[0].source.timestamps = [0, 0]
      if (kind === 'nonfinite-duration') candidate.encodingDurationMs = -1
      if (kind === 'invalid-source-score') candidate.sourceSelfVmaf = 101
      if (kind === 'empty-paths') { candidate.samplePaths = []; cached.sampleHashes[0] = [] }
      if (kind === 'invalid-hash') cached.sampleHashes[0][0] = 'not-a-digest'
      if (kind === 'out-of-directory') candidate.samplePaths![0] = path.join(root, path.basename(originalFirstPath))
      await expect(read()).resolves.toBeUndefined()
      expect(deleteSetting).not.toHaveBeenCalled()
      await expect(fs.readFile(originalFirstPath, 'utf8')).resolves.toBe(kind === 'changed-sample' ? 'changed' : '0')
    })
})
