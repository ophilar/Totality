import { describe, expect, it } from 'vitest'
import { EmbyProvider } from '@main/providers/jellyfin-emby/EmbyProvider'
import { JellyfinProvider } from '@main/providers/jellyfin-emby/JellyfinProvider'

describe('Jellyfin/Emby source identity initialization', () => {
  it.each([
    { type: 'jellyfin', Provider: JellyfinProvider },
    { type: 'emby', Provider: EmbyProvider },
  ] as const)('initializes $type identity before generating a new source ID', ({ type, Provider }) => {
    const config = { sourceType: type, displayName: 'Server', connectionConfig: {} }
    const first = new Provider(config)
    const second = new Provider(config)
    expect(first.providerType).toBe(type)
    expect(first.sourceId).toMatch(new RegExp('^' + type + '_[a-f0-9-]{36}$'))
    expect(second.sourceId).not.toBe(first.sourceId)
    expect(new Provider({ ...config, sourceId: 'opaque-existing-id' }).sourceId).toBe('opaque-existing-id')
  })
})
