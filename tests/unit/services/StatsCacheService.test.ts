import { describe, expect, it, vi } from 'vitest'
import { StatsCacheService } from '../../../src/main/services/StatsCacheService'

vi.mock('../../../src/main/ipc/utils/safeSend', () => ({ safeSend: vi.fn() }))

type FetchStats = (cache: StatsCacheService, fetch: () => Promise<string>) => Promise<string>
const cases: [string, FetchStats][] = [
  ['series', (cache, fetch) => cache.getSeriesStats(fetch)],
  ['collection', (cache, fetch) => cache.getCollectionStats(fetch)],
  ['music completeness', (cache, fetch) => cache.getMusicCompleteness('source', fetch)],
]

describe('statistics cache invalidation', () => {
  it.each(cases)('does not restore stale %s after invalidation', async (_name, read) => {
    const cache = new StatsCacheService()
    let resolveOld!: (value: string) => void
    const old = read(cache, () => new Promise(resolve => { resolveOld = resolve }))

    cache.invalidate()
    const fresh = vi.fn(async () => 'fresh')
    expect(await read(cache, fresh)).toBe('fresh')
    resolveOld('stale')
    expect(await old).toBe('stale')

    expect(await read(cache, fresh)).toBe('fresh')
    expect(fresh).toHaveBeenCalledTimes(1)
  })

  it.each(cases)('re-fetches %s after invalidation', async (_name, read) => {
    const cache = new StatsCacheService()
    const fetch = vi.fn(async () => 'value')
    await read(cache, fetch)
    await read(cache, fetch)
    expect(fetch).toHaveBeenCalledTimes(1)
    cache.invalidate()
    await read(cache, fetch)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
