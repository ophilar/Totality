import { useCallback, useEffect, useRef, useState } from 'react'

type SearchResults = Awaited<ReturnType<typeof window.electronAPI.mediaSearch>>

/** Shared desktop/mobile search lifecycle. Invalidate immediately on input
 * change, not when the debounce fires; old IPC responses cannot overwrite
 * the current query or restore results after clearing/unmount. */
export function useLibrarySearch(delayMs: number, minimumLength: number) {
  const [query, updateQuery] = useState('')
  const [results, setResults] = useState<SearchResults | null>(null)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const invalidate = useCallback(() => {
    generation.current++
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])

  useEffect(() => invalidate, [invalidate])

  const setQuery = useCallback((value: string) => {
    invalidate()
    const current = generation.current
    updateQuery(value)
    setResults(null)
    const text = value.trim()
    if (text.length < minimumLength) {
      setLoading(false)
      return
    }
    setLoading(true)
    timer.current = setTimeout(async () => {
      timer.current = undefined
      try {
        const response = await window.electronAPI.mediaSearch(text)
        if (current === generation.current) setResults(response)
      } catch (error) {
        if (current === generation.current) {
          console.error('Search failed:', error)
          setResults(null)
        }
      } finally {
        if (current === generation.current) setLoading(false)
      }
    }, delayMs)
  }, [delayMs, minimumLength, invalidate])

  return { query, setQuery, results, loading }
}
