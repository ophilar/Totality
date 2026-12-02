import { useEffect, useEffectEvent } from 'react'
import { SETTING_KEYS } from '../../../../../shared/settingKeys'
import type { AnalysisProgress } from '../types'
import type { LibraryUpdateEvent } from '@main/types/ipc'
import { mergeLibraryRefresh, type LibraryRefreshPlan } from './libraryRefreshPlan'
import { formatOptimizationBytes } from '../transcoding/optimizationResults'

interface UseLibraryEventListenersOptions {
  activeSourceId: string | null
  loadMedia: () => Promise<void>
  loadStats: (sourceId?: string) => Promise<void>
  loadCompletenessData: () => Promise<void>
  loadMusicData: () => Promise<void>
  loadMusicCompletenessData: (overrideEps?: boolean, overrideSingles?: boolean) => Promise<void>
  loadActiveSourceLibraries: () => Promise<void>
  loadEpSingleSettings: () => Promise<void>
  setIsAnalyzing: (analyzing: boolean) => void
  setAnalysisType: (type: 'series' | 'collections' | 'music' | null) => void
  setAnalysisProgress: (progress: AnalysisProgress | null) => void
  setTmdbApiKeySet: (set: boolean) => void
  setIsAutoRefreshing: (refreshing: boolean) => void
  setActiveSource: (sourceId: string) => void
  markLibraryAsNew: (key: string, count: number) => void
  addToast: (toast: {
    type: 'success' | 'error' | 'info'
    title: string
    message: string
    action?: { label: string; onClick: () => void }
  }) => void
}

/**
 * Hook to manage library IPC event listeners
 *
 * Sets up all the event listeners for library updates, analysis progress,
 * auto-refresh, task queue updates, and scan completion notifications.
 *
 * @param options Event listener callbacks
 */
