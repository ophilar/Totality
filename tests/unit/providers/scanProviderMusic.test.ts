import { describe, expect, it, vi } from 'vitest'
import { scanProviderMusic } from '@main/providers/utils/scanProviderMusic'
import type { MediaProvider, ProviderType } from '@main/providers/base/MediaProvider'

describe('shared music scan dispatch', () => {
  const result = { success: true, itemsScanned: 0, itemsAdded: 0, itemsUpdated: 0, itemsRemoved: 0, errors: [], durationMs: 0 }
  it.each(['kodi', 'kodi-local', 'kodi-mysql'] as const)('dispatches %s to its existing music scanner', async providerType => {
    const scanMusicLibrary = vi.fn().mockResolvedValue(result)
    const provider = { providerType, scanMusicLibrary } as unknown as MediaProvider
    const progress = vi.fn()
    expect(await scanProviderMusic(provider, 'music', progress)).toBe(result)
    expect(scanMusicLibrary).toHaveBeenCalledExactlyOnceWith(progress)
  })
  it.each(['plex', 'jellyfin', 'emby'] as const)('preserves server library identity for %s', async providerType => {
    const scanMusicLibrary = vi.fn().mockResolvedValue(result)
    const provider = { providerType, scanMusicLibrary, hasSelectedServer: () => true } as unknown as MediaProvider
    const progress = vi.fn()
    expect(await scanProviderMusic(provider, '42', progress)).toBe(result)
    expect(scanMusicLibrary).toHaveBeenCalledExactlyOnceWith('42', progress)
  })
  it.each(['local', 'mediamonkey'] as ProviderType[])('routes %s through scanLibrary', async providerType => {
    const scanLibrary = vi.fn().mockResolvedValue(result)
    const provider = { providerType, scanLibrary } as unknown as MediaProvider
    const progress = vi.fn()
    expect(await scanProviderMusic(provider, 'music', progress)).toBe(result)
    expect(scanLibrary).toHaveBeenCalledExactlyOnceWith('music', { onProgress: progress })
  })
})
