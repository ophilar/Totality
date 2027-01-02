import { beforeAll, describe, expect, it } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { registerDatabaseHandlers } from '../../../src/main/ipc/database'
import { registerCollectionHandlers } from '../../../src/main/ipc/collections'
import { registerSeriesHandlers } from '../../../src/main/ipc/series'
import { registerSourceHandlers } from '../../../src/main/ipc/sources'
import { getRegisteredIpcHandlers } from '../../../src/main/ipc/utils/createHandler'
import {
  NonEmptyStringSchema,
  OptionalSourceIdSchema,
  PositiveIntSchema,
  SourceIdSchema,
  validateInput,
} from '../../../src/main/validation/schemas'
import { decodeRpcArguments } from '../../../src/shared/ipcArguments'
import { IPC_CHANNELS } from '../../../src/shared/ipcChannels'

// The existing node test setup replaces Electron's transport only. These cases
// dispatch the actual registered application handlers, without service/database
// doubles, without initializing a database, and without contacting a provider.
const event = { senderFrame: { url: 'file:///test' } } as IpcMainInvokeEvent

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = getRegisteredIpcHandlers().get(channel)
  if (!handler) throw new Error(`Handler not registered: ${channel}`)
  return handler(event, ...args)
}

beforeAll(() => {
  registerDatabaseHandlers()
  registerCollectionHandlers()
  registerSeriesHandlers()
  registerSourceHandlers()
})

describe('source authority IPC validation', () => {
  const scopedReads: [string, readonly unknown[]][] = [
    [IPC_CHANNELS.dbGetStorageAnalytics, []],
    [IPC_CHANNELS.dbGetDuplicateMedia, []],
    [IPC_CHANNELS.dbGetRecentlyUpgraded, [undefined]],
    [IPC_CHANNELS.personGetCompleteness, [undefined]],
    [IPC_CHANNELS.collectionsGetStats, []],
    [IPC_CHANNELS.seriesGetStats, []],
  ]

  it.each(scopedReads)('rejects malformed explicit source scope on %s', async (channel, prefix) => {
    for (const sourceId of [null, false, 0, '', { sourceId: 'another-source' }, 'x'.repeat(201)]) {
      await expect(invoke(channel, ...prefix, sourceId))
        .rejects.toThrow(`[${channel}.sourceId] Validation failed`)
    }
  })

  it('keeps omitted web and desktop scope distinct from explicit invalid scope', () => {
    expect(validateInput(OptionalSourceIdSchema, undefined)).toBeUndefined()
    expect(validateInput(OptionalSourceIdSchema, decodeRpcArguments([null], [0])[0])).toBeUndefined()
    expect(validateInput(OptionalSourceIdSchema, 'plex-source')).toBe('plex-source')
    expect(() => validateInput(OptionalSourceIdSchema, decodeRpcArguments([null])[0])).toThrow('Validation failed')
  })

  it('rejects an invalid person filter rather than querying all persons', async () => {
    await expect(invoke(IPC_CHANNELS.personGetCompleteness, false, undefined))
      .rejects.toThrow('[person:getCompleteness.personType] Validation failed')
  })
})

describe('Plex IPC validation before provider dispatch', () => {
  it('requires positive integer PINs and non-empty credential fields', async () => {
    for (const pin of [0, -1, 1.5, '1', null, undefined]) {
      expect(() => validateInput(PositiveIntSchema, pin)).toThrow('Validation failed')
    }
    expect(validateInput(PositiveIntSchema, 1)).toBe(1)
    // A structured-clone-compatible malformed object that cannot be converted
    // to a URL string: even the unguarded implementation cannot issue a request.
    await expect(invoke(IPC_CHANNELS.plexCheckAuth, { toString: null, valueOf: null }))
      .rejects.toThrow('[plex:checkAuth.pinId] Validation failed')

    await expect(invoke(IPC_CHANNELS.plexAuthenticateAndDiscover, '', 'Server'))
      .rejects.toThrow('[plex:authenticateAndDiscover.token] Validation failed')
    // A test value invalid as an HTTP header. If this validation is regressed,
    // Node fetch rejects the header locally instead of contacting Plex.
    await expect(invoke(IPC_CHANNELS.plexAuthenticateAndDiscover, 'invalid\r\nheader', null))
      .rejects.toThrow('[plex:authenticateAndDiscover.displayName] Validation failed')
  })

  it('requires explicit source and server identities', async () => {
    for (const id of [null, '', 7, 'x'.repeat(201)]) {
      expect(() => validateInput(SourceIdSchema, id)).toThrow('Validation failed')
      await expect(invoke(IPC_CHANNELS.plexGetServers, id))
        .rejects.toThrow('[plex:getServers.sourceId] Validation failed')
      await expect(invoke(IPC_CHANNELS.plexSelectServer, id, 'server-id'))
        .rejects.toThrow('[plex:selectServer.sourceId] Validation failed')
    }
    expect(validateInput(SourceIdSchema, 'plex-source')).toBe('plex-source')
    expect(validateInput(NonEmptyStringSchema, 'server-id')).toBe('server-id')
    // No providers or sources are registered in this isolated test process.
    for (const serverId of [null, '', 7, 'x'.repeat(1001)]) {
      await expect(invoke(IPC_CHANNELS.plexSelectServer, 'unregistered-source', serverId))
        .rejects.toThrow('[plex:selectServer.serverId] Validation failed')
    }
  })
})
