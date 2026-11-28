import type { MediaProvider, ScanResult } from '../base/MediaProvider'
import type { PlexProvider } from '../plex/PlexProvider'
import type { JellyfinEmbyBase } from '../jellyfin-emby/JellyfinEmbyBase'
import type { KodiProvider } from '../kodi/KodiProvider'
import type { KodiLocalProvider } from '../kodi/KodiLocalProvider'
import type { KodiMySQLProvider } from '../kodi/KodiMySQLProvider'

type MusicProgress = (progress: { current: number; total: number; phase: string; currentItem?: string; percentage?: number }) => void

/** Single dispatch authority for direct, queued and monitored music scans. */
export async function scanProviderMusic(provider: MediaProvider, libraryId: string, onProgress?: MusicProgress): Promise<ScanResult> {
  switch (provider.providerType) {
    case 'plex': {
      const plex = provider as PlexProvider
      if (!plex.hasSelectedServer()) throw new Error('Plex provider has no selected server. Please reconnect to your Plex server.')
      return plex.scanMusicLibrary(libraryId, onProgress)
    }
    case 'jellyfin':
    case 'emby':
      return (provider as JellyfinEmbyBase).scanMusicLibrary(libraryId, onProgress)
    case 'kodi':
      return (provider as KodiProvider).scanMusicLibrary(onProgress)
    case 'kodi-local':
      return (provider as KodiLocalProvider).scanMusicLibrary(onProgress)
    case 'kodi-mysql':
      return (provider as KodiMySQLProvider).scanMusicLibrary(onProgress)
    case 'mediamonkey':
    case 'local':
      return provider.scanLibrary(libraryId, { onProgress })
  }
}
