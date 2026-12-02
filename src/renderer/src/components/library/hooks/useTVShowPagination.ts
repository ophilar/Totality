import { useState, useCallback, useRef, useMemo, useEffect } from 'react'
import { useScopedRequests } from './useScopedRequests'
import { LIBRARY_PAGE_SIZE, usePagination } from './usePagination'
import type { MediaItem, TVShowSummary } from '../types'
import { getTVShowIdentity } from '../tv/showIdentity'
import { getSortDirection, type TVShowSortBy } from '../sortDefinitions'

interface UseTVShowPaginationOptions {
  activeSourceId: string | null
  activeLibraryId: string | null
  searchQuery: string
}

interface UseTVShowPaginationReturn {
  paginatedShows: TVShowSummary[]
  setPaginatedShows: React.Dispatch<React.SetStateAction<TVShowSummary[]>>
  totalShowCount: number
  totalEpisodeCount: number
  showsLoading: boolean
  tvSortBy: TVShowSortBy
  setTvSortBy: (sort: TVShowSortBy) => void
  selectedShowEpisodes: MediaItem[]
  setSelectedShowEpisodes: React.Dispatch<React.SetStateAction<MediaItem[]>>
  selectedShowEpisodesLoading: boolean
  loadPaginatedShows: (reset?: boolean, startOffset?: number) => Promise<void>
  loadMoreShows: () => void
  loadSelectedShowEpisodes: (showTitleOrSummary: string | TVShowSummary) => Promise<void>
}

/**
 * Hook to manage server-side paginated TV show loading with on-demand episode loading.
 */
export function useTVShowPagination({
  activeSourceId,
  activeLibraryId,
  searchQuery,
}: UseTVShowPaginationOptions): UseTVShowPaginationReturn {
  const [tvSortBy, setTvSortByState] = useState<TVShowSortBy>('title')
  const tvSortByRef = useRef<TVShowSortBy>('title')
  const setTvSortBy = useCallback((sort: TVShowSortBy) => {
    tvSortByRef.current = sort
    setTvSortByState(sort)
  }, [])
  const [selectedShowEpisodes, setSelectedShowEpisodes] = useState<MediaItem[]>([])
  const [selectedShowEpisodesLoading, setSelectedShowEpisodesLoading] = useState(false)
  const episodeScope = useMemo(() => ({ activeSourceId, activeLibraryId }), [activeSourceId, activeLibraryId])
  const beginEpisodeRequest = useScopedRequests<'episodes'>(episodeScope)
  useEffect(() => {
    setSelectedShowEpisodesLoading(false)
  }, [episodeScope])

  const { items, setItems, totalCount, counts, loading, load, loadMore } = usePagination<TVShowSummary, { totalCount: number; episodeCount: number }>({
    pageSize: LIBRARY_PAGE_SIZE,
    fetchItems: (filters) => window.electronAPI.getTVShows(filters) as Promise<TVShowSummary[]>,
    fetchCount: async (filters) => {
      const [showCount, episodeCount] = await Promise.all([
        window.electronAPI.countTV('shows', filters),
        window.electronAPI.countTV('episodes', filters),
      ])
      return { totalCount: showCount as number, episodeCount: episodeCount as number }
    },
    buildFilters: () => {
      const sortBy = tvSortByRef.current
      const sortOrder = getSortDirection(sortBy)
      const filters: Record<string, unknown> = { sortBy, sortOrder }
      if (activeSourceId) filters.sourceId = activeSourceId
      if (activeLibraryId) filters.libraryId = activeLibraryId
      if (searchQuery.trim()) filters.searchQuery = searchQuery.trim()
      return filters
    },
    deps: [activeSourceId, activeLibraryId, searchQuery],
  })

  const loadSelectedShowEpisodes = useCallback(async (showTitleOrSummary: string | TVShowSummary) => {
    const isCurrent = beginEpisodeRequest('episodes')
    if (!isCurrent()) return
    setSelectedShowEpisodesLoading(true)
    try {
      let summary: TVShowSummary | undefined
      if (typeof showTitleOrSummary === 'object' && showTitleOrSummary !== null) {
        summary = showTitleOrSummary
      } else {
        summary = items.find((s: TVShowSummary) => s.series_identity_key === showTitleOrSummary || s.series_title === showTitleOrSummary)
      }

      let episodes: unknown[]
      if (summary?.series_identity_key) {
        const { seriesIdentityKey, sourceId, libraryId } = getTVShowIdentity(summary)
        episodes = await window.electronAPI.seriesGetEpisodesByIdentity(
          summary.series_title,
          sourceId,
          seriesIdentityKey,
          libraryId
        )
      } else if (
        typeof showTitleOrSummary === 'string' &&
        (showTitleOrSummary.startsWith('tmdb:') || showTitleOrSummary.startsWith('tvdb:') || showTitleOrSummary.startsWith('unresolved:'))
      ) {
        episodes = await window.electronAPI.seriesGetEpisodesByIdentity(
          '',
          activeSourceId || '',
          showTitleOrSummary,
          activeLibraryId || ''
        )
      } else {
        throw new Error(
          `Cannot load episodes without a canonical series identity key (received: "${typeof showTitleOrSummary === 'object' ? showTitleOrSummary?.series_title : showTitleOrSummary}"). Title-based lookups are not permitted.`
        )
      }
      if (isCurrent()) setSelectedShowEpisodes(episodes as MediaItem[])
    } catch (err) {
      console.error('Error loading episodes for show:', err)
      if (isCurrent()) setSelectedShowEpisodes([])
    } finally {
      if (isCurrent()) setSelectedShowEpisodesLoading(false)
    }
  }, [activeSourceId, activeLibraryId, items, beginEpisodeRequest])

  return {
    paginatedShows: items,
    setPaginatedShows: setItems,
    totalShowCount: totalCount,
    totalEpisodeCount: counts?.episodeCount ?? 0,
    showsLoading: loading,
    tvSortBy, setTvSortBy,
    selectedShowEpisodes, setSelectedShowEpisodes, selectedShowEpisodesLoading,
    loadPaginatedShows: load,
    loadMoreShows: loadMore,
    loadSelectedShowEpisodes,
  }
}
