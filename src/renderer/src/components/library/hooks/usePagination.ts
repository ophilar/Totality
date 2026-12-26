import { useState, useCallback, useRef, useMemo, useEffect } from 'react'
import { useScopedRequests } from './useScopedRequests'

export const LIBRARY_PAGE_SIZE = 10_000

interface UsePaginationOptions<T, C> {
  pageSize: number
  fetchItems: (filters: Record<string, unknown>) => Promise<T[]>
  fetchCount: (filters: Record<string, unknown>) => Promise<C>
  buildFilters: () => Record<string, unknown>
  deps: readonly (string | number | null)[]
}

interface UsePaginationReturn<T, C> {
  items: T[]
  setItems: React.Dispatch<React.SetStateAction<T[]>>
  totalCount: number
  counts: C | null
  loading: boolean
  load: (reset?: boolean, startOffset?: number) => Promise<void>
  loadMore: () => void
  startOffset: number
}

/**
 * Generic server-side pagination hook.
 *
 * Handles loading guard, request staleness detection, offset tracking,
 * and reset/append logic. Callers provide fetch functions and filter builders.
 */
export function usePagination<T, C extends number | { totalCount: number } = number>({
  pageSize,
  fetchItems,
  fetchCount,
  buildFilters,
  deps,
}: UsePaginationOptions<T, C>): UsePaginationReturn<T, C> {
  const [items, setItems] = useState<T[]>([])
  const [counts, setCounts] = useState<C | null>(null)
  const totalCount = typeof counts === 'number' ? counts : counts?.totalCount ?? 0
  const [loading, setLoading] = useState(false)
  const [currentStartOffset, setCurrentStartOffset] = useState(0)
  const loadingRef = useRef(false)
  const scopeKey = JSON.stringify([pageSize, ...deps])
  // New ownership even when filters go A to B to A: a cursor from old A is stale.
  const scope = useMemo(() => ({ key: scopeKey }), [scopeKey])
  const cursorRef = useRef<{ scope: typeof scope; nextOffset: number } | null>(null)
  const beginRequest = useScopedRequests<'page'>(scope)

  useEffect(() => {
    loadingRef.current = false
    setLoading(false)
  }, [scope])

  const load = useCallback(async (reset = true, startOffset?: number) => {
    const cursor = cursorRef.current
    if (!reset && (loadingRef.current || cursor?.scope !== scope)) return
    const isCurrent = beginRequest('page')
    if (!isCurrent()) return
    loadingRef.current = true
    setLoading(true)
    try {
      const offset = reset ? (startOffset ?? 0) : cursor!.nextOffset
      const filters = { ...buildFilters(), limit: pageSize, offset }

      const [fetchedItems, count] = await Promise.all([
        fetchItems(filters),
        fetchCount(filters),
      ])

      // Discard stale response if a newer request was started
      if (!isCurrent()) {
        // Don't reset loadingRef — the newer request owns it
        return
      }

      if (reset) {
        setItems(fetchedItems)
        setCurrentStartOffset(startOffset ?? 0)
      } else {
        setItems(prev => [...prev, ...fetchedItems])
      }
      cursorRef.current = { scope, nextOffset: offset + pageSize }
      setCounts(count)
    } catch (err) {
      console.warn('Failed to load paginated items:', err)
    } finally {
      if (isCurrent()) {
        loadingRef.current = false
        setLoading(false)
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, beginRequest])

  const loadMore = useCallback(() => {
    const cursor = cursorRef.current
    if (cursor?.scope === scope && cursor.nextOffset < totalCount && !loading) {
      load(false)
    }
  }, [scope, totalCount, loading, load])

  return { items, setItems, totalCount, counts, loading, load, loadMore, startOffset: currentStartOffset }
}
