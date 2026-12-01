import { afterEach, describe, expect, it, vi } from 'vitest'
import { EmbyDiscoveryService } from '@main/services/EmbyDiscoveryService'
import { JellyfinDiscoveryService } from '@main/services/JellyfinDiscoveryService'

describe('shared media server connection probe', () => {
  afterEach(() => vi.unstubAllGlobals())

  const providers = [
    [new EmbyDiscoveryService(), '/emby/System/Info/Public'],
    [new JellyfinDiscoveryService(), '/System/Info/Public'],
  ] as const

  it.each(providers)('retains provider URL, request options and response mapping (%s)', async (service, endpoint) => {
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ServerName: 'Server', Id: 'id-1', Version: '1.2.3' })))
    vi.stubGlobal('fetch', request)
    for (const url of ['http://localhost:8096', 'http://localhost:8096/']) {
      expect(await service.testServerUrl(url)).toEqual({ success: true, serverName: 'Server', serverId: 'id-1', version: '1.2.3' })
    }
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledWith('http://localhost:8096' + endpoint, {
      headers: { Accept: 'application/json' }, signal: expect.any(AbortSignal),
    })
  })

  it.each(providers)('retains HTTP, transport and JSON errors (%s)', async service => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(new Error('Connection refused'))
      .mockResolvedValueOnce(new Response('invalid json'))
    vi.stubGlobal('fetch', request)
    expect(await service.testServerUrl('http://localhost:8096')).toEqual({ success: false, error: 'HTTP 503' })
    expect(await service.testServerUrl('http://localhost:8096')).toEqual({ success: false, error: 'Connection refused' })
    expect(await service.testServerUrl('http://localhost:8096')).toMatchObject({ success: false, error: expect.any(String) })
  })
})
