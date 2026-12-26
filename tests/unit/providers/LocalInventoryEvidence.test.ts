import { describe, expect, it, vi } from 'vitest'
import { isUnchangedVideoFile, reconcileLocalInventory } from '@main/providers/local/reconcileLocalInventory'
import type { DatabaseServiceInterface } from '@main/database/DatabaseInterface'
import type { MediaItem, MediaItemVersion } from '@main/types/database'

describe('local inventory evidence', () => {
  it('requires matching edition statistics and usable codec evidence when probing is enabled', () => {
    const file = { file_mtime: 10, file_size_bytes: 100, video_codec: 'hevc' }
    expect(isUnchangedVideoFile(file, 10, 100, true)).toBe(true)
    expect(isUnchangedVideoFile(file, 11, 100, true)).toBe(false)
    expect(isUnchangedVideoFile(file, 10, 101, true)).toBe(false)
    expect(isUnchangedVideoFile(undefined, 10, 100, true)).toBe(false)
    expect(isUnchangedVideoFile({ ...file, video_codec: '' }, 10, 100, true)).toBe(false)
    expect(isUnchangedVideoFile({ ...file, video_codec: '' }, 10, 100, false)).toBe(true)
  })

  it('uses one bulk inventory read and retains observed sibling editions', async () => {
    const parent = { id: 1, file_path: '/a' } as MediaItem
    const other = { id: 2, file_path: '/c' } as MediaItem
    const a = { media_item_id: 1, file_path: '/a' } as MediaItemVersion
    const b = { media_item_id: 1, file_path: '/b' } as MediaItemVersion
    const updated = { ...parent, file_path: '/b' }
    const db = {
      getItemVersionsForMediaIds: vi.fn(() => new Map([[1, [a, b]]])),
      syncMediaItemVersions: vi.fn(), getMediaItem: vi.fn(() => updated), deleteMediaItem: vi.fn(),
      updateBestVersion: vi.fn(),
    }
    expect(await reconcileLocalInventory(db as unknown as DatabaseServiceInterface, [parent, other], new Set(['/b']))).toEqual({ removed: 1, updated: [updated] })
    expect(db.getItemVersionsForMediaIds).toHaveBeenCalledExactlyOnceWith([1, 2])
    expect(db.syncMediaItemVersions).toHaveBeenCalledExactlyOnceWith(1, [b])
    expect(db.deleteMediaItem).toHaveBeenCalledExactlyOnceWith(2)
  })
})
