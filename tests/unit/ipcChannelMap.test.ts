import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/ipcChannels'
import { RPC_CHANNEL_MAP, EVENT_CHANNEL_MAP, WEB_DENIED_CHANNELS, WEB_SENSITIVE_SETTINGS, WEB_PROTECTED_SETTINGS } from '../../src/shared/ipcChannelMap'
import { readFileSync, readdirSync } from 'node:fs'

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


describe('main process RPC registration coverage', () => {
  it('registers every mapped invoke channel once in application-scoped handlers', () => {
    const main = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
    const ipcDir = new URL('../../src/main/ipc/', import.meta.url)
    const sources = [
      main,
      ...readdirSync(ipcDir).filter(name => name.endsWith('.ts')).map(name => readFileSync(new URL(name, ipcDir), 'utf8')),
    ]
    const registrations = sources.flatMap(source => [...source.matchAll(/(?:create(?:Validated)?IpcHandler(?:WithEvent)?|createSyncHandler|ipcMain\.handle)\(\s*IPC_CHANNELS\.(\w+)/g)]
      .map(match => IPC_CHANNELS[match[1] as keyof typeof IPC_CHANNELS]))
    const invokeChannels = [...new Set(Object.values(RPC_CHANNEL_MAP))].filter(channel => channel !== IPC_CHANNELS.appReady)
    expect(invokeChannels.filter(channel => registrations.filter(registered => registered === channel).length !== 1)).toEqual([])
    expect(main).toContain('createSyncHandler(IPC_CHANNELS.appGetVersion')
    expect(main).toContain('initWebServerService(getRegisteredIpcHandlers()')
    expect(sources.filter(source => /ipcMain\.handle\s*(?:=|\()/.test(source))).toEqual([])
  })
})

describe('shared media server RPC contracts', () => {
  it('exposes exactly three provider-parameterized operations and no duplicate provider endpoints', () => {
    expect(RPC_CHANNEL_MAP.mediaServerDiscover).toBe(IPC_CHANNELS.mediaServerDiscover)
    expect(RPC_CHANNEL_MAP.mediaServerTestUrl).toBe(IPC_CHANNELS.mediaServerTestUrl)
    expect(RPC_CHANNEL_MAP.mediaServerAuthenticateApiKey).toBe(IPC_CHANNELS.mediaServerAuthenticateApiKey)
    expect(Object.keys(IPC_CHANNELS).filter(key => /^(jellyfin|emby)(DiscoverServers|TestServerUrl|AuthenticateApiKey)$/.test(key))).toEqual([])
  })
})

describe('explicit lifecycle state RPCs', () => {
  it('uses one channel per lifecycle and preserves desktop-only web-server control', () => {
    expect(RPC_CHANNEL_MAP.taskQueueSetPaused).toBe(IPC_CHANNELS.taskQueueSetPaused)
    expect(RPC_CHANNEL_MAP.monitoringSetActive).toBe(IPC_CHANNELS.monitoringSetActive)
    expect(RPC_CHANNEL_MAP.webAccessSetRunning).toBe(IPC_CHANNELS.webAccessSetRunning)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.webAccessSetRunning)).toBe(true)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.taskQueueSetPaused)).toBe(false)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.monitoringSetActive)).toBe(false)
    expect(Object.keys(IPC_CHANNELS).filter(key => /^(taskQueuePause|taskQueueResume|monitoringStart|monitoringStop|webAccessStart|webAccessStop)$/.test(key))).toEqual([])
  })
})

describe('filtered completeness list RPCs', () => {
  it('retains one typed list contract per domain', () => {
    for (const key of ['seriesListCompleteness', 'collectionsListCompleteness', 'musicListAlbumCompleteness'] as const) {
      expect(RPC_CHANNEL_MAP[key]).toBe(IPC_CHANNELS[key])
    }
    expect(Object.keys(IPC_CHANNELS).filter(key => /^(seriesGetAll|seriesGetIncomplete|collectionsGetAll|collectionsGetIncomplete|musicGetAllAlbumCompleteness|musicGetIncompleteAlbums)$/.test(key))).toEqual([])
  })
})

