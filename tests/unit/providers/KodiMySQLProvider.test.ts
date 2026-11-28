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
    expect(createPool).toHaveBeenCalledWith(expect.objectContaining({ username: 'kodi', videoDatabaseName: 'MyVideos121' }), expect.any(String))
    expect(query).toHaveBeenCalledTimes(2)
  })
  it('reports connection failure rather than returning an apparently empty library', async () => {
    query.mockRejectedValue(new Error('offline'))
    await expect(provider().getLibraries()).rejects.toThrow('Could not read any configured Kodi MySQL database')
  })
  it('preserves the prior connection configuration when new authentication fails', async () => {
    const instance = provider()
    testConnection.mockResolvedValueOnce({ success: false, error: 'Invalid credentials' })
    expect(await instance.authenticate({ host: 'other', username: 'other', password: 'invalid' })).toMatchObject({ success: false })
    expect(instance.getConnectionConfig()).toMatchObject({ host: 'localhost', username: 'kodi', videoDatabaseName: 'MyVideos121' })
    await instance.getLibraries()
    expect(createPool).toHaveBeenCalledWith(expect.objectContaining({ host: 'localhost', username: 'kodi' }), expect.any(String))
  })
  it('keeps a disconnected provider inactive until explicitly authenticated again', async () => {
    const instance = provider()
    await instance.disconnect()
    expect(await instance.isAuthenticated()).toBe(false)
    await expect(instance.getLibraries()).rejects.toThrow('Could not read any configured Kodi MySQL database')
    expect(createPool).not.toHaveBeenCalled()
    testConnection.mockResolvedValue({ success: true, videoDatabaseName: 'MyVideos121' })
    expect(await instance.authenticate({ host: 'localhost', username: 'kodi', password: 'secret' })).toMatchObject({ success: true })
    expect(await instance.isAuthenticated()).toBe(true)
  })
  it('isolates pool ownership for independent provider instances with identical credentials', async () => {
    const first = provider()
    const second = provider()
    await first.getLibraries()
    await second.getLibraries()
    const firstOwner = createPool.mock.calls[0][1]
    const secondOwner = createPool.mock.calls[2][1]
    expect(firstOwner).not.toBe(secondOwner)
    await first.disconnect()
    expect(closePool).toHaveBeenCalledWith(expect.any(Object), firstOwner)
    expect(closePool).not.toHaveBeenCalledWith(expect.any(Object), secondOwner)
  })
  it('uses current connection evidence to determine authentication', async () => {
    expect(await provider().isAuthenticated()).toBe(true)
    testConnection.mockResolvedValue({ success: false })
    expect(await provider().isAuthenticated()).toBe(false)
  })
})
