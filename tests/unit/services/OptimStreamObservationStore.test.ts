import Database from 'better-sqlite3'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createOptimStreamObservationStore, type OptimStreamObservation } from '@main/services/transcoding/OptimStreamObservationStore'
import { SDR_VMAF_V1_MODEL, sameOptimizationMetricContract, type OptimizationMetricBasis } from '@main/services/OptimizationMetricBasis'

// Every disposable directory is owned by this test file's current case. Explicit
// finally blocks and teardown share one removal function; no repeat or arbitrary paths.
const ownedDirectories = new Set<string>()
async function observationDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix))
  ownedDirectories.add(directory)
  return directory
}
async function removeObservationDirectory(directory: string): Promise<void> {
  if (!ownedDirectories.has(directory)) throw new Error('Cannot remove an unowned test directory')
  await rm(directory, { recursive: true, force: true })
  ownedDirectories.delete(directory)
}
afterEach(async () => {
  for (const directory of ownedDirectories) await removeObservationDirectory(directory)
})

const identity = 'a'.repeat(64)
const candidate = {
  encoder: 'nvenc_h265', gpuId: 'gpu-0', preset: 'p6', quality: 18,
  measuredBitDepth: 10 as const,
  measuredEncoderControl: 'temporal-aq-off+spatial-aq-on' as const,
  metricBasis: { model: SDR_VMAF_V1_MODEL, domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } as const,
  outputBytes: 1234, sampledDurationSeconds: 3, vmafMean: 97, vmafP5: 94, cambiMean: 2,
  encodingDurationMs: 40, sourceSelfVmaf: 100, sourceCambiMean: 0,
  playbackBlockers: [], incompleteMeasurement: false, sampleResponseFingerprint: 'b'.repeat(64),
  searchSummary: { measuredCount: 3, maximumCandidates: 10, budgetReached: false },
}
const observation: OptimStreamObservation = { candidate, probeWallMs: 42 }

