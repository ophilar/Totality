import { describe, expect, it } from 'vitest'
import { resolveSourceId } from '@main/providers/utils/SourceIdentity'
import type { ProviderType } from '@main/providers/base/MediaProvider'

describe('source identity', () => {
  const types: ProviderType[] = ['plex', 'jellyfin', 'emby', 'kodi', 'kodi-local', 'kodi-mysql', 'local', 'mediamonkey']
  it.each(types)('preserves existing identifiers for %s', type => {
    for (const id of ['custom-id', 'kodi_local_123_abc', 'mediamonkey_123', 'plex_123_abc']) {
      expect(resolveSourceId(type, id)).toBe(id)
    }
  })
  it.each(types)('generates distinct provider-scoped IDs for %s', type => {
    const ids = Array.from({ length: 100 }, () => resolveSourceId(type))
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(new RegExp('^' + type + '_[a-f0-9-]{36}$'))
  })
})