export function useLibraryEventListeners({
  activeSourceId,
  loadMedia,
  loadStats,
  loadCompletenessData,
  loadMusicData,
  loadMusicCompletenessData,
  loadActiveSourceLibraries,
  loadEpSingleSettings,
  setIsAnalyzing,
  setAnalysisType,
  setAnalysisProgress,
  setTmdbApiKeySet,
  setIsAutoRefreshing,
  setActiveSource,
  markLibraryAsNew,
  addToast,
}: UseLibraryEventListenersOptions): void {
  const flushLibraryRefresh = useEffectEvent(async (refresh: LibraryRefreshPlan) => {
    if (refresh.libraries) await loadActiveSourceLibraries()
    const updates: Promise<void>[] = []
    if (refresh.media) updates.push(loadStats(activeSourceId || undefined), loadMedia(), loadCompletenessData())
    if (refresh.music) updates.push(loadMusicData(), loadMusicCompletenessData())
    await Promise.all(updates)
  })

  // Keep pending updates across ordinary renders. Only a source change or
  // unmount invalidates this subscription's scope.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending: LibraryRefreshPlan | null = null

    const cleanup = window.electronAPI.onLibraryUpdated((data: LibraryUpdateEvent) => {
      const plan = mergeLibraryRefresh(pending, data, activeSourceId)
      if (!plan) return
      pending = plan
      clearTimeout(timer)
      timer = setTimeout(() => {
        const refresh = pending
        pending = null
        timer = undefined
        if (refresh) {
          void flushLibraryRefresh(refresh).catch(error => {
            console.error('Failed to refresh library after update:', error)
          })
        }
      }, 500)
    })

    return () => {
      clearTimeout(timer)
      cleanup()
    }
  }, [activeSourceId])

  useEffect(() => {
    // Shape guard for IPC event payloads
    const isProgressLike = (v: unknown): v is AnalysisProgress =>
      v != null && typeof v === 'object' && 'current' in v && 'total' in v

    // Listen for completeness analysis progress
    const cleanupSeriesProgress = window.electronAPI.onSeriesProgress((prog: unknown) => {
      if (isProgressLike(prog)) setAnalysisProgress(prog)
    })
    const cleanupCollectionsProgress = window.electronAPI.onCollectionsProgress(
      (prog: unknown) => {
        if (isProgressLike(prog)) setAnalysisProgress(prog)
      }
    )
    const cleanupMusicAnalysisProgress = window.electronAPI.onMusicAnalysisProgress(
      (prog: unknown) => {
        if (isProgressLike(prog)) setAnalysisProgress(prog)
      }
    )

    // Listen for auto-refresh events (incremental scan on app start)
    const cleanupAutoRefreshStarted = window.electronAPI.onAutoRefreshStarted(() => {
      setIsAutoRefreshing(true)
    })
    const cleanupAutoRefreshComplete = window.electronAPI.onAutoRefreshComplete(() => {
      setIsAutoRefreshing(false)
    })

    // Listen for task queue task completion
    const cleanupTaskComplete = window.electronAPI.onTaskQueueTaskComplete?.((task: unknown) => {
      if (task == null || typeof task !== 'object') return
      const t = task as { type?: string; status?: string }
      // Refresh completeness data after completeness tasks (not scans — scans don't auto-reload)
      if (t.status === 'completed') {
        if (t.type === 'series-completeness' || t.type === 'collection-completeness') {
          loadCompletenessData()
        }
        if (t.type === 'music-completeness') {
          loadMusicCompletenessData()
        }
      }
    })

    // Listen for task queue state updates to sync analyzing state
    const cleanupTaskQueueUpdated = window.electronAPI.onTaskQueueUpdated?.((state) => {
      if (state.currentTask) {
        const taskType = state.currentTask.type
        if (taskType === 'series-completeness') {
          setIsAnalyzing(true)
          setAnalysisType('series')
          if (state.currentTask.progress) {
            setAnalysisProgress(state.currentTask.progress)
          }
        } else if (taskType === 'collection-completeness') {
          setIsAnalyzing(true)
          setAnalysisType('collections')
          if (state.currentTask.progress) {
            setAnalysisProgress(state.currentTask.progress)
          }
        } else if (taskType === 'music-completeness') {
          setIsAnalyzing(true)
          setAnalysisType('music')
          if (state.currentTask.progress) {
            setAnalysisProgress(state.currentTask.progress)
          }
        } else {
          // Non-completeness task running, reset completeness analyzing state
          setIsAnalyzing(false)
          setAnalysisType(null)
        }
      } else {
        // No task running
        setIsAnalyzing(false)
        setAnalysisType(null)
        setAnalysisProgress(null)
      }
    })

    // Listen for settings changes (e.g., API key added/removed in Settings)
    const cleanupSettingsChanged = window.electronAPI.onSettingsChanged?.(async (data) => {
      if (data.key === SETTING_KEYS.tmdb_api_key) {
        setTmdbApiKeySet(data.hasValue)
      }
      if (data.key === SETTING_KEYS.completeness_include_eps || data.key === SETTING_KEYS.completeness_include_singles) {
        // Read fresh settings to avoid stale state race condition
        const [epsVal, singlesVal] = await Promise.all([
          window.electronAPI.getSetting(SETTING_KEYS.completeness_include_eps),
          window.electronAPI.getSetting(SETTING_KEYS.completeness_include_singles),
        ])
        const freshEps = (epsVal as string) !== 'false'
        const freshSingles = (singlesVal as string) !== 'false'
        loadEpSingleSettings()
        loadMusicData()
        loadMusicCompletenessData(freshEps, freshSingles)
      }
      if (data.key === SETTING_KEYS.exclude_empty_seasons || data.key === SETTING_KEYS.collection_theatrical_lag_days) {
        loadCompletenessData()
      }
    })

    // Listen for exclusion changes (from Settings > Library tab)
    const handleExclusionsChanged = () => {
      loadCompletenessData()
      loadMusicCompletenessData()
    }
    window.addEventListener('exclusions-changed', handleExclusionsChanged)

    // Listen for wishlist auto-completion
    const cleanupWishlistAutoCompleted = window.electronAPI.onWishlistAutoCompleted?.((items) => {
      if (items.length === 1) {
        addToast({
          type: 'success',
          title: 'Wishlist item completed',
          message: `"${items[0].title}" has been fulfilled`,
        })
      } else if (items.length > 1) {
        addToast({
          type: 'success',
          title: `${items.length} wishlist items completed`,
          message: items.map((i) => i.title).join(', '),
        })
      }
    })

    // Listen for scan completion to show toast notification
    const cleanupScanCompleted = window.electronAPI.onScanCompleted?.((data) => {
      // Show toast notification
      const itemsChanged = data.itemsAdded + data.itemsUpdated
      const message =
        itemsChanged > 0
          ? `Added ${data.itemsAdded}, updated ${data.itemsUpdated}`
          : `${data.itemsScanned} items scanned, no changes`
      const optimizationCandidates = data.optimizationCandidates
      const reasonLabels: Record<string, string> = {
        h264_video_transcode: 'H.264',
        hevc_to_av1: 'H.265 to AV1',
        audio_stream_pruning: 'audio pruning',
        subtitle_stream_pruning: 'subtitle pruning',
        dolby_vision_profile_5_mp4_remux: 'Dolby Vision remux',
      }
      const reasonSummary = optimizationCandidates
        ? Object.entries(optimizationCandidates.reasonCounts)
            .filter((entry): entry is [string, number] => entry[1] !== undefined && entry[1] > 0)
            .map(([reason, count]) => `${reasonLabels[reason] ?? reason}: ${count}`)
            .join(', ')
        : ''
      const optimizationMessage = optimizationCandidates
        ? optimizationCandidates.candidateCount === 0
          ? 'No optimization candidates found'
          : `${optimizationCandidates.candidateCount} optimization candidates found${reasonSummary ? ` (${reasonSummary})` : ''}${optimizationCandidates.estimatedSavingsBytes === null ? '' : ` · about ${formatOptimizationBytes(optimizationCandidates.estimatedSavingsBytes)} estimated savings`}${optimizationCandidates.candidatesWithoutEstimate ? ` · ${optimizationCandidates.candidatesWithoutEstimate} without an estimate` : ''}`
        : data.optimizationCandidateError
          ? `Optimization candidates could not be calculated: ${data.optimizationCandidateError}`
          : undefined

      addToast({
        type: 'success',
        title: `${data.libraryName} complete`,
        message: optimizationMessage ? `${message} · ${optimizationMessage}` : message,
        action: data.sourceId
          ? {
              label: 'View Library',
              onClick: () => {
                if (data.sourceId) {
                  setActiveSource(data.sourceId)
                }
              },
            }
          : undefined,
      })

      // Mark library as having new items (for sidebar badge)
      if (data.sourceId && data.libraryId && data.itemsAdded > 0) {
        markLibraryAsNew(`${data.sourceId}:${data.libraryId}`, data.itemsAdded)
      }

      // Reload library data after scan completes with changes
      if (data.itemsAdded > 0 || data.itemsUpdated > 0 || (data as { itemsRemoved?: number } | undefined)?.itemsRemoved) {
        loadStats(activeSourceId || undefined)
        loadMedia()
        loadCompletenessData()
        loadMusicData()
        loadMusicCompletenessData()
      }
    })

    // Cleanup all listeners on unmount
    return () => {
      cleanupSeriesProgress?.()
      cleanupCollectionsProgress?.()
      cleanupMusicAnalysisProgress?.()
      cleanupAutoRefreshStarted?.()
      cleanupAutoRefreshComplete?.()
      cleanupTaskComplete?.()
      cleanupTaskQueueUpdated?.()
      cleanupSettingsChanged?.()
      cleanupWishlistAutoCompleted?.()
      cleanupScanCompleted?.()
      window.removeEventListener('exclusions-changed', handleExclusionsChanged)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadMedia is stable via parent; adding it causes re-subscription loops
  }, [
    addToast,
    setActiveSource,
    markLibraryAsNew,
    setIsAnalyzing,
    setAnalysisType,
    setAnalysisProgress,
    setTmdbApiKeySet,
    setIsAutoRefreshing,
    activeSourceId,
    loadStats,
    loadEpSingleSettings,
    loadCompletenessData,
    loadMusicCompletenessData,
    loadMusicData,
  ])
}
