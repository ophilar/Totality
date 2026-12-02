import { describe, expect, it } from 'vitest'
import { applyCollectionFilters, applySeriesFilters, summarizeCollections, summarizeSeries } from '../../../src/renderer/src/utils/completenessFilters'
import type { MovieCollectionData, SeriesCompletenessData } from '../../../src/renderer/src/components/library/types'

describe('completeness summaries', () => {
  it('summarizes empty inventories', () => {
    expect(summarizeSeries([])).toEqual({ totalSeries: 0, completeSeries: 0, incompleteSeries: 0, totalMissingEpisodes: 0, averageCompleteness: 0 })
    expect(summarizeCollections([])).toEqual({ total: 0, complete: 0, incomplete: 0, totalMissing: 0, avgCompleteness: 0 })
  })
  it('reflects persisted episode exclusions immediately', () => {
    const series: SeriesCompletenessData = {
      id: 1, series_title: 'Series', tmdb_id: '42', total_seasons: 1, owned_seasons: 1,
      total_episodes: 2, owned_episodes: 1, missing_seasons: [],
      missing_episodes: [{ season_number: 1, episode_number: 2, title: 'Episode' }], completeness_percentage: 50,
    }
    const updated = applySeriesFilters(series, new Set(['42:S1E2']))
    expect(summarizeSeries([series])).toEqual({ totalSeries: 1, completeSeries: 0, incompleteSeries: 1, totalMissingEpisodes: 1, averageCompleteness: 50 })
    expect(summarizeSeries([updated])).toEqual({ totalSeries: 1, completeSeries: 1, incompleteSeries: 0, totalMissingEpisodes: 0, averageCompleteness: 100 })
  })
  it('retains completed multi-film collections in the summary', () => {
    const collection: MovieCollectionData = {
      id: 1, tmdb_collection_id: '8', collection_name: 'Collection', total_movies: 3, owned_movies: 2,
      missing_movies: [{ tmdb_id: '9', title: 'Movie' }], owned_movie_ids: ['1', '2'], completeness_percentage: 67,
    }
    const updated = applyCollectionFilters(collection, new Set(['8:9']), null)
    expect(summarizeCollections([collection])).toEqual({ total: 1, complete: 0, incomplete: 1, totalMissing: 1, avgCompleteness: 67 })
    expect(updated.total_movies).toBe(2)
    expect(summarizeCollections([updated])).toEqual({ total: 1, complete: 1, incomplete: 0, totalMissing: 0, avgCompleteness: 100 })
  })
})
