/** Current video-record status, not a quality rating or optimization workflow. */
export interface LibraryVideoCounts {
  totalMovies: number
  totalEpisodes: number
  movieNeedsUpgradeCount: number
  tvNeedsUpgradeCount: number
}
export interface ScopedLibrarySnapshot<T = LibraryVideoCounts> {
  sourceId: string | null
  counts: T
}
export function currentLibrarySnapshot<T>(
  snapshot: ScopedLibrarySnapshot<T> | null, sourceId: string | null,
): T | null {
  return snapshot?.sourceId === sourceId ? snapshot.counts : null
}
export type LibraryFlowNode = 'movies' | 'episodes' | 'flagged' | 'notFlagged'
export interface LibraryFlowLink {
  source: 'movies' | 'episodes'
  target: 'flagged' | 'notFlagged'
  value: number
}
export interface LibraryStateFlow {
  total: number
  counts: Record<LibraryFlowNode, number>
  links: LibraryFlowLink[]
}
/** Partition the existing source-scoped database counts. Unrated and
 * unflagged records share "not flagged"; neither means audited quality. */
export function buildLibraryStateFlow(counts: LibraryVideoCounts): LibraryStateFlow {
  const { totalMovies, totalEpisodes, movieNeedsUpgradeCount, tvNeedsUpgradeCount } = counts
  if (![totalMovies, totalEpisodes, movieNeedsUpgradeCount, tvNeedsUpgradeCount].every(
    value => Number.isSafeInteger(value) && value >= 0,
  ) || movieNeedsUpgradeCount > totalMovies || tvNeedsUpgradeCount > totalEpisodes ||
    !Number.isSafeInteger(totalMovies + totalEpisodes)) {
    throw new Error('Invalid scoped library video counts')
  }
  return {
    total: totalMovies + totalEpisodes,
    counts: {
      movies: totalMovies,
      episodes: totalEpisodes,
      flagged: movieNeedsUpgradeCount + tvNeedsUpgradeCount,
      notFlagged: (totalMovies - movieNeedsUpgradeCount) + (totalEpisodes - tvNeedsUpgradeCount),
    },
    links: [
      { source: 'movies', target: 'flagged', value: movieNeedsUpgradeCount },
      { source: 'movies', target: 'notFlagged', value: totalMovies - movieNeedsUpgradeCount },
      { source: 'episodes', target: 'flagged', value: tvNeedsUpgradeCount },
      { source: 'episodes', target: 'notFlagged', value: totalEpisodes - tvNeedsUpgradeCount },
    ],
  }
}

import { WISHLIST_MEDIA_TYPES, WISHLIST_REASONS, WISHLIST_STATUSES } from '../main/types/database'
import type { WishlistMediaType, WishlistReason, WishlistStatus } from '../main/types/database'

export interface LibraryStats extends LibraryVideoCounts {
  totalItems: number
  totalShows: number
  lowQualityCount: number
  needsUpgradeCount: number
  averageQualityScore: number | null
  movieAverageQualityScore: number | null
  tvAverageQualityScore: number | null
}

export interface WishlistLifecycleBucket {
  media_type: WishlistMediaType
  reason: WishlistReason
  status: WishlistStatus
  count: number
}

export interface ScopedWishlistBucket extends WishlistLifecycleBucket {
  scope: 'linked' | 'unassigned' | 'other'
}

export interface WishlistLifecycleSnapshot {
  totals: { missing: number; upgrade: number; active: number; completed: number; total: number }
  linked: WishlistLifecycleBucket[]
  unassigned: WishlistLifecycleBucket[]
  otherLinkedCount: number
}

export interface DashboardLifecycleSnapshot {
  sourceId: string | null
  libraryStats: LibraryStats
  wishlist: WishlistLifecycleSnapshot
}

export function summarizeWishlistLifecycle(rows: ScopedWishlistBucket[]): WishlistLifecycleSnapshot {
  const result: WishlistLifecycleSnapshot = {
    totals: { missing: 0, upgrade: 0, active: 0, completed: 0, total: 0 },
    linked: [], unassigned: [], otherLinkedCount: 0,
  }
  for (const { scope, ...bucket } of rows) {
    const { media_type, reason, status, count } = bucket
    if (!WISHLIST_MEDIA_TYPES.includes(media_type) || !WISHLIST_REASONS.includes(reason) ||
        !WISHLIST_STATUSES.includes(status) || !Number.isSafeInteger(count) || count <= 0 ||
        !['linked', 'unassigned', 'other'].includes(scope)) {
      throw new Error('Invalid wishlist lifecycle evidence')
    }
    result.totals[reason] += count
    result.totals[status] += count
    result.totals.total += count
    if (scope === 'other') result.otherLinkedCount += count
    else result[scope].push(bucket)
  }
  if (!Number.isSafeInteger(result.totals.total)) throw new Error('Wishlist lifecycle count exceeds safe integer range')
  return result
}

export type WishlistFlowNode = WishlistMediaType | WishlistReason | WishlistStatus
export interface WishlistFlowLink { source: WishlistFlowNode; target: WishlistFlowNode; value: number }
export interface WishlistStateFlow {
  total: number
  counts: Record<WishlistFlowNode, number>
  links: WishlistFlowLink[]
  columns: readonly (readonly WishlistFlowNode[])[]
}

/** The same recorded wish, partitioned by type, reason and present recorded status.
 * This is not evidence of actual acquisition or replacement. */
export function buildWishlistLifecycleFlow(buckets: WishlistLifecycleBucket[]): WishlistStateFlow {
  const columns = [WISHLIST_MEDIA_TYPES, WISHLIST_REASONS, WISHLIST_STATUSES]
  const counts = Object.fromEntries(columns.flatMap(column => column.map(node => [node, 0]))) as Record<WishlistFlowNode, number>
  const links = new Map<string, WishlistFlowLink>()
  // Reuse the canonical validation of persisted buckets, rather than interpreting invalid data as zero.
  const { totals } = summarizeWishlistLifecycle(buckets.map(bucket => ({ ...bucket, scope: 'linked' })))
  const add = (source: WishlistFlowNode, target: WishlistFlowNode, value: number) => {
    const key = source + ':' + target
    const link = links.get(key)
    if (link) link.value += value
    else links.set(key, { source, target, value })
  }
  for (const { media_type, reason, status, count } of buckets) {
    counts[media_type] += count
    counts[reason] += count
    counts[status] += count
    add(media_type, reason, count)
    add(reason, status, count)
  }
  return { total: totals.total, counts, links: [...links.values()], columns }
}
