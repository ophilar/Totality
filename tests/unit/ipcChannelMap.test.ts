import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'
import { RPC_CHANNEL_MAP, EVENT_CHANNEL_MAP } from '../../src/shared/ipcChannelMap'
import { readFileSync } from 'node:fs'

describe('timeline web RPC channels', () => {
  it('exposes every timeline API through the web transport', () => {
    expect({
      timelinesGetPlexPlaylists: RPC_CHANNEL_MAP.timelinesGetPlexPlaylists,
      timelinesGetRecipe: RPC_CHANNEL_MAP.timelinesGetRecipe,
      timelinesListParserPlugins: RPC_CHANNEL_MAP.timelinesListParserPlugins,
      timelinesListRecipes: RPC_CHANNEL_MAP.timelinesListRecipes,
      timelinesRemoveParserPlugin: RPC_CHANNEL_MAP.timelinesRemoveParserPlugin,
      timelinesResolveTimeline: RPC_CHANNEL_MAP.timelinesResolveTimeline,
      timelinesSaveParserPlugin: RPC_CHANNEL_MAP.timelinesSaveParserPlugin,
      timelinesSyncPlexPlaylist: RPC_CHANNEL_MAP.timelinesSyncPlexPlaylist,
    }).toEqual({
      timelinesGetPlexPlaylists: IPC_CHANNELS.timelinesGetPlexPlaylists,
      timelinesGetRecipe: IPC_CHANNELS.timelinesGetRecipe,
      timelinesListParserPlugins: IPC_CHANNELS.timelinesListParserPlugins,
      timelinesListRecipes: IPC_CHANNELS.timelinesListRecipes,
      timelinesRemoveParserPlugin: IPC_CHANNELS.timelinesRemoveParserPlugin,
      timelinesResolveTimeline: IPC_CHANNELS.timelinesResolveTimeline,
      timelinesSaveParserPlugin: IPC_CHANNELS.timelinesSaveParserPlugin,
      timelinesSyncPlexPlaylist: IPC_CHANNELS.timelinesSyncPlexPlaylist,
    })
  })
})


describe('desktop and web contract parity', () => {
  it('maps all renderer invoke and event methods to their exact desktop channel', () => {
    const preload = readFileSync(new URL('../../src/preload/index.ts', import.meta.url), 'utf8')
      .split('const electronAPI = {')[1].split('contextBridge.exposeInMainWorld')[0]
    const methods = [...preload.matchAll(/^  (\w+):\s*(?:async\s*)?\(/gm)]
    const rpc: Record<string, string> = {}
    const events: Record<string, string> = {}
    for (const [index, method] of methods.entries()) {
      const body = preload.slice(method.index, methods[index + 1]?.index ?? preload.length)
      const invoke = body.match(/ipcRenderer\.(?:invoke|send)\(IPC_CHANNELS\.(\w+)/)
      const event = body.match(/ipcRenderer\.on\(IPC_CHANNELS\.(\w+)/)
      if (invoke) rpc[method[1]] = IPC_CHANNELS[invoke[1] as keyof typeof IPC_CHANNELS]
      if (event) events[method[1]] = IPC_CHANNELS[event[1] as keyof typeof IPC_CHANNELS]
    }
    expect(RPC_CHANNEL_MAP).toEqual(rpc)
    expect(EVENT_CHANNEL_MAP).toEqual(events)
  })
})