describe('OptimStreamObservationStore', () => {
  it('round-trips complete evidence and replaces the same candidate identity', async () => {
    const directory = await observationDirectory('optimstream-observations-')
    const store = createOptimStreamObservationStore(directory)
    await store.upsert(identity, observation)
    await store.upsert(identity, { ...observation, probeWallMs: 55 })
    const result = await store.read(identity)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ probeWallMs: 55, candidate: { outputBytes: 1234, measuredBitDepth: 10 } })
    expect(await store.read(identity)).toEqual(result)
  })

  it('reuses exact commands across callers but keeps timing context separate', async () => {
    const directory = await observationDirectory('optimstream-exact-')
    try {
      const store = createOptimStreamObservationStore(directory)
      const command = ['-c:v', 'hevc_nvenc']
      await store.upsertMeasured(identity, candidate, { probeWallMs: 42, dispatchWallMs: 50, timingMode: 'isolated' }, () => command)
      const result = await store.readExact(identity, [candidate], candidate.metricBasis, 'desktop-review', 500, () => command)
      expect(result.measurements).toHaveLength(1)
      expect(result.measurements[0]).toMatchObject({ compatibleTiming: false, candidate: { encodingDurationMs: undefined, vmafP5: 94 } })
      expect(result.measurements[0].dispatchWallMs).toBeUndefined()
      expect((await store.readExact(identity, [candidate], candidate.metricBasis, 'isolated', 500, () => ['different'])).measurements).toEqual([])
      const sameMode = await store.readExact(identity, [candidate], candidate.metricBasis, 'isolated', 500, () => command)
      expect(sameMode.measurements[0]).toMatchObject({ compatibleTiming: true, dispatchWallMs: 50, candidate: { encodingDurationMs: 40 } })
    } finally {
      await removeObservationDirectory(directory)
    }
  })

  it('ranks the best under-cap hardware measurement from the closest compatible source', async () => {
    const store = createOptimStreamObservationStore(await observationDirectory('optimstream-warm-'))
    const context = 'f'.repeat(64)
    const source = (id: string, rate: number) => ({
      sourceSha256: id.repeat(64), compatibility: context, maximumVideoRate: rate,
    })
    const put = (identity: string, warmSource: ReturnType<typeof source>, quality: number, vmafP5: number,
      outputBytes = 1200) => store.upsert(identity.repeat(64), {
      ...observation, warmSource, candidate: { ...candidate, quality, vmafP5, outputBytes },
    })
    await put('1', source('a', 500), 18, 90)
    await put('1', source('a', 500), 17, 95)
    await put('1', source('a', 500), 16, 100, 2000)
    await put('2', source('b', 900), 19, 98)
    await put('3', source('c', 510), 20, 99)
    await put('4', { ...source('d', 510), compatibility: 'e'.repeat(64) }, 21, 100)
    const result = await store.readWarmStarts(source('c', 510))
    const { candidateEncodingKey } = await import('@main/services/MeasuredOptimizationPolicy')
    expect(result.map(row => row.candidateKey)).toEqual([20, 17, 18, 19].map(quality =>
      candidateEncodingKey({ ...candidate, quality })))
  })

  it('rejects paths and invalid numeric or enum evidence', async () => {
    const store = createOptimStreamObservationStore(await observationDirectory('optimstream-observations-'))
    await expect(store.upsert(identity, { ...observation, candidate: { ...candidate, samplePaths: ['secret.mkv'] } } as never)).rejects.toThrow()
    await expect(store.upsert(identity, { ...observation, probeWallMs: 0 })).rejects.toThrow()
    await expect(store.upsert(identity, { ...observation, candidate: { ...candidate, measuredBitDepth: 12 } } as never)).rejects.toThrow()
    await expect(store.read('not-a-sha256')).rejects.toThrow()
    for (const invalid of [{ ...candidate.metricBasis, model: 'unknown' }, { ...candidate.metricBasis, domain: 'hdr10' }, { ...candidate.metricBasis, vmafMaximum: 200 }, { ...candidate.metricBasis, qualityContract: 'invented' }]) {
      await expect(store.upsert(identity, { ...observation, candidate: { ...candidate, metricBasis: invalid } } as never)).rejects.toThrow()
    }
  })

  it('persists valid catalogue coverage without replacing it with impossible counts', async () => {
    const directory = await observationDirectory('optimstream-observations-')
    try {
      const store = createOptimStreamObservationStore(directory)
      const summary = { ...candidate.searchSummary, catalogueSize: 10, resolvedCount: 7 }
      const row = { ...observation, candidate: { ...candidate, searchSummary: summary } }
      await store.upsert(identity, row)
      for (const counts of [{ resolvedCount: 11 }, { resolvedCount: -1 }, { resolvedCount: 1.5 },
        { catalogueSize: -1 }, { catalogueSize: 10.5 }]) {
        await expect(store.upsert(identity, { ...row, candidate: { ...row.candidate,
          searchSummary: { ...summary, ...counts } } })).rejects.toThrow('Invalid or oversized')
      }
      expect((await store.read(identity))[0].candidate.searchSummary).toEqual(summary)
    } finally {
      await removeObservationDirectory(directory)
    }
  })

  it('imports valid historical evidence once without relying on the old JSON afterward', async () => {
    const directory = await observationDirectory('optimstream-observations-')
    const store = createOptimStreamObservationStore(directory, { maxBytes: 4096 })
    const file = path.join(directory, `observations-${identity}.json`)
    await writeFile(file, '{not-json')
    await expect(store.read(identity)).rejects.toThrow('Could not load existing OptimStream observations')
    await expect(store.upsert(identity, observation)).rejects.toThrow('Could not load existing OptimStream observations')
    await writeFile(file, JSON.stringify({ version: 1, identity, observations: [observation] }))
    expect(await store.read(identity)).toEqual([observation])
    await writeFile(file, '{not-json')
    expect(await store.read(identity)).toEqual([observation])
    const updated = { ...observation, probeWallMs: 55 }
    await store.upsert(identity, updated)
    expect(await store.read(identity)).toEqual([updated])
  })

  it('writes atomically and bounds the number of observations', async () => {
    const directory = await observationDirectory('optimstream-observations-')
    const store = createOptimStreamObservationStore(directory, { maxEntries: 1 })
    const second = { ...observation, candidate: { ...candidate, quality: 20 } }
    await store.upsert(identity, observation)
    await store.upsert(identity, second)
    expect((await store.read(identity))?.map(item => item.candidate.quality)).toEqual([20])
  })
  it('does not overwrite a current observation when importing a stale prior', async () => {
    const directory = await observationDirectory('optimstream-import-')
    const store = createOptimStreamObservationStore(directory)
    await writeFile(path.join(directory, 'observations-' + identity + '.json'), JSON.stringify({ version: 1, identity, observations: [observation] }))
    await Promise.all([store.read(identity), store.upsert(identity, { ...observation, probeWallMs: 55 })])
    expect(await store.read(identity)).toEqual([{ ...observation, probeWallMs: 55 }])
  })

  it('preserves all independent concurrent candidate observations', async () => {
    const directory = await observationDirectory('optimstream-observations-')
    const stores = Array.from({ length: 10 }, () => createOptimStreamObservationStore(directory))
    await Promise.all(stores.map((store, quality) => store.upsert(identity, {
      ...observation, candidate: { ...candidate, quality },
    })))
    const entries = await stores[0].read(identity)
    expect(entries.map(item => item.candidate.quality).sort((a, b) => a - b)).toEqual(stores.map((_, i) => i))
  })

  it('keeps distinct evidence written by two processes to the same identity', async () => {
    const directory = await observationDirectory('optimstream-processes-')
    // Each process loads and uses the actual store and its own native SQLite connection.
    const program = `
      import { createServer } from 'vite'
      import { buildAliases } from './buildAliases.mts'
      const [directory, identity, data, first] = process.argv.slice(1)
      const vite = await createServer({ configFile: false, resolve: { alias: buildAliases },
        server: { middlewareMode: true, hmr: false, ws: false, watch: null } })
      try {
        const { createOptimStreamObservationStore } = await vite.ssrLoadModule('/src/main/services/transcoding/OptimStreamObservationStore.ts')
        const store = createOptimStreamObservationStore(directory)
        const base = JSON.parse(data)
        for (let i = 0; i < 10; i++) {
          await store.upsert(identity, { ...base, candidate: { ...base.candidate, quality: Number(first) + i } })
        }
      } finally { await vite.close() }
    `
    const run = promisify(execFile)
    const writes = await Promise.allSettled([0, 10].map(first => run(process.execPath,
      ['--input-type=module', '-e', program, directory, identity, JSON.stringify(observation), String(first)],
      { windowsHide: true })))
    // Both real children must finish before the test-owned database can be removed.
    const failed = writes.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    const result = await createOptimStreamObservationStore(directory).read(identity)
    expect(result.map(row => row.candidate.quality).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i))
  }, 15_000)

})


