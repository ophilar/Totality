import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import type { MediaItem } from '../../types/database'

type OwnershipReader = Pick<DatabaseServiceInterface, 'getMediaItemsByTmdbIds' | 'getQualityScoresByMediaItemIds'>
type MediaOwnership = Record<string, { quality_tier?: string; tier_quality?: string }>

function ownedMediaId(item: MediaItem): number {
  if (item.id === undefined) throw new Error('Ownership lookup returned an item without a persisted ID')
  return item.id
}

/** Preserve the existing TMDB ownership mapping and fetch its score rows in bounded batches. */
export function lookupMediaOwnership(db: OwnershipReader, tmdbIds: string[]): MediaOwnership {
  if (tmdbIds.length === 0) return {}
  const items = db.getMediaItemsByTmdbIds(tmdbIds)
  const scores = db.getQualityScoresByMediaItemIds(Array.from(items.values(), ownedMediaId))
  const result: MediaOwnership = {}
  for (const [tmdbId, item] of items) {
    const score = scores.get(ownedMediaId(item))
    result[tmdbId] = {
      quality_tier: score?.quality_tier || undefined,
      tier_quality: score?.tier_quality || undefined,
    }
  }
  return result
}
