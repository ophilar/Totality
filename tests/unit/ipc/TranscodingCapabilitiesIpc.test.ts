import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS } from '../../../src/shared/ipcChannels'
import { createAuthenticatedWebRpcEvent } from '../../../src/main/ipc/utils/createHandler'
import { registerTranscodingHandlers } from '../../../src/main/ipc/transcoding'

const { getCapabilities } = vi.hoisted(() => ({
  getCapabilities: vi.fn(async (_options?: { refresh?: boolean }) => ({ ffmpeg: true })),
}))

vi.mock('@main/services/TranscodingService', () => ({
  getTranscodingService: () => ({ getCapabilities }),
}))
vi.mock('@main/database/getDatabase', () => ({ getDatabase: vi.fn() }))
vi.mock('@main/services/TaskQueueService', () => ({ getTaskQueueService: vi.fn() }))
vi.mock('@main/services/MediaPathAuthorization', () => ({ MediaPathAuthorization: {} }))
vi.mock('@main/services/LoggingService', () => ({
  getLoggingService: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

describe('transcoding capability request contract', () => {
  const local = { senderFrame: { url: 'file:///test' } } as IpcMainInvokeEvent
  const web = createAuthenticatedWebRpcEvent({
    id: 1, once: vi.fn(), removeListener: vi.fn(), send: vi.fn(), isDestroyed: () => false,
  }) as unknown as IpcMainInvokeEvent
  const handler = (channel: string) => vi.mocked(ipcMain.handle).mock.calls.find(([registered]) => registered === channel)![1]

  beforeEach(() => {
    vi.mocked(ipcMain.handle).mockClear()
    getCapabilities.mockClear()
    registerTranscodingHandlers()
  })

  it.each([{ name: 'desktop', event: local }, { name: 'authenticated web', event: web }])(
    'honors optional refresh and rejects invalid inputs on $name',
    async ({ event }) => {
      const get = handler(IPC_CHANNELS.transcodingGetCapabilities)
      await get(event)
      expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: undefined })
      await get(event, false)
      expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: false })
      await get(event, true)
      expect(getCapabilities).toHaveBeenLastCalledWith({ refresh: true })
      await expect(get(event, 'true')).rejects.toThrow('Validation failed')
      expect(getCapabilities).toHaveBeenCalledTimes(3)
    },
  )

  it('rejects unauthorized frames before reaching the service', async () => {
    await expect(handler(IPC_CHANNELS.transcodingGetCapabilities)({
      senderFrame: { url: 'https://untrusted.example/' },
    } as IpcMainInvokeEvent, true)).rejects.toThrow('Unauthorized IPC')
    expect(getCapabilities).not.toHaveBeenCalled()
  })
})


describe('OptimStream runtime configuration authority',()=>{
  it('rejects authenticated web and renderer-supplied executable arguments before any dialog opens',async()=>{
    vi.mocked(ipcMain.handle).mockClear()
    registerTranscodingHandlers()
    const get=vi.mocked(ipcMain.handle).mock.calls.find(([channel])=>channel===IPC_CHANNELS.optimStreamRuntimeStatus)![1]
    const configure=vi.mocked(ipcMain.handle).mock.calls.find(([channel])=>channel===IPC_CHANNELS.configureOptimStreamRuntime)![1]
    const local={senderFrame:{url:'file:///test'}} as IpcMainInvokeEvent
    const web=createAuthenticatedWebRpcEvent({id:1,once:vi.fn(),removeListener:vi.fn(),send:vi.fn(),isDestroyed:()=>false}) as unknown as IpcMainInvokeEvent
    await expect(get(local)).resolves.toMatchObject({mode:'unconfigured'})
    await expect(get(web)).rejects.toThrow('Desktop-only')
    await expect(configure(web)).rejects.toThrow('Desktop-only')
    await expect(configure(local,{entry:'/arbitrary/executable'})).rejects.toThrow('Desktop-only')
  })
})