it('uses the same metric contract for measured and persisted observations', () => {
  const expected: OptimizationMetricBasis = candidate.metricBasis
  expect(sameOptimizationMetricContract(expected, { ...expected, colorEvidence: 'inferred', rangeEvidence: 'unknown' })).toBe(true)
  expect(sameOptimizationMetricContract(expected, { ...expected, qualityContract: 'calibrated' })).toBe(false)
  expect(sameOptimizationMetricContract(expected, { ...expected, model: 'unknown' })).toBe(false)
  expect(sameOptimizationMetricContract(expected, undefined)).toBe(false)
})

it('retains exact parallel observations without using their cost as an isolated warm start', async () => {
  const store = createOptimStreamObservationStore(await observationDirectory('optimstream-timing-'))
  const warmSource = { sourceSha256: identity, compatibility: 'f'.repeat(64), maximumVideoRate: 500 }
  const parallel = { ...observation, warmSource, timingMode: 'parallel-devices' as const }
  await store.upsert(identity, parallel)
  expect(await store.read(identity)).toEqual([parallel])
  expect(await store.readWarmStarts(warmSource)).toEqual([])
  const isolated = { ...parallel, timingMode: 'isolated' as const }
  await store.upsert(identity, isolated)
  expect(await store.read(identity)).toEqual([parallel, isolated])
  expect(await store.readWarmStarts(warmSource)).toHaveLength(1)
})

it('retains more than 256 distinct observations and distinguishes command identities', async () => {
  const store = createOptimStreamObservationStore(await observationDirectory('optimstream-full-history-'))
  await store.upsertMany(identity, Array.from({ length: 260 }, (_, quality) => ({
    ...observation, candidate: { ...candidate, quality },
  })))
  await store.upsert(identity, { ...observation, candidate: { ...candidate, quality: 0 }, commandFingerprint: 'c'.repeat(64) })
  const rows = await store.read(identity)
  expect(rows).toHaveLength(261)
  expect(rows.filter(row => row.candidate.quality === 0)).toHaveLength(2)
})