describe('TV count RPC', () => {
  it('exposes one typed count channel instead of two', () => {
    expect(RPC_CHANNEL_MAP.countTV).toBe(IPC_CHANNELS.dbCountTV)
    expect(Object.keys(IPC_CHANNELS).filter(key => /^(dbCountTVShows|dbCountTVEpisodes)$/.test(key))).toEqual([])
  })
})

describe('explicit source scan modes', () => {
  it('keeps library and all-source scan contracts while protecting targeted file scans', () => {
    expect(RPC_CHANNEL_MAP.sourcesScanLibrary).toBe(IPC_CHANNELS.sourcesScanLibrary)
    expect(RPC_CHANNEL_MAP.sourcesScanAll).toBe(IPC_CHANNELS.sourcesScanAll)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.sourcesScanLibrary)).toBe(false)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.sourcesScanAll)).toBe(false)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.sourcesScanItem)).toBe(true)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.localSelectVideoFile)).toBe(true)
    expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.localAddSingleFileSource)).toBe(true)
    expect(RPC_CHANNEL_MAP.localSelectVideoFile).toBe(IPC_CHANNELS.localSelectVideoFile)
    expect(RPC_CHANNEL_MAP.localAddSingleFileSource).toBe(IPC_CHANNELS.localAddSingleFileSource)
    expect(Object.keys(IPC_CHANNELS).filter(key => /^(sourcesScanLibraryIncremental|sourcesScanAllIncremental)$/.test(key))).toEqual([])
  })
})

describe('canonical source library response', () => {
  it('has one registered library list contract', () => {
    expect(RPC_CHANNEL_MAP.sourcesGetLibraries).toBe(IPC_CHANNELS.sourcesGetLibraries)
    expect(Object.keys(IPC_CHANNELS)).not.toContain('sourcesGetLibrariesWithStatus')
  })
})

describe('targeted single-item scan error presentation contract', () => {
  it('routes rejected and unsuccessful targeted scans through the existing renderer toast owner', () => {
    const source = readFileSync(new URL('../../src/renderer/src/components/library/hooks/useMediaActions.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/const \{ addToast \} = useToast\(\)/)
    expect(source).toMatch(/const result = await window\.electronAPI\.sourcesScanItem\(sourceId, libraryId, filePath\)\s*if \(!result\.success\) \{[\s\S]*?failure = result\.errors\.join\('\\n'\)\s*\}[\s\S]*?await loadMedia\(\)/)
    expect(source).toMatch(/catch \(err\) \{[\s\S]*?const message = err instanceof Error \? err\.message : String\(err\)[\s\S]*?failure = failure \? \x60\$\{failure\}\\n\$\{message\}\x60 : message\s*\}\s*if \(failure !== undefined\)\s*addToast\(\{ type: 'error', title: 'Rescan failed', message: failure \}\)/)
    expect(source.match(/addToast\(\{/g)).toHaveLength(1)
  })
})


it('keeps executable runtime configuration desktop-only and rejects generic remote setting exposure',()=>{
  expect(RPC_CHANNEL_MAP.optimStreamRuntimeStatus).toBe(IPC_CHANNELS.optimStreamRuntimeStatus)
  expect(RPC_CHANNEL_MAP.configureOptimStreamRuntime).toBe(IPC_CHANNELS.configureOptimStreamRuntime)
  expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.optimStreamRuntimeStatus)).toBe(true)
  expect(WEB_DENIED_CHANNELS.has(IPC_CHANNELS.configureOptimStreamRuntime)).toBe(true)
  expect(WEB_SENSITIVE_SETTINGS.has('optimstream_runtime_binding')).toBe(true)
  expect(WEB_PROTECTED_SETTINGS.has('optimstream_runtime_binding')).toBe(true)
})
