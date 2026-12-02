/**
 * IPC Handler Registration & Integration Tests
 *
 * Tests that IPC handlers are registered correctly, validate inputs,
 * and handle errors gracefully. Uses the mocked ipcMain from setup.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ipcMain } from 'electron'
import { z } from 'zod'

// Track registered handlers
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()

// Override ipcMain.handle to capture registrations
vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
  handlers.set(channel, handler)
  return undefined as never
})

// Shared mock database — same instance returned every call
const sharedMockDb = {
  getMediaItems: vi.fn(() => []),
  countMediaItems: vi.fn(() => 0),
  getTVShows: vi.fn(() => []),
  countTVShows: vi.fn(() => 0),
  countTVEpisodes: vi.fn(() => 0),
  getMediaItemById: vi.fn(() => null),
  upsertMediaItem: vi.fn(() => 1),
  deleteMediaItem: vi.fn(),
  getMediaItemVersions: vi.fn(() => []),
  getQualityScores: vi.fn(() => []),
  getQualityScoreByMediaId: vi.fn(() => null),
  upsertQualityScore: vi.fn(() => 1),
  getSetting: vi.fn(() => null),
  setSetting: vi.fn(),
  getMediaSources: vi.fn(() => []),
  getAggregatedSourceStats: vi.fn(() => ({ totalSources: 0, enabledSources: 0, totalItems: 0, bySource: [] })),
  getLetterOffset: vi.fn(() => 0),
  getExclusions: vi.fn(() => []),
  addExclusion: vi.fn(() => 1),
  removeExclusion: vi.fn(),
  exportData: vi.fn(() => ({})),
  importData: vi.fn(() => ({ imported: 0, errors: [] })),
  resetDatabase: vi.fn(),
  getDbSize: vi.fn(() => 1024),
  getDbPath: vi.fn(() => '/mock/path/totality.db'),
}

// Mock all service dependencies
vi.mock('../../src/main/database/getDatabase', () => ({
  getDatabase: vi.fn(() => sharedMockDb),
}))

vi.mock('../../src/main/services/QualityAnalyzer', () => ({
  getQualityAnalyzer: vi.fn(() => ({
    invalidateThresholdsCache: vi.fn(),
    getQualityDistribution: vi.fn(() => ({})),
  })),
}))

vi.mock('../../src/main/services/TMDBService', () => ({
  getTMDBService: vi.fn(() => ({
    refreshApiKey: vi.fn(),
  })),
}))

vi.mock('../../src/main/providers/kodi/KodiDatabaseSchema', () => ({
  invalidateNfsMappingsCache: vi.fn(),
}))

vi.mock('fs/promises', () => ({
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    access: vi.fn(),
    stat: vi.fn(() => ({ size: 1024 })),
  },
}))

// Import AFTER mocks
const { registerDatabaseHandlers } = await import('../../src/main/ipc/database')
const { createValidatedIpcHandler, createValidatedIpcHandlerWithEvent, createIpcHandler, createIpcHandlerWithEvent, createSyncHandler, getRegisteredIpcHandlers, createAuthenticatedWebRpcEvent } = await import('../../src/main/ipc/utils/createHandler')

describe('IPC Handler Registration', () => {
  beforeEach(() => {
    handlers.clear()
    vi.mocked(ipcMain.handle).mockClear()
  })

  describe('registerDatabaseHandlers', () => {
    beforeEach(() => {
      registerDatabaseHandlers()
    })

    it('registers all expected database handlers', () => {
      const expectedHandlers = [
        'db:getMediaItems',
        'db:countMediaItems',
        'db:getTVShows',
        'db:countTV',
        'db:getMediaItemById',
        'db:upsertMediaItem',
        'db:deleteMediaItem',
        'db:getMediaItemVersions',
        'db:getQualityScores',
        'db:getQualityScoreByMediaId',
        'db:upsertQualityScore',
        'db:getSetting',
        'db:setSetting',
      ]

      for (const channel of expectedHandlers) {
        expect(handlers.has(channel), `Handler '${channel}' should be registered`).toBe(true)
      }
    })

    it('dispatches show and episode counts with the same validated filters', async () => {
      const handler = handlers.get('db:countTV')!
      const event = { senderFrame: { url: 'file:///test' } }
      const filters = { sourceId: 'src-1', libraryId: 'lib-1' }
      sharedMockDb.countTVShows.mockReturnValueOnce(7)
      sharedMockDb.countTVEpisodes.mockReturnValueOnce(24)
      expect(await handler(event, 'shows', filters)).toBe(7)
      expect(await handler(event, 'episodes', filters)).toBe(24)
      expect(sharedMockDb.countTVShows).toHaveBeenCalledWith(expect.objectContaining(filters))
      expect(sharedMockDb.countTVEpisodes).toHaveBeenCalledWith(expect.objectContaining(filters))
      await expect(handler(event, 'movies', filters)).rejects.toThrow('Validation failed')
      expect(handlers.has('db:countTVShows')).toBe(false)
      expect(handlers.has('db:countTVEpisodes')).toBe(false)
    })

    it('db:getMediaItemById rejects non-positive integer', async () => {
      const handler = handlers.get('db:getMediaItemById')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, -1)).rejects.toThrow('Validation failed')
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, 'abc')).rejects.toThrow('Validation failed')
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, 0)).rejects.toThrow('Validation failed')
    })

    it('db:getMediaItemById accepts valid id', async () => {
      const handler = handlers.get('db:getMediaItemById')!
      const result = await handler({ senderFrame: { url: 'file:///test' } } as never, 42)
      expect(result).toBeNull() // mock returns null
    })

    it('db:getSetting rejects empty key', async () => {
      const handler = handlers.get('db:getSetting')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, '')).rejects.toThrow('Validation failed')
    })

    it('db:getSetting accepts valid key', async () => {
      const handler = handlers.get('db:getSetting')!
      const result = await handler({ senderFrame: { url: 'file:///test' } } as never, 'tmdb_api_key')
      expect(result).toBeNull() // mock returns null
    })

    it('db:setSetting rejects key exceeding max length', async () => {
      const handler = handlers.get('db:setSetting')!
      const mockEvent = { sender: { id: 1 }, senderFrame: { url: 'file:///test' } } as never
      await expect(handler(mockEvent, 'a'.repeat(201), 'value')).rejects.toThrow('Validation failed')
    })

    it('db:deleteMediaItem rejects non-integer id', async () => {
      const handler = handlers.get('db:deleteMediaItem')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, 'not-a-number')).rejects.toThrow('Validation failed')
    })

    it('db:getMediaItems accepts undefined filters', async () => {
      const handler = handlers.get('db:getMediaItems')!
      const result = await handler({ senderFrame: { url: 'file:///test' } } as never, undefined)
      expect(Array.isArray(result)).toBe(true)
    })

    it('db:getMediaItems preserves the slim projection and rejects invalid projections', async () => {
      const handler = handlers.get('db:getMediaItems')!
      const event = { senderFrame: { url: 'file:///test' } } as never
      sharedMockDb.getMediaItems.mockClear()
      await handler(event, { type: 'movie' }, 'card')
      expect(sharedMockDb.getMediaItems).toHaveBeenCalledWith(expect.objectContaining({ type: 'movie' }), 'card')
      await expect(handler(event, undefined, 'invalid')).rejects.toThrow('Validation failed')
      expect(sharedMockDb.getMediaItems).toHaveBeenCalledTimes(1)
    })

    it('db:getTVShows rejects invalid sortBy', async () => {
      const handler = handlers.get('db:getTVShows')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, { sortBy: 'DROP TABLE' })).rejects.toThrow('Validation failed')
    })

    it('db:countMediaItems rejects invalid filter type', async () => {
      const handler = handlers.get('db:countMediaItems')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, { type: 'invalid' })).rejects.toThrow('Validation failed')
    })

    it('db:getLetterOffset validates required params', async () => {
      const handler = handlers.get('db:getLetterOffset')!
      await expect(handler({ senderFrame: { url: 'file:///test' } } as never, {})).rejects.toThrow('Validation failed')
    })
  })
})

describe('IPC Handler Error Handling', () => {
  beforeEach(() => {
    handlers.clear()
    vi.mocked(ipcMain.handle).mockClear()
    registerDatabaseHandlers()
  })

  it('handlers throw errors with context for invalid input', async () => {
    const handler = handlers.get('db:getMediaItemById')!
    try {
      await handler({ senderFrame: { url: 'file:///test' } } as never, 'invalid')
      expect.fail('should throw')
    } catch (error) {
      expect((error as Error).message).toContain('db:getMediaItemById')
    }
  })

  it('handlers propagate service errors', async () => {
    // Temporarily make the shared mock throw
    sharedMockDb.getMediaItemById.mockImplementationOnce(() => {
      throw new Error('Database connection lost')
    })

    const handler = handlers.get('db:getMediaItemById')!
    await expect(handler({ senderFrame: { url: 'file:///test' } } as never, 1)).rejects.toThrow('Database connection lost')
  })
})

describe('Shared IPC handler behavior', () => {
  const event = { senderFrame: { url: 'file:///totality/index.html' }, sender: { id: 23 } } as never

  beforeEach(() => {
    handlers.clear()
    vi.mocked(ipcMain.handle).mockClear()
  })

  it('preserves tuple validation, argument order, and transformed values', async () => {
    createValidatedIpcHandler('test:tuple', z.tuple([z.string().trim(), z.number().int()]),
      async (title, count) => `${title}:${count}`)
    const invoke = handlers.get('test:tuple')!
    await expect(invoke(event, '  film  ', 3)).resolves.toBe('film:3')
    await expect(invoke(event, 'film', 'invalid')).rejects.toThrow('Validation failed')
  })

  it('passes authenticated event and parsed arguments to event-aware handlers', async () => {
    createValidatedIpcHandlerWithEvent('test:event', z.tuple([z.string()]),
      async (ipcEvent, value) => `${ipcEvent.sender.id}:${value}`)
    await expect(handlers.get('test:event')!(event, 'ready')).resolves.toBe('23:ready')
  })

  it('preserves error propagation and calls the error hook exactly once', async () => {
    const onError = vi.fn()
    const failure = new Error('service failed')
    createIpcHandler('test:failure', async () => { throw failure }, { onError })
    await expect(handlers.get('test:failure')!(event)).rejects.toBe(failure)
    expect(onError).toHaveBeenCalledExactlyOnceWith('test:failure', failure)
  })

  it('preserves event-aware and synchronous handler behavior', async () => {
    createIpcHandlerWithEvent('test:with-event', async (ipcEvent, text: string) => `${ipcEvent.sender.id}:${text}`)
    createSyncHandler('test:sync', (number: number) => number * 2)
    await expect(handlers.get('test:with-event')!(event, 'hello')).resolves.toBe('23:hello')
    expect(handlers.get('test:sync')!(event, 9)).toBe(18)
  })

  it('shares the same validated handler across Electron and authenticated web RPC', async () => {
    const call = vi.fn(async (value: string) => value)
    createValidatedIpcHandler('test:shared-transport', z.string().trim(), call)
    const handler = getRegisteredIpcHandlers().get('test:shared-transport')!
    expect(handler).toBe(handlers.get('test:shared-transport'))
    const webEvent = createAuthenticatedWebRpcEvent({
      id: -1, once: vi.fn(), removeListener: vi.fn(), send: vi.fn(), isDestroyed: () => false,
    })
    await expect(handler(webEvent, ' web ')).resolves.toBe('web')
    await expect(handler(event, ' desktop ')).resolves.toBe('desktop')
    await expect(handler(webEvent, 123)).rejects.toThrow('Validation failed')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('shares the exact synchronous handler with the web transport', () => {
    createSyncHandler('test:shared-sync', () => 'ready')
    expect(getRegisteredIpcHandlers().get('test:shared-sync')).toBe(handlers.get('test:shared-sync'))
  })

  it('rejects missing sender frames before executing the handler', async () => {
    const call = vi.fn(async () => 'unreachable')
    createIpcHandler('test:unauthorized', call)
    await expect(handlers.get('test:unauthorized')!({})).rejects.toThrow('Unauthorized IPC request')
    expect(call).not.toHaveBeenCalled()
  })
})