it('rolls back a batch with invalid evidence', async () => {
  const store = createOptimStreamObservationStore(await observationDirectory('optimstream-batch-'))
  await store.upsert(identity, observation)
  await expect(store.upsertMany(identity, [
    { ...observation, candidate: { ...candidate, quality: 20 } },
    { ...observation, probeWallMs: 0 },
  ])).rejects.toThrow('Invalid or oversized')
  expect(await store.read(identity)).toEqual([observation])
})


it('transfers scored and censored size observations without current-title leakage or invented quality', async () => {
  const store = createOptimStreamObservationStore(await observationDirectory('optimstream-transfer-'))
  const compatibility = 'f'.repeat(64)
  const source = (id: string) => ({ sourceSha256: id.repeat(64), compatibility, maximumVideoRate: 500 })
  await store.upsert('1'.repeat(64), { ...observation, warmSource: source('a'), candidate: { ...candidate, outputBytes: 1200 } })
  await store.upsertSizeRejection('2'.repeat(64), source('b'), { ...candidate, quality: 8, prefixOutputBytes: 2400, plannedSampleDurationSeconds: 3 })
  await store.upsert('3'.repeat(64), { ...observation, warmSource: source('c') })
  const rows = await store.readTransferObservations(source('c'))
  expect(rows.map(row => row.rateRatio).sort()).toEqual([.8, 1.6])
  expect(rows.find(row => row.censored)).toMatchObject({ censored: true, rateRatio: 1.6 })
  expect(rows.find(row => row.censored)?.p5).toBeUndefined()
  expect(rows.find(row => !row.censored)?.p5).toBe(candidate.vmafP5)
  expect(rows.every(row => row.sourceSha256 !== source('c').sourceSha256)).toBe(true)
})

it.each([0, 1])('preserves unqualified legacy observations during schema %i migration and permits new probes', async version => {
  const directory = await observationDirectory('optimstream-legacy-metadata-')
  const store = createOptimStreamObservationStore(directory)
  await store.upsert(identity, observation)
  const { colorEvidence: _colorEvidence, rangeEvidence: _rangeEvidence, ...oldBasis } = candidate.metricBasis
  const legacy = JSON.stringify({ ...observation, candidate: { ...candidate, metricBasis: oldBasis } })
  const legacyIdentity = 'd'.repeat(64)
  const db = new Database(path.join(directory, 'optimstream-observations.sqlite3'))
  try {
    db.prepare('INSERT INTO observations (identity, candidate_key, payload) VALUES (?, ?, ?)')
      .run(legacyIdentity, 'historic-key', legacy)
    db.pragma('user_version = ' + version)
  } finally { db.close() }
  // Even when an old JSON file exists, archived identities are not reimported.
  await writeFile(path.join(directory, 'observations-' + legacyIdentity + '.json'), '{legacy bytes}')
  expect(await store.read(legacyIdentity)).toEqual([])
  expect(await store.read(identity)).toEqual([observation])
  expect(await store.archivedObservationCount()).toBe(1)
  await store.upsert(legacyIdentity, observation)
  expect(await store.read(legacyIdentity)).toEqual([observation])
  const reopened = new Database(path.join(directory, 'optimstream-observations.sqlite3'))
  try {
    expect(reopened.prepare('SELECT identity, candidate_key, payload, reason FROM archived_observations').all())
      .toEqual([{ identity: legacyIdentity, candidate_key: 'historic-key', payload: legacy,
        reason: 'legacy-missing-color-range-evidence' }])
    expect(reopened.pragma('user_version', { simple: true })).toBe(2)
  } finally { reopened.close() }
})

