import { useState, useCallback, useEffect } from 'react'
import { LIBRARY_PAGE_SIZE, usePagination } from './usePagination'
import { useScopedRequests } from './useScopedRequests'
import type { MediaItem } from '../types'
import { getSortDirection, type MovieSortBy } from '../sortDefinitions'
import type { OptimizationMetricsSummary } from '@main/types/database'

interface UseMoviePaginationOptions {
  activeSourceId: string | null
  activeLibraryId: string | null
  tierFilter: string
  qualityFilter: string
  searchQuery: string
}

interface UseMoviePaginationReturn {
  paginatedMovies: MediaItem[]
  setPaginatedMovies: React.Dispatch<React.SetStateAction<MediaItem[]>>
  totalMovieCount: number
  moviesLoading: boolean
  movieSortBy: MovieSortBy
  setMovieSortBy: (sort: MovieSortBy) => void
  loadPaginatedMovies: (reset?: boolean, startOffset?: number) => Promise<void>
  loadMoreMovies: () => void
  optimizationSummary: OptimizationMetricsSummary | null
  refreshOptimizationSummary: () => Promise<void>
}

/**
 * Hook to manage server-side paginated movie loading with filters.
 */
export function useMoviePagination({
  activeSourceId,
  activeLibraryId,
  tierFilter,
  qualityFilter,
  searchQuery,
}: UseMoviePaginationOptions): UseMoviePaginationReturn {
  const [movieSortBy, setMovieSortBy] = useState<MovieSortBy>('title')
  const [optimizationSummary, setOptimizationSummary] = useState<OptimizationMetricsSummary | null>(null)

  const buildFilters = useCallback(() => {
    const filters: Record<string, unknown> = { type: 'movie' }
    if (activeSourceId) filters.sourceId = activeSourceId
    if (activeLibraryId) filters.libraryId = activeLibraryId
    if (tierFilter !== 'all') filters.qualityTier = tierFilter
    if (qualityFilter !== 'all') filters.tierQuality = qualityFilter.toUpperCase()
    if (searchQuery.trim()) filters.searchQuery = searchQuery.trim()
    return filters
  }, [activeSourceId, activeLibraryId, tierFilter, qualityFilter, searchQuery])

  const beginSummaryRequest = useScopedRequests<'summary'>(buildFilters)
  const refreshOptimizationSummary = useCallback(async () => {
    const isCurrent = beginSummaryRequest('summary')
    if (!isCurrent()) return
    const filters = buildFilters()
    try {
      const summary = await window.electronAPI.getOptimizationMetrics(filters) as OptimizationMetricsSummary
      if (isCurrent()) setOptimizationSummary(summary)
    } catch (error) {
      console.error('Failed to load movie optimization metrics:', error)
    }
  }, [buildFilters, beginSummaryRequest])

  useEffect(() => {
    void refreshOptimizationSummary()
  }, [refreshOptimizationSummary])

  const { items, setItems, totalCount, loading, load, loadMore } = usePagination<MediaItem>({
    pageSize: LIBRARY_PAGE_SIZE,
    fetchItems: (filters) => window.electronAPI.getMediaItemsSlim(filters) as Promise<MediaItem[]>,
    fetchCount: (filters) => window.electronAPI.countMediaItems(filters) as Promise<number>,
    buildFilters: () => ({ ...buildFilters(), sortBy: movieSortBy, sortOrder: getSortDirection(movieSortBy) }),
    deps: [activeSourceId, activeLibraryId, tierFilter, qualityFilter, searchQuery, movieSortBy],
  })

  return {
    paginatedMovies: items,
    setPaginatedMovies: setItems,
    totalMovieCount: totalCount,
    moviesLoading: loading,
    movieSortBy,
    setMovieSortBy,
    loadPaginatedMovies: load,
    loadMoreMovies: loadMore,
    optimizationSummary,
    refreshOptimizationSummary,
  }
}
