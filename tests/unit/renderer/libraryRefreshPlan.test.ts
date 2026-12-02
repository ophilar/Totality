import { describe, expect, it } from 'vitest'
import { mergeLibraryRefresh } from '../../../src/renderer/src/components/library/hooks/libraryRefreshPlan'

describe('library refresh batching', () => {
  it('retains media and music changes in either order', () => {
    const media = mergeLibraryRefresh(null, { type: 'media' }, null)
    const music = mergeLibraryRefresh(null, { type: 'music' }, null)
    const both = { libraries: false, media: true, music: true }
    expect(mergeLibraryRefresh(media, { type: 'music' }, null)).toEqual(both)
    expect(mergeLibraryRefresh(music, { type: 'media' }, null)).toEqual(both)
  })

  it('ignores unrelated sources without replacing pending work', () => {
    const pending = mergeLibraryRefresh(null, { type: 'media', sourceId: 'a' }, 'a')
    expect(mergeLibraryRefresh(pending, { type: 'music', sourceId: 'b' }, 'a')).toBeNull()
    expect(pending).toEqual({ libraries: false, media: true, music: false })
  })

  it('refreshes the global view for a source-specific update', () => {
    expect(mergeLibraryRefresh(null, { type: 'music', sourceId: 'b' }, null))
      .toEqual({ libraries: false, media: false, music: true })
  })

  it('preserves library reloads and refreshes both media types for toggles', () => {
    const pending = mergeLibraryRefresh(null, { type: 'libraryToggle', sourceId: 'a' }, 'a')
    expect(mergeLibraryRefresh(pending, { type: 'media' }, 'a'))
      .toEqual({ libraries: true, media: true, music: true })
  })

  it('refreshes both media types after statistics invalidation', () => {
    expect(mergeLibraryRefresh(null, { type: 'stats-cache-invalidated' }, null))
      .toEqual({ libraries: false, media: true, music: true })
  })
})
