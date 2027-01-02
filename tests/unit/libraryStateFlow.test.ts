import { expect, it } from 'vitest'
import { buildLibraryStateFlow, currentLibrarySnapshot, buildWishlistLifecycleFlow, summarizeWishlistLifecycle } from '../../src/shared/libraryStateFlow'

it('conserves video records exactly by media kind and upgrade flag', () => {
  const graph = buildLibraryStateFlow({
    totalMovies: 10, totalEpisodes: 40, movieNeedsUpgradeCount: 2, tvNeedsUpgradeCount: 9,
  })
  expect(graph.total).toBe(50)
  expect(graph.counts).toEqual({ movies: 10, episodes: 40, flagged: 11, notFlagged: 39 })
  for (const source of ['movies', 'episodes'] as const) {
    expect(graph.links.filter(link => link.source === source).reduce((sum, link) => sum + link.value, 0)).toBe(graph.counts[source])
  }
  for (const target of ['flagged', 'notFlagged'] as const) {
    expect(graph.links.filter(link => link.target === target).reduce((sum, link) => sum + link.value, 0)).toBe(graph.counts[target])
  }
  expect(graph.links.reduce((sum, link) => sum + link.value, 0)).toBe(graph.total)
})

it('cannot reinterpret another source or all-source statistics as the active source', () => {
  const counts = { totalMovies: 2, totalEpisodes: 0, movieNeedsUpgradeCount: 1, tvNeedsUpgradeCount: 0 }
  expect(currentLibrarySnapshot({ sourceId: 'plex-source', counts }, 'plex-source')).toBe(counts)
  expect(currentLibrarySnapshot({ sourceId: 'plex-source', counts }, 'local-source')).toBeNull()
  expect(currentLibrarySnapshot({ sourceId: null, counts }, 'local-source')).toBeNull()
  expect(currentLibrarySnapshot({ sourceId: null, counts }, null)).toBe(counts)
  expect(currentLibrarySnapshot({ sourceId: 'local-source', counts }, null)).toBeNull()
  expect(currentLibrarySnapshot(null, 'local-source')).toBeNull()
})

it('handles empty and all-flagged collections and rejects inconsistent counts', () => {
  expect(buildLibraryStateFlow({ totalMovies: 0, totalEpisodes: 0, movieNeedsUpgradeCount: 0, tvNeedsUpgradeCount: 0 }).total).toBe(0)
  const allFlagged = buildLibraryStateFlow({ totalMovies: 2, totalEpisodes: 0, movieNeedsUpgradeCount: 2, tvNeedsUpgradeCount: 0 })
  expect(allFlagged.counts.notFlagged).toBe(0)
  expect(() => buildLibraryStateFlow({ totalMovies: 2, totalEpisodes: 0, movieNeedsUpgradeCount: 3, tvNeedsUpgradeCount: 0 })).toThrow('Invalid scoped library video counts')
})


it('conserves all retained wishlist entries through type, reason and recorded status', () => {
  const buckets = [
    { media_type: 'movie', reason: 'upgrade', status: 'active', count: 3 },
    { media_type: 'episode', reason: 'upgrade', status: 'completed', count: 2 },
    { media_type: 'season', reason: 'missing', status: 'active', count: 1 },
    { media_type: 'album', reason: 'missing', status: 'completed', count: 4 },
  ] as const
  const graph = buildWishlistLifecycleFlow([...buckets])
  expect(graph.total).toBe(10)
  for (const [i, column] of graph.columns.entries()) {
    expect(column.reduce((sum, node) => sum + graph.counts[node], 0)).toBe(10)
    for (const node of column) {
      if (i > 0) expect(graph.links.filter(link => link.target === node).reduce((sum, link) => sum + link.value, 0)).toBe(graph.counts[node])
      if (i < graph.columns.length - 1) expect(graph.links.filter(link => link.source === node).reduce((sum, link) => sum + link.value, 0)).toBe(graph.counts[node])
    }
  }
  expect(graph.counts.completed).toBe(6)
  expect(buildWishlistLifecycleFlow([]).total).toBe(0)
})

it('keeps wishes linked to other sources out of the selected graph and reports unassigned globally', () => {
  const snapshot = summarizeWishlistLifecycle([
    { scope: 'linked', media_type: 'movie', reason: 'upgrade', status: 'active', count: 3 },
    { scope: 'other', media_type: 'movie', reason: 'upgrade', status: 'completed', count: 4 },
    { scope: 'unassigned', media_type: 'album', reason: 'missing', status: 'active', count: 5 },
  ])
  expect(snapshot.totals).toEqual({ total: 12, active: 8, completed: 4, upgrade: 7, missing: 5 })
  expect(buildWishlistLifecycleFlow(snapshot.linked).total).toBe(3)
  expect(buildWishlistLifecycleFlow(snapshot.unassigned).total).toBe(5)
  expect(snapshot.otherLinkedCount).toBe(4)
  expect(() => summarizeWishlistLifecycle([{ scope: 'linked', media_type: 'movie', reason: 'upgrade', status: 'active', count: -1 }])).toThrow('Invalid wishlist lifecycle evidence')
})
