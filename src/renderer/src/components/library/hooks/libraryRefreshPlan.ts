import type { LibraryUpdateEvent } from '@main/types/ipc'

export interface LibraryRefreshPlan {
  libraries: boolean
  media: boolean
  music: boolean
}

/** Merge only changes relevant to the current source (or the global view). */
export function mergeLibraryRefresh(
  pending: LibraryRefreshPlan | null,
  event: LibraryUpdateEvent,
  activeSourceId: string | null,
): LibraryRefreshPlan | null {
  if (activeSourceId && event.sourceId && event.sourceId !== activeSourceId) return null

  const libraries = event.type === 'libraryToggle'
  const all = libraries || event.type === 'stats-cache-invalidated'
  return {
    libraries: libraries || pending?.libraries === true,
    media: all || event.type === 'media' || pending?.media === true,
    music: all || event.type === 'music' || pending?.music === true,
  }
}