it('reads same-title parameters across historical profiles without accepting obsolete scores as current evidence', async () => {
  const old = await observationDirectory('optimstream-old-profile-')
  const current = await observationDirectory('optimstream-current-profile-')
  const source = { sourceSha256: 'b'.repeat(64), compatibility: 'f'.repeat(64), maximumVideoRate: 500 }
  const historic = createOptimStreamObservationStore(old)
  await historic.upsert(identity, { ...observation, warmSource: source, candidate: { ...candidate, quality: 31.5 } })
  const store = createOptimStreamObservationStore(current, {}, old)
  const suggestions = await store.readSameSourceWarmStarts(source.sourceSha256, 500)
  const { candidateEncodingKey } = await import('@main/services/MeasuredOptimizationPolicy')
  expect(suggestions).toEqual([{ candidateKey: candidateEncodingKey({ ...candidate, quality: 31.5 }),
    probeWallMs: observation.probeWallMs, sameSource: true }])
  expect(await store.read(identity)).toHaveLength(1)
  expect(await store.readSameSourceWarmStarts('e'.repeat(64), 500)).toEqual([])
  expect(await store.readSameSourceWarmStarts(source.sourceSha256, 300)).toEqual([])
  expect(await createOptimStreamObservationStore(current, {}, old).read(identity)).toHaveLength(1)
  expect(await historic.read(identity)).toHaveLength(1)
})


it('applies the same censored-size numeric contract to writes and persisted transfer receipts', async () => {
  const directory = await observationDirectory('optimstream-censored-contract-')
  const store = createOptimStreamObservationStore(directory)
  const source = { sourceSha256: 'b'.repeat(64), compatibility: 'f'.repeat(64), maximumVideoRate: 500 }
  const current = { ...source, sourceSha256: 'c'.repeat(64) }
  const bound = { ...candidate, prefixOutputBytes: 2400, plannedSampleDurationSeconds: 3 }
  try {
    await store.upsertSizeRejection(identity, source, bound)
    expect(await store.readTransferObservations(current)).toMatchObject([{ censored: true, rateRatio: 1.6 }])
    for (const invalid of [
      { ...bound, prefixOutputBytes: 2400.5 },
      { ...bound, prefixOutputBytes: 1500 },
      { ...bound, plannedSampleDurationSeconds: -3 },
      { ...bound, plannedSampleDurationSeconds: Number.MIN_VALUE },
    ]) {
      await expect(store.upsertSizeRejection(identity, source, invalid)).rejects.toThrow('Invalid OptimStream censored size receipt')
      const db = new Database(path.join(directory, 'optimstream-observations.sqlite3'))
      try {
        db.prepare('UPDATE size_rejections SET payload = ? WHERE identity = ?')
          .run(JSON.stringify({ source, bound: invalid, timingMode: 'isolated' }), identity)
      } finally { db.close() }
      await expect(store.readTransferObservations(current)).rejects.toThrow('Invalid OptimStream censored size receipt')
    }
  } finally {
    await removeObservationDirectory(directory)
  }
})


it('validates indexed censored receipts on transfer and profile import without altering the original database', async () => {
  const directory = await observationDirectory('optimstream-indexed-receipts-')
  const previous = path.join(directory, 'previous')
  const current = path.join(directory, 'current')
  const source = { sourceSha256: 'b'.repeat(64), compatibility: 'f'.repeat(64), maximumVideoRate: 500 }
  const target = { ...source, sourceSha256: 'c'.repeat(64) }
  const bound = { ...candidate, prefixOutputBytes: 2400, plannedSampleDurationSeconds: 3 }
  const store = createOptimStreamObservationStore(previous)
  const filename = path.join(previous, 'optimstream-observations.sqlite3')
  try {
    await store.upsertSizeRejection(identity, source, bound)
    const imported = createOptimStreamObservationStore(current, {}, previous)
    expect(await imported.readTransferObservations(target)).toMatchObject([{ censored: true, rateRatio: 1.6 }])
    await expect(store.upsertSizeRejection(identity, source, bound, 'unknown' as never)).rejects.toThrow('Invalid OptimStream censored size receipt')
    const changed = JSON.stringify({ source: target, bound, timingMode: 'isolated' })
    const db = new Database(filename)
    try {
      db.prepare('UPDATE size_rejections SET payload = ? WHERE identity = ?').run(changed, identity)
    } finally { db.close() }
    await expect(store.readTransferObservations(target)).rejects.toThrow('differs from its payload')
    await expect(createOptimStreamObservationStore(path.join(directory, 'other'), {}, previous)
      .readTransferObservations(target)).rejects.toThrow('differs from its payload')
    const original = new Database(filename, { readonly: true })
    try {
      expect(original.prepare('SELECT payload FROM size_rejections WHERE identity = ?').get(identity)).toEqual({ payload: changed })
    } finally { original.close() }
  } finally {
    await removeObservationDirectory(directory)
  }
})


