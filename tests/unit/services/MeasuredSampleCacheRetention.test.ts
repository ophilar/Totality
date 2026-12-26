import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectProtectedSampleKeys, pruneAbandonedCalibrationSamples, pruneMeasuredSampleCache } from '@main/services/transcoding/MeasuredSampleCacheRetention'
import { APP_CONFIG } from '@main/config'
import { MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION } from '@main/services/MeasuredOptimizationPolicy'

describe('measured-sample disk cache retention', () => {
  const roots: string[] = []
  const prefix = 'transcoding.measurement.'
  const now = Date.now()
  const old = new Date(now - 40 * 24 * 60 * 60 * 1000)
  const key = (char: string) => char.repeat(64)

  async function root() {
    const dir = await mkdtemp(join(tmpdir(), 'totality-sample-retention-'))
    roots.push(dir)
    return dir
  }
  async function sample(directory: string, name: string, age = old): Promise<string> {
    const dir = join(directory, name)
    await mkdir(dir)
    await writeFile(join(dir, 'sample.mkv'), 'sample bytes')
    await utimes(dir, age, age)
    return dir
  }
  async function junctionOrSkip(skip: (reason?: string) => void, target: string, link: string): Promise<boolean> {
    try {
      await symlink(target, link, 'junction')
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') {
        skip('Windows junction creation is unavailable in this environment')
        return false
      }
      throw error
    }
  }
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('protects samples from reviews, resumable checkpoints and queued jobs', async () => {
    const dir = await root()
    const reviewed = key('a'), checkpoint = key('b'), queued = key('c'), referenced = key('d'), expired = key('e')
    for (const name of [reviewed, checkpoint, queued, referenced, expired]) await sample(dir, name)
    const reviews = { review: JSON.stringify({ result: { episodes: [{ samplePaths: [join(dir, reviewed, 'sample.mkv')] }] } }) }
    const checkpoints = { checkpoint: JSON.stringify({ version: 1, plan: {
      samplePaths: [join(dir, checkpoint, 'sample.mkv')],
      sourceAnalysis: { optimizationMeasurement: { cacheKey: referenced } },
    } }) }
    const protectedKeys = collectProtectedSampleKeys(dir, reviews, checkpoints, [join(dir, queued, 'sample.mkv')])
    expect(protectedKeys).toEqual(new Set([reviewed, checkpoint, queued, referenced]))
    const records = Object.fromEntries([reviewed, checkpoint, queued, referenced, expired].map(name =>
      [prefix + name, JSON.stringify({ cacheKey: name, complete: true })]))
    const deleteRecord = vi.fn(async () => undefined)
    const result = await pruneMeasuredSampleCache({ root: dir, records, protectedKeys, settingPrefix: prefix, deleteRecord, now, maxBytes: 0 })
    expect(result.removed).toBe(1)
    expect(deleteRecord).toHaveBeenCalledExactlyOnceWith(prefix + expired)
    expect(() => collectProtectedSampleKeys(dir, reviews, { broken: '{"version":1}' }, [])).toThrow('Unrecognized preflight checkpoint')
    expect(() => collectProtectedSampleKeys(dir, reviews, { broken: '{"version":1,"plan":{"samplePaths":"invalid"}}' }, [])).toThrow('Invalid sample owner paths')
  })

  it('reclaims only old unreferenced completed and orphaned cache entries', async () => {
    const dir = await root()
    const evict = key('a'), orphan = key('b'), protectedKey = key('c'), incomplete = key('d'), newKey = key('e')
    for (const name of [evict, orphan, protectedKey, incomplete]) await sample(dir, name)
    await sample(dir, newKey, new Date(now))
    const records = Object.fromEntries([evict, protectedKey, incomplete, newKey].map(name =>
      [prefix + name, JSON.stringify({ cacheKey: name, complete: name !== incomplete })]))
    const deleteRecord = vi.fn(async (setting: string) => { delete records[setting] })
    const result = await pruneMeasuredSampleCache({
      root: dir, records, protectedKeys: new Set([protectedKey]), settingPrefix: prefix,
      deleteRecord, now, maxBytes: 1,
    })
    expect(result.removed).toBe(2)
    expect(result.reclaimedBytes).toBeGreaterThan(0)
    expect(deleteRecord).toHaveBeenCalledExactlyOnceWith(prefix + evict)
    expect((await readdir(dir)).sort()).toEqual([incomplete, protectedKey, newKey].sort())
    expect(await stat(join(dir, protectedKey))).toBeDefined()
  })

  it('immediately removes unowned older-version completed and incomplete caches while preserving ownership', async () => {
    const dir = await root()
    const names = 'abcdef0123'.split('').map(key)
    const [oldMeasurement, oldSearch, reviewed, checkpoint, queued, active, currentPartial, futurePartial, malformed, unknown] = names
    for (const name of names) await sample(dir, name, new Date(now))
    const records = Object.fromEntries(names.map(name => [prefix + name, JSON.stringify({
      cacheKey: name, complete: false, version: MEASUREMENT_VERSION - 1, searchVersion: OPTIMIZATION_SEARCH_VERSION - 1,
    })]))
    records[prefix + oldMeasurement] = JSON.stringify({ cacheKey: oldMeasurement, complete: true, version: MEASUREMENT_VERSION - 1, searchVersion: OPTIMIZATION_SEARCH_VERSION })
    records[prefix + oldSearch] = JSON.stringify({ cacheKey: oldSearch, complete: false, version: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION - 1 })
    records[prefix + currentPartial] = JSON.stringify({ cacheKey: currentPartial, complete: false, version: MEASUREMENT_VERSION, searchVersion: OPTIMIZATION_SEARCH_VERSION })
    records[prefix + futurePartial] = JSON.stringify({ cacheKey: futurePartial, complete: false, version: MEASUREMENT_VERSION + 1, searchVersion: OPTIMIZATION_SEARCH_VERSION + 1 })
    records[prefix + malformed] = '{'
    records[prefix + unknown] = JSON.stringify({ cacheKey: unknown, complete: false, version: MEASUREMENT_VERSION - 1 })
    const protectedKeys = collectProtectedSampleKeys(dir,
      { review: JSON.stringify({ result: { episodes: [{ samplePaths: [join(dir, reviewed, 'sample.mkv')] }] } }) },
      { checkpoint: JSON.stringify({ version: 1, plan: { sourceAnalysis: { optimizationMeasurement: { cacheKey: checkpoint } } } }) },
      [join(dir, queued, 'sample.mkv')])
    const deleteRecord = vi.fn(async () => undefined)
    const result = await pruneMeasuredSampleCache({ root: dir, records, protectedKeys, settingPrefix: prefix, deleteRecord, now, isActive: name => name === active })
    expect(result).toEqual({ removed: 2, reclaimedBytes: 24 })
    expect(deleteRecord.mock.calls).toHaveLength(2)
    expect(deleteRecord).toHaveBeenCalledWith(prefix + oldMeasurement)
    expect(deleteRecord).toHaveBeenCalledWith(prefix + oldSearch)
    expect((await readdir(dir)).sort()).toEqual(names.filter(name => name !== oldMeasurement && name !== oldSearch).sort())
  })

  it('reclaims abandoned calibration samples only when optimization is idle and never follows links', async ({ skip }) => {
    const parent = await root()
    const dir = join(parent, 'samples'), external = join(parent, 'media')
    await mkdir(dir)
    await mkdir(external)
    await writeFile(join(external, 'movie.mkv'), 'media')
    const abandoned = 'calibration_task_123_abc_measuring-h264-to-hevc_0'
    const unrelated = ['cache', 'preflight_example', 'calibration_task_123_abc_unknown_0']
    for (const name of [abandoned, ...unrelated]) await sample(dir, name)
    const linked = 'calibration_task_123_abc_measuring-h264-to-av1_1'
    if (!await junctionOrSkip(skip, external, join(dir, linked))) return
    if (!await junctionOrSkip(skip, external, join(dir, abandoned, 'external'))) return
    expect(await pruneAbandonedCalibrationSamples(dir, () => true)).toEqual({ removed: 0, reclaimedBytes: 0 })
    expect(await pruneAbandonedCalibrationSamples(dir, () => false)).toEqual({ removed: 1, reclaimedBytes: 12 })
    expect((await readdir(dir)).sort()).toEqual([linked, ...unrelated].sort())
    expect(await readFile(join(external, 'movie.mkv'), 'utf8')).toBe('media')
    const linkedRoot = join(parent, 'linked-root')
    if (!await junctionOrSkip(skip, external, linkedRoot)) return
    await expect(pruneAbandonedCalibrationSamples(linkedRoot, () => false)).rejects.toThrow('not an ordinary directory')
  })

  it('rejects a redirected cache root or sample-root parent without touching external files', async ({ skip }) => {
    const base = await root()
    const external = join(base, 'external'), parent = join(base, 'samples')
    await mkdir(external)
    await mkdir(parent)
    const externalCache = join(external, 'cache')
    await mkdir(externalCache)
    const name = key('a')
    const media = await sample(externalCache, name)
    if (!await junctionOrSkip(skip, externalCache, join(parent, 'cache'))) return
    if (!await junctionOrSkip(skip, external, join(base, 'linked-parent'))) return
    const deleteRecord = vi.fn(async () => undefined)
    for (const cacheRoot of [join(parent, 'cache'), join(base, 'linked-parent', 'cache')]) {
      await expect(pruneMeasuredSampleCache({ root: cacheRoot, records: {}, protectedKeys: new Set(),
        settingPrefix: prefix, deleteRecord, force: true, now })).rejects.toThrow('not an ordinary directory')
    }
    expect(deleteRecord).not.toHaveBeenCalled()
    expect(await readFile(join(media, 'sample.mkv'), 'utf8')).toBe('sample bytes')
  })

  it('never follows or deletes unrelated directories or symbolic links', async () => {
    const dir = await root()
    await sample(dir, 'user-made-directory')
    const records = {}
    const result = await pruneMeasuredSampleCache({
      root: dir, records, protectedKeys: new Set(), settingPrefix: prefix,
      deleteRecord: vi.fn(), now, maxBytes: 0,
    })
    expect(result.removed).toBe(0)
    expect(await readdir(dir)).toEqual(['user-made-directory'])
  })

  it('respects the centrally configured minimum retention age even above budget', async () => {
    const dir = await root()
    const recent = key('a')
    const minAge = APP_CONFIG.transcoding.measuredSampleCache.minEvictionAgeMs
    await sample(dir, recent, new Date(now - minAge + 1000))
    const record = { [prefix + recent]: JSON.stringify({ cacheKey: recent, complete: true }) }
    const result = await pruneMeasuredSampleCache({
      root: dir, records: record, protectedKeys: new Set(), settingPrefix: prefix,
      deleteRecord: vi.fn(), now, maxBytes: 0,
    })
    expect(result.removed).toBe(0)
    expect(await readdir(dir)).toContain(recent)
  })

  it('force mode removes recent completed entries for explicit cleanup', async () => {
    const dir = await root()
    const recent = key('e')
    await sample(dir, recent, new Date(now))
    const deleteRecord = vi.fn(async () => undefined)
    const result = await pruneMeasuredSampleCache({
      root: dir,
      records: { [prefix + recent]: JSON.stringify({ cacheKey: recent, complete: true }) },
      protectedKeys: new Set(),
      settingPrefix: prefix,
      deleteRecord,
      force: true,
      now,
    })
    expect(result.removed).toBe(1)
    expect(deleteRecord).toHaveBeenCalledExactlyOnceWith(prefix + recent)
    expect(await readdir(dir)).toEqual([])
  })

  it('preserves active old cache entries even when over budget', async () => {
    const dir = await root()
    const active = key('f')
    await sample(dir, active)
    const result = await pruneMeasuredSampleCache({
      root: dir, records: { [prefix + active]: JSON.stringify({ cacheKey: active, complete: true }) },
      protectedKeys: new Set(), settingPrefix: prefix, deleteRecord: vi.fn(),
      isActive: candidate => candidate === active, now, maxBytes: 0,
    })
    expect(result.removed).toBe(0)
  })
})
