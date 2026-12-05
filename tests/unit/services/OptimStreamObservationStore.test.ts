import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createOptimStreamObservationStore, type OptimStreamObservation } from '@main/services/transcoding/OptimStreamObservationStore'

const identity = 'a'.repeat(64)
const candidate = {
  encoder: 'nvenc_h265', gpuId: 'gpu-0', preset: 'p6', quality: 18,
  measuredBitDepth: 10 as const,
  measuredEncoderControl: 'temporal-aq-off+spatial-aq-on' as const,
  metricBasis: { model: 'vmaf_v1', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated' },
  outputBytes: 1234, sampledDurationSeconds: 3, vmafMean: 97, vmafP5: 94, cambiMean: 2,
  encodingDurationMs: 40, sourceSelfVmaf: 100, sourceCambiMean: 0,
  playbackBlockers: [], incompleteMeasurement: false, sampleResponseFingerprint: 'b'.repeat(64),
  searchSummary: { measuredCount: 3, maximumCandidates: 10, budgetReached: false },
}
const observation: OptimStreamObservation = { candidate, probeWallMs: 42 }

describe('OptimStreamObservationStore', () => {
  it('round-trips complete evidence and replaces the same candidate identity', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'optimstream-observations-'))
    const store = createOptimStreamObservationStore(directory)
    await store.upsert(identity, observation)
    const result = await store.upsert(identity, { ...observation, probeWallMs: 55 })
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ probeWallMs: 55, candidate: { outputBytes: 1234, measuredBitDepth: 10 } })
    expect(await store.read(identity)).toEqual(result)
  })

  it('rejects paths and invalid numeric or enum evidence', async () => {
    const store = createOptimStreamObservationStore(await mkdtemp(path.join(os.tmpdir(), 'optimstream-observations-')))
    await expect(store.upsert(identity, { ...observation, candidate: { ...candidate, samplePaths: ['secret.mkv'] } } as never)).rejects.toThrow()
    await expect(store.upsert(identity, { ...observation, probeWallMs: 0 })).rejects.toThrow()
    await expect(store.upsert(identity, { ...observation, candidate: { ...candidate, measuredBitDepth: 12 } } as never)).rejects.toThrow()
    await expect(store.read('not-a-sha256')).rejects.toThrow()
  })

  it('treats malformed or over-bound files as recoverable misses', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'optimstream-observations-'))
    const store = createOptimStreamObservationStore(directory, { maxBytes: 4096 })
    await store.upsert(identity, observation)
    const file = path.join(directory, `observations-${identity}.json`)
    await writeFile(file, '{not-json')
    expect(await store.read(identity)).toEqual([])
    await writeFile(file, JSON.stringify({ version: 1, identity, observations: [observation] }))
    expect(await store.read(identity)).toEqual([observation])
  })

  it('writes atomically and bounds the number of observations', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'optimstream-observations-'))
    const store = createOptimStreamObservationStore(directory, { maxEntries: 1 })
    const second = { ...observation, candidate: { ...candidate, quality: 20 } }
    await store.write(identity, [observation, second])
    expect((await store.read(identity))?.map(item => item.candidate.quality)).toEqual([20])
    expect((await readFile(path.join(directory, `observations-${identity}.json`), 'utf8'))).toContain('"version":1')
  })
})

