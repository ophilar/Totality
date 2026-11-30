import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import type { MediaItem, MediaItemVersion } from '../../types/database'
import { getMediaGroupingKey, type MediaGroupingIdentity } from './ProviderUtils'

type ParentDatabase = Pick<DatabaseServiceInterface, 'getMediaItems' | 'getItemVersionsForMediaIds'>

/** Scoped identity index for providers grouping separately enumerated movie editions. */
export class MovieParentIndex {
  private readonly parents = new Map<number, MediaItem>()
  private readonly paths = new Map<string, Set<number>>()
  private readonly providerIds = new Map<string, Set<number>>()
  private readonly identities = new Map<string, Set<number>>()

  constructor(items: MediaItem[], versions: ReadonlyMap<number, MediaItemVersion[]>) {
    for (const item of items) this.remember(item, versions.get(item.id!)?.map(version => version.file_path) ?? [])
  }

  static load(db: ParentDatabase, sourceId: string, libraryId: string): MovieParentIndex {
    const items: MediaItem[] = db.getMediaItems({ sourceId, libraryId, type: 'movie' })
    return new MovieParentIndex(items, db.getItemVersionsForMediaIds(items.flatMap(item => item.id === undefined ? [] : [item.id])))
  }

  private add(index: Map<string, Set<number>>, key: string, id: number): void {
    if (!key) return
    const owners = index.get(key) ?? new Set<number>()
    owners.add(id)
    index.set(key, owners)
  }

  resolve(identity: MediaGroupingIdentity, paths: readonly string[], providerIds: readonly string[]): MediaItem | undefined {
    const exact = new Set<number>()
    for (const path of paths) for (const id of this.paths.get(path) ?? []) exact.add(id)
    for (const providerId of providerIds) for (const id of this.providerIds.get(providerId) ?? []) exact.add(id)
    if (exact.size > 1) throw new Error('Conflicting existing movie version parents')
    if (exact.size === 1) return this.parents.get([...exact][0])
    const matching = this.identities.get(getMediaGroupingKey(identity))
    if (matching && matching.size > 1) throw new Error('Ambiguous existing movie identity; cannot select an edition parent')
    return matching?.size === 1 ? this.parents.get([...matching][0]) : undefined
  }

  remember(item: MediaItem, paths: readonly string[], providerIds: readonly string[] = []): void {
    if (item.id === undefined) throw new Error('Cannot index a movie parent without a database ID')
    const id = item.id
    this.parents.set(id, item)
    this.add(this.providerIds, item.plex_id, id)
    for (const providerId of providerIds) this.add(this.providerIds, providerId, id)
    for (const path of [item.file_path, ...paths]) this.add(this.paths, path, id)
    this.add(this.identities, getMediaGroupingKey({ tmdbId: item.tmdb_id, imdbId: item.imdb_id, title: item.title, year: item.year }), id)
  }
}