it('shares measured observation admission and removes run-local paths before persistence', async () => {
  const directory = await observationDirectory('optimstream-measured-admission-')
  const store = createOptimStreamObservationStore(directory)
  const command = ['-c:v', 'hevc_nvenc', '<output>']
  const { optimStreamCommandFingerprint } = await import('@main/services/transcoding/OptimStreamSourceIdentity.mjs')
  const measured = { ...candidate, samplePaths: ['private-sample.mkv'] }
  try {
    for (const row of [
      { ...measured, incompleteMeasurement: true },
      { ...measured, playbackBlockers: ['incompatible'] },
      { ...measured, metricBasis: undefined },
    ]) {
      expect(await store.upsertMeasured(identity, row, { probeWallMs: 42 }, () => {
        throw new Error('Rejected evidence must not construct a command')
      })).toBe(false)
    }
    expect(await store.read(identity)).toEqual([])
    expect(await store.upsertMeasured(identity, measured, { probeWallMs: 42, timingMode: 'desktop-review' }, () => command)).toBe(true)
    expect(await store.read(identity)).toEqual([{ candidate, probeWallMs: 42, timingMode: 'desktop-review', commandFingerprint: optimStreamCommandFingerprint(command) }])
  } finally {
    await removeObservationDirectory(directory)
  }
})

it('persists compact ranking evidence without raw noise vectors or recursive finalist reports', async () => {
  const directory = await observationDirectory('optimstream-compact-observation-')
  const store = createOptimStreamObservationStore(directory)
  const command = ['-c:v', 'hevc_nvenc']
  const measured = {
    ...candidate,
    grainDiagnostics: [{
      sampleIndex: 0,
      source: { status: 'measured' as const, sourceRemoved: { frames: 24, bitDepth: 8 as const, normalizedRms: { y: 1, u: 2, v: 3 } }, nativeNoise: { version: 3 } as never },
      structural: { frames: 24, vmafMean: 95, vmafP5: 90, cambiMean: 1 },
      acceptanceEvaluated: false as const,
    }],
    finalistValidation: { plan: {} as never, measurement: candidate },
  }
  try {
    expect(await store.upsertMeasured(identity, measured, { probeWallMs: 42 }, () => command)).toBe(true)
    const [stored] = await store.read(identity)
    expect(stored.candidate).not.toHaveProperty('finalistValidation')
    expect(stored.candidate.grainDiagnostics?.[0]).toEqual({
      sampleIndex: 0,
      source: { status: 'measured', sourceRemoved: measured.grainDiagnostics[0].source.sourceRemoved },
      structural: measured.grainDiagnostics[0].structural,
      acceptanceEvaluated: false,
    })
  } finally {
    await removeObservationDirectory(directory)
  }
})

it('reuses exact censored observations only with command-bound evidence and the same scope', async () => {
  const directory = await observationDirectory('optimstream-exact-size-')
  try {
    const store = createOptimStreamObservationStore(directory)
    const source = { sourceSha256: 'b'.repeat(64), compatibility: 'c'.repeat(64), maximumVideoRate: 500 }
    const bound = { ...candidate, prefixOutputBytes: 2400, plannedSampleDurationSeconds: 3 }
    const { optimStreamObservationMatches } = await import('@main/services/transcoding/OptimStreamSourceIdentity.mjs')
    await store.upsertSizeRejection(identity, source, bound)
    expect(await store.readSizeRejections(identity)).toEqual([])
    const command = ['-c:v', 'hevc_nvenc', '-cq', '18']
    await store.upsertSizeRejection(identity, source, bound, 'isolated', command)
    const rows = await store.readSizeRejections(identity)
    expect(rows).toHaveLength(1)
    expect(rows[0].bound).toEqual(bound)
    expect(optimStreamObservationMatches(rows[0].commandFingerprint, command)).toBe(true)
    expect(optimStreamObservationMatches(rows[0].commandFingerprint, [...command, '-preset', 'p7'])).toBe(false)
    expect(await store.readSizeRejections('d'.repeat(64))).toEqual([])
  } finally {
    await removeObservationDirectory(directory)
  }
})
