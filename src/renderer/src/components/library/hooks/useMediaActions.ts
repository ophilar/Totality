import { useState, useCallback } from 'react'
import { useToast } from '@/contexts/ToastContext'

interface MatchFixModalState {
  isOpen: boolean
  type: 'series' | 'movie' | 'artist' | 'album'
  title: string
  year?: number
  filePath?: string
  artistName?: string
  sourceId?: string
  libraryId?: string
  seriesIdentityKey?: string
  mediaItemId?: number
  artistId?: number
  albumId?: number
}

interface MissingItemPopupState {
  type: 'episode' | 'season' | 'movie'
  title: string
  year?: number
  airDate?: string
  seasonNumber?: number
  episodeNumber?: number
  posterUrl?: string
  tmdbId?: string
  imdbId?: string
  seriesTitle?: string
}

interface UseMediaActionsOptions {
  selectedMediaId: number | null
  loadMedia: () => Promise<void>
  setDetailRefreshKey: (fn: (prev: number) => number) => void
}

interface UseMediaActionsReturn {
  // Match fix modal
  matchFixModal: MatchFixModalState | null
  setMatchFixModal: (modal: MatchFixModalState | null) => void
  // Missing item popup
  selectedMissingItem: MissingItemPopupState | null
  setSelectedMissingItem: (item: MissingItemPopupState | null) => void
  // Rescan action
  handleRescanItem: (
    mediaItemId: number,
    sourceId: string,
    libraryId: string | null,
    filePath: string
  ) => Promise<void>
}

/**
 * Hook to manage media item actions
 *
 * Handles rescanning items, match fix modal state, and missing item popup state.
 *
 * @param options Media action configuration
 * @returns Action handlers and modal states
 */
export function useMediaActions({
  selectedMediaId,
  loadMedia,
  setDetailRefreshKey,
}: UseMediaActionsOptions): UseMediaActionsReturn {
  const { addToast } = useToast()
  // Match fix modal state
  const [matchFixModal, setMatchFixModal] = useState<MatchFixModalState | null>(null)

  // Missing item popup state
  const [selectedMissingItem, setSelectedMissingItem] = useState<MissingItemPopupState | null>(null)

  // Rescan a single media item
  const handleRescanItem = useCallback(
    async (
      mediaItemId: number,
      sourceId: string,
      libraryId: string | null,
      filePath: string
    ) => {
      let failure: string | undefined
      try {
        console.log(`[useMediaActions] Rescanning item: ${filePath}`)
        const result = await window.electronAPI.sourcesScanItem(sourceId, libraryId, filePath)
        if (!result.success) {
          console.error('Rescan failed:', result.errors)
          failure = result.errors.join('\n')
        }
        // Reload media items to show updated data
        await loadMedia()
        // If the detail view is open for this item, force it to refresh
        if (selectedMediaId === mediaItemId) {
          setDetailRefreshKey((prev) => prev + 1)
        }
      } catch (err) {
        console.error('Rescan failed:', err)
        const message = err instanceof Error ? err.message : String(err)
        failure = failure ? `${failure}\n${message}` : message
      }
      if (failure !== undefined)
        addToast({ type: 'error', title: 'Rescan failed', message: failure })
    },
    [selectedMediaId, loadMedia, setDetailRefreshKey, addToast]
  )

  return {
    matchFixModal,
    setMatchFixModal,
    selectedMissingItem,
    setSelectedMissingItem,
    handleRescanItem,
  }
}
