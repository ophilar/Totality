import { describe, it, expect, vi } from 'vitest'
import { getKodiMySQLConnectionService, type KodiMySQLConfig } from '@main/services/KodiMySQLConnectionService'

describe('Kodi MySQL pool identity and lifecycle', () => {
  const base: KodiMySQLConfig = { host: 'localhost', port: 3306, username: 'test', password: 'old' }
  type FakePool = { end: () => Promise<void> }
  const service = getKodiMySQLConnectionService()
  const internal = service as unknown as { getPoolKey(config: KodiMySQLConfig, owner?: string): string; pools: Map<string, FakePool> }

  it('includes credentials and effective transport configuration in connection identity', () => {
    const key = internal.getPoolKey(base)
    expect(key).toMatch(/^[a-f0-9]{64}$/)
    expect(internal.getPoolKey({ ...base, password: 'new' })).not.toBe(key)
    expect(internal.getPoolKey({ ...base, ssl: true })).not.toBe(key)
    expect(internal.getPoolKey({ ...base, connectionTimeout: 20000 })).not.toBe(key)
    expect(internal.getPoolKey({ ...base, ssl: false, connectionTimeout: 10000 })).toBe(key)
    expect(internal.getPoolKey({ ...base, videoDatabaseName: 'MyVideos121' })).toBe(key)
  })

  it('separates otherwise identical connections by provider owner', () => {
    expect(internal.getPoolKey(base, 'first')).not.toBe(internal.getPoolKey(base, 'second'))
    expect(internal.getPoolKey(base, 'first')).not.toBe(internal.getPoolKey(base))
  })

  it('removes a closing pool before awaiting disposal and retains a replacement', async () => {
    const key = internal.getPoolKey(base)
    let release!: () => void
    const old = { end: vi.fn(() => new Promise<void>(resolve => { release = resolve })) }
    const replacement = { end: vi.fn(async () => undefined) }
    internal.pools.set(key, old)
    try {
      const closing = service.closePool(base)
      expect(internal.pools.has(key)).toBe(false)
      internal.pools.set(key, replacement)
      release()
      await closing
      expect(internal.pools.get(key)).toBe(replacement)
    } finally {
      internal.pools.delete(key)
    }
  })

  it('attempts to close every pool even when one fails', async () => {
    const first = internal.getPoolKey(base)
    const second = internal.getPoolKey({ ...base, password: 'new' })
    const failure = { end: vi.fn(async () => { throw new Error('close failed') }) }
    const success = { end: vi.fn(async () => undefined) }
    internal.pools.set(first, failure)
    internal.pools.set(second, success)
    try {
      await expect(service.closeAllPools()).rejects.toThrow('Failed to close Kodi MySQL pools')
      expect(failure.end).toHaveBeenCalledOnce()
      expect(success.end).toHaveBeenCalledOnce()
      expect(internal.pools.size).toBe(0)
    } finally {
      internal.pools.clear()
    }
  })
})
