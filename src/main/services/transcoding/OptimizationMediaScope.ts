import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import type { MediaItem } from '../../types/database'
import type { ShowTranscodeRequest } from '../TranscodingService'

type ScopeDatabase = Pick<DatabaseServiceInterface, 'getMediaItem' | 'getMediaItems'>
type OptimizationScope = Pick<ShowTranscodeRequest, 'mediaItemId' | 'sourceId' | 'libraryId' | 'seriesTitle' | 'seriesIdentityKey' | 'seasonNumber'>

export function validateOptimizationScope(request: OptimizationScope): void {
  if (!request.sourceId.trim()) throw new Error('Source ID is required')
  if (request.mediaItemId === undefined && (!request.seriesTitle?.trim() || !request.seriesIdentityKey?.trim() || !request.libraryId?.trim())) {
    throw new Error('TV series identity and library are required')
  }
}

/** Discovery and preflight must resolve exactly the same registered media scope. */
export function resolveOptimizationScope(db: ScopeDatabase, request: OptimizationScope): MediaItem[] {
  validateOptimizationScope(request)
  if (request.mediaItemId === undefined) {
    return db.getMediaItems({ type: 'episode', sourceId: request.sourceId, libraryId: request.libraryId })
      .filter(item => item.series_identity_key === request.seriesIdentityKey &&
        (request.seasonNumber === undefined || item.season_number === request.seasonNumber))
  }
  const item = db.getMediaItem(request.mediaItemId)
  if (!item) throw new Error('The selected media item was not found')
  if (item.source_id !== request.sourceId ||
      (request.libraryId !== undefined && item.library_id !== request.libraryId) ||
      (request.seriesIdentityKey !== undefined && item.series_identity_key !== request.seriesIdentityKey) ||
      (request.seasonNumber !== undefined && item.season_number !== request.seasonNumber)) {
    throw new Error('The selected episode does not belong to the requested series and source')
  }
  return [item]
}
