import { calculateReleasedCollectionMembership } from '../../src/main/services/MovieCollectionCompleteness'
import type { TMDBCollectionPart } from '../../src/main/types/tmdb'

function part(id: number, title: string, release_date: string): TMDBCollectionPart {
  return { id, title, original_title: title, release_date, overview: '', poster_path: null,
    backdrop_path: null, vote_average: 0, vote_count: 0 }
}

describe('calculateReleasedCollectionMembership', () => {
  const today = '2026-01-01'

  it('partitions unique released TMDB membership independently of physical editions', () => {
    const first = part(1, 'First', '2020-01-01')
    const second = part(2, 'Second', today)
    const third = part(3, 'Third', '2021-02-01')
    const future = part(4, 'Future', '2027-01-01')
    const undated = part(5, 'Undated', '')
    const result = calculateReleasedCollectionMembership(
      [first, first, second, third, third, future, undated], ['1', '1', '2', '4', '5', '9'], today,
    )

    expect(result).toEqual({ totalMovies: 3, ownedMovieIds: ['1', '2'], missingParts: [third] })
    expect(result.ownedMovieIds.length + result.missingParts.length).toBe(result.totalMovies)
  })

  it('does not count a repeated single release as multiple movies', () => {
    const first = part(1, 'First', '2020-01-01')
    expect(calculateReleasedCollectionMembership([first, first], ['1', '1'], today))
      .toEqual({ totalMovies: 1, ownedMovieIds: ['1'], missingParts: [] })
  })

  it('keeps per-scope ownership separate for the same canonical collection', () => {
    const first = part(1, 'First', '2020-01-01')
    const second = part(2, 'Second', '2021-01-01')
    const parts = [first, second]
    expect(calculateReleasedCollectionMembership(parts, ['1', '1'], today))
      .toEqual({ totalMovies: 2, ownedMovieIds: ['1'], missingParts: [second] })
    expect(calculateReleasedCollectionMembership(parts, ['2'], today))
      .toEqual({ totalMovies: 2, ownedMovieIds: ['2'], missingParts: [first] })
  })
})
