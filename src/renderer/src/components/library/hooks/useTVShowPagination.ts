import { useState, useCallback, useMemo, useEffect } from 'react'
import { useScopedRequests } from './useScopedRequests'
import { LIBRARY_PAGE_SIZE, usePagination } from './usePagination'
import type { MediaItem, TVShowSummary } from '../types'
import { resolveTVShowSelection } from '../tv/showIdentity'
import { getSortDirection, type TVShowSortBy } from '../sortDefinitions'

interface UseTVShowPaginationOptions {
  activeSourceId: string | null
  activeLibraryId: string | null
  searchQuery: string
  selectedShow: string | null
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
  loadSelectedShowEpisodes: () => Promise<void>
}

/**
 * Hook to manage server-side paginated TV show loading with on-demand episode loading.
 */
export function useTVShowPagination({
  activeSourceId,
  activeLibraryId,
  searchQuery,
  selectedShow,
}: UseTVShowPaginationOptions): UseTVShowPaginationReturn {
  const [tvSortBy, setTvSortBy] = useState<TVShowSortBy>('title')
  const [selectedShowEpisodes, setSelectedShowEpisodes] = useState<MediaItem[]>([])
  const [selectedShowEpisodesLoading, setSelectedShowEpisodesLoading] = useState(false)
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
      const sortBy = tvSortBy
      const sortOrder = getSortDirection(sortBy)
      const filters: Record<string, unknown> = { sortBy, sortOrder }
      if (activeSourceId) filters.sourceId = activeSourceId
      if (activeLibraryId) filters.libraryId = activeLibraryId
      if (searchQuery.trim()) filters.searchQuery = searchQuery.trim()
      return filters
    },
    deps: [activeSourceId, activeLibraryId, searchQuery, tvSortBy],
  })

  const identity = resolveTVShowSelection(items, selectedShow, activeSourceId, activeLibraryId)
  const seriesIdentityKey = identity?.seriesIdentityKey
  const sourceId = identity?.sourceId
  const libraryId = identity?.libraryId
  const episodeScope = useMemo(() => ({ activeSourceId, activeLibraryId, selectedShow, seriesIdentityKey, sourceId, libraryId }), [activeSourceId, activeLibraryId, selectedShow, seriesIdentityKey, sourceId, libraryId])
  const beginEpisodeRequest = useScopedRequests<'episodes'>(episodeScope)

  const loadSelectedShowEpisodes = useCallback(async () => {
    if (!seriesIdentityKey) return
    const isCurrent = beginEpisodeRequest('episodes')
    if (!isCurrent()) return
    setSelectedShowEpisodesLoading(true)
    try {
      const episodes = await window.electronAPI.seriesGetEpisodes(seriesIdentityKey, sourceId || undefined, libraryId || undefined)
      if (isCurrent()) setSelectedShowEpisodes(episodes as MediaItem[])
    } catch (err) {
      console.error('Error loading episodes for show:', err)
      if (isCurrent()) setSelectedShowEpisodes([])
    } finally {
      if (isCurrent()) setSelectedShowEpisodesLoading(false)
    }
  }, [seriesIdentityKey, sourceId, libraryId, beginEpisodeRequest])

  useEffect(() => {
    setSelectedShowEpisodes([])
    setSelectedShowEpisodesLoading(false)
    void loadSelectedShowEpisodes()
  }, [loadSelectedShowEpisodes])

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
