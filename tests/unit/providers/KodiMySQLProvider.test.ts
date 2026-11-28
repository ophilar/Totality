import { describe, expect, it, vi, beforeEach } from 'vitest'

const { createPool, query, testConnection, closePool } = vi.hoisted(() => ({
  createPool: vi.fn(), query: vi.fn(), testConnection: vi.fn(), closePool: vi.fn(),
}))
vi.mock('@main/services/KodiMySQLConnectionService', () => ({
  getKodiMySQLConnectionService: () => ({ createPool, query, testConnection, closePool }),
}))
import { KodiMySQLProvider } from '@main/providers/kodi/KodiMySQLProvider'

describe('restored Kodi MySQL provider', () => {
  const provider = () => new KodiMySQLProvider({
    sourceId: 'restored', sourceType: 'kodi-mysql', displayName: 'Kodi',
    connectionConfig: { host: 'localhost', username: 'kodi', password: 'secret', videoDatabaseName: 'MyVideos121' },
  })
  beforeEach(() => {
    vi.resetAllMocks()
    createPool.mockResolvedValue({})
    query.mockResolvedValue([{ count: 2 }])
    testConnection.mockResolvedValue({ success: true })
  })
  it('acquires service-owned pools for persisted credentials without a new login', async () => {
    expect(await provider().getLibraries()).toEqual([
      { id: 'movies', name: 'Movies', type: 'movie', itemCount: 2 },
      { id: 'tvshows', name: 'TV Shows', type: 'show', itemCount: 2 },
    ])
    expect(createPool).toHaveBeenCalledWith(expect.objectContaining({ username: 'kodi', videoDatabaseName: 'MyVideos121' }))
    expect(query).toHaveBeenCalledTimes(2)
  })
  it('reports connection failure rather than returning an apparently empty library', async () => {
    query.mockRejectedValue(new Error('offline'))
    await expect(provider().getLibraries()).rejects.toThrow('Could not read any configured Kodi MySQL database')
  })
  it('uses current connection evidence to determine authentication', async () => {
    expect(await provider().isAuthenticated()).toBe(true)
    testConnection.mockResolvedValue({ success: false })
    expect(await provider().isAuthenticated()).toBe(false)
  })
})
