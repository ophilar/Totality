import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'

const { handlers, getCapabilities } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  getCapabilities: vi.fn(async (_options?: { refresh?: boolean }) => ({ ffmpeg: true })),
}))

vi.mock('@main/services/TranscodingService', () => ({
  getTranscodingService: () => ({ getCapabilities }),
}))
vi.mock('@main/database/getDatabase', () => ({ getDatabase: vi.fn() }))
vi.mock('@main/services/TaskQueueService', () => ({ getTaskQueueService: vi.fn() }))
vi.mock('@main/services/MediaPathAuthorization', () => ({ MediaPathAuthorization: {} }))
vi.mock('@main/services/LoggingService', () => ({ getLoggingService: vi.fn() }))
vi.mock('../../src/main/ipc/utils', () => ({ getErrorMessage: String }))
vi.mock('@main/ipc/utils/createHandler', () => ({
  createIpcHandler: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
  createValidatedIpcHandler: (channel: string, schema: { parse: (value: unknown) => unknown }, handler: (...args: unknown[]) => Promise<unknown>) =>
    handlers.set(channel, async (...args: unknown[]) => handler(schema.parse(args[0]))),
  createValidatedIpcHandlerWithEvent: vi.fn(),
}))

import { registerTranscodingHandlers } from '../../src/main/ipc/transcoding'

describe('transcoding capability request contract', () => {
  beforeEach(() => {
    handlers.clear()
    getCapabilities.mockClear()
    registerTranscodingHandlers()
  })

  it('honors the optional refresh flag and retains the dedicated refresh route', async () => {
    const get = handlers.get(IPC_CHANNELS.transcodingGetCapabilities)!
    await get()
    expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: undefined })
    await get(false)
    expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: false })
    await get(true)
    expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: true })
    await handlers.get(IPC_CHANNELS.transcodingRefreshCapabilities)!()
    expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: true })
    await expect(get('true')).rejects.toThrow()
    expect(getCapabilities).toHaveBeenCalledTimes(4)
  })
})
