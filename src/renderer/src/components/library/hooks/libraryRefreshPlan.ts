import type { LibraryUpdateEvent } from '@main/types/ipc'

export interface LibraryRefreshPlan {
  libraries: boolean
  media: boolean
  music: boolean
  mediaCompleteness?: true
  musicCompleteness?: true
  musicSettings?: true
}

type RefreshSignal = LibraryUpdateEvent | { type: 'scan' | 'mediaSettings' | 'musicSettings'; sourceId?: string }

/** Merge only changes relevant to the current source (or the global view). */
export function mergeLibraryRefresh(
  pending: LibraryRefreshPlan | null,
  event: RefreshSignal,
  activeSourceId: string | null,
): LibraryRefreshPlan | null {
  if (activeSourceId && event.sourceId && event.sourceId !== activeSourceId) return null

  const libraries = event.type === 'libraryToggle'
  const all = libraries || event.type === 'stats-cache-invalidated' || event.type === 'scan' || event.type === 'exclusions'
  return {
    libraries: libraries || pending?.libraries === true,
    media: all || event.type === 'media' || pending?.media === true,
    music: all || event.type === 'music' || event.type === 'musicSettings' || pending?.music === true,
    ...(event.type === 'exclusions' || event.type === 'mediaSettings' || pending?.mediaCompleteness ? { mediaCompleteness: true } : {}),
    ...(event.type === 'exclusions' || pending?.musicCompleteness ? { musicCompleteness: true } : {}),
    ...(event.type === 'musicSettings' || pending?.musicSettings ? { musicSettings: true } : {}),
  }
}
