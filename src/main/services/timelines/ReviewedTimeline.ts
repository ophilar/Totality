import type { ResolvedTimelineResult } from './TimelineResolutionEngine'
import type { MediaItem } from '../../types/database'

/** Publication must use the exact reviewed source and current provider identities. */
export function assertReviewedTimeline(
  resolved: ResolvedTimelineResult,
  input: { recipeId: string; sourceId: string; allowStale?: boolean },
  getMediaItem: (id: number) => MediaItem | null | undefined,
): void {
  if (resolved.timeline.id !== input.recipeId || resolved.sourceId !== input.sourceId) throw new Error('The reviewed timeline does not match the selected guide and source.')
  if (resolved.timeline.refreshError && !input.allowStale) throw new Error('Explicit approval is required to publish a stale timeline snapshot.')
  if (resolved.items.some(item => item.status === 'ambiguous')) throw new Error('Resolve ambiguous timeline matches before publishing.')
  for (const item of resolved.items) {
    const match = item.matchedMediaItem
    if (item.status === 'matched' && !match) throw new Error('A reviewed timeline item has no match identity.')
    if (!match) continue
    const current = getMediaItem(match.id)
    if (match.sourceId !== input.sourceId || !current || current.source_id !== input.sourceId ||
      current.source_type !== match.sourceType || current.plex_id !== match.providerItemId) {
      throw new Error('A timeline match changed after review; resolve the guide again before publishing.')
    }
  }
}
