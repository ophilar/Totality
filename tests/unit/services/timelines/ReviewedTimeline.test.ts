import { describe, expect, it } from 'vitest'
import { assertReviewedTimeline } from '@main/services/timelines/ReviewedTimeline'
import type { ResolvedTimelineResult } from '@main/services/timelines/TimelineResolutionEngine'
import type { MediaItem } from '@main/types/database'

const input = { recipeId: 'guide', sourceId: 'source' }
const snapshot = { timeline: { id: 'guide' }, sourceId: 'source', items: [
  { status: 'matched', matchedMediaItem: { id: 1, sourceId: 'source', sourceType: 'plex', providerItemId: '42' } },
] } as unknown as ResolvedTimelineResult
const media = { id: 1, source_id: 'source', source_type: 'plex', plex_id: '42' } as MediaItem

describe('reviewed timeline publication identity', () => {
  it('accepts exact current matches', () => {
    expect(() => assertReviewedTimeline(snapshot, input, () => media)).not.toThrow()
  })
  it.each([undefined, { ...media, source_id: 'other' }, { ...media, source_type: 'emby' }, { ...media, plex_id: '43' }])('rejects missing or changed matches', current => {
    expect(() => assertReviewedTimeline(snapshot, input, () => current)).toThrow('changed after review')
  })
  it('rejects mismatched source, guide, ambiguous and stale reviews', () => {
    expect(() => assertReviewedTimeline(snapshot, { ...input, sourceId: 'other' }, () => media)).toThrow('does not match')
    expect(() => assertReviewedTimeline(snapshot, { ...input, recipeId: 'other' }, () => media)).toThrow('does not match')
    const ambiguous = { ...snapshot, items: [{ ...snapshot.items[0], status: 'ambiguous' }] } as ResolvedTimelineResult
    expect(() => assertReviewedTimeline(ambiguous, input, () => media)).toThrow('ambiguous')
    const stale = { ...snapshot, timeline: { ...snapshot.timeline, refreshError: 'offline' } }
    expect(() => assertReviewedTimeline(stale, input, () => media)).toThrow('Explicit approval')
    expect(() => assertReviewedTimeline(stale, { ...input, allowStale: true }, () => media)).not.toThrow()
  })
})
