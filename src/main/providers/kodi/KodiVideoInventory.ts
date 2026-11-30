import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import type { MediaItem, MediaItemVersion } from '../../types/database'
import type { QualityAnalyzer } from '../../services/QualityAnalyzer'
import { MediaConverter } from '../../services/MediaConverter'
import { getErrorMessage } from '../../services/utils/errorUtils'
import type { MediaMetadata, ScanOptions, ScanResult, ProviderType } from '../base/MediaProvider'
import { groupByMediaIdentity, scoreVersion } from '../utils/ProviderUtils'
import { extractVersionNames } from '../utils/VersionNaming'

type ScanDatabase = Pick<DatabaseServiceInterface, 'upsertMediaItem' | 'syncMediaItemVersions' | 'upsertQualityScore' | 'forceSave' | 'getMediaItems' | 'deleteMediaItem'>
type ScanAnalyzer = Pick<QualityAnalyzer, 'analyzeVersion' | 'analyzeMediaItem'>
type KodiScanContext = {
  sourceId: string
  sourceType: ProviderType
  libraryId: string
  versionSource: string
  label: string
}

/** Persist the grouped Kodi inventory, retaining the provider's existing parent identity and version policy. */
export async function persistKodiVideoInventory(
  db: ScanDatabase,
  analyzer: ScanAnalyzer,
  items: MediaMetadata[],
  context: KodiScanContext,
  result: ScanResult,
  scannedProviderIds: Set<string>,
  onProgress?: ScanOptions['onProgress'],
  isCancelled?: () => boolean,
): Promise<void> {
  const groups = context.libraryId === 'movies' ? groupByMediaIdentity(items, item => item) : items.map(item => [item])
  const multiVersionGroups = groups.filter(group => group.length > 1).length
  if (multiVersionGroups > 0) {
    console.log(`[${context.label} ${context.sourceId}] Grouped ${items.length} items into ${groups.length} entries (${multiVersionGroups} with multiple versions)`)
  }

  let itemIndex = 0
  for (const group of groups) {
    if (isCancelled?.()) {
      result.cancelled = true
      return
    }
    try {
      const versions = group.map(item => MediaConverter.toMediaItemVersion(item, context.versionSource))
      if (versions.length > 1) extractVersionNames(versions)
      const bestIdx = versions.reduce((best, version, index) => scoreVersion(version) > scoreVersion(versions[best]) ? index : best, 0)
      const mediaItem = MediaConverter.toMediaItem(group[bestIdx], {
        sourceId: context.sourceId, sourceType: context.sourceType, libraryId: context.libraryId,
      })
      mediaItem.version_count = versions.length
      mediaItem.plex_id = group[0].itemId

      const id = await db.upsertMediaItem(mediaItem)
      scannedProviderIds.add(mediaItem.plex_id)
      const scoredVersions = versions.map(version => ({
        ...version, media_item_id: id, ...analyzer.analyzeVersion(version as MediaItemVersion),
      } as MediaItemVersion))
      db.syncMediaItemVersions(id, scoredVersions)
      mediaItem.id = id
      await db.upsertQualityScore(await analyzer.analyzeMediaItem(mediaItem))
      result.itemsScanned++
    } catch (error: unknown) {
      const message = getErrorMessage(error)
      if (isCancelled && /cancel/i.test(message)) throw error
      result.errors.push(`Failed to process ${group.map(item => item.title).join(', ')}: ${message}`)
    }

    if (onProgress) {
      for (const item of group) {
        itemIndex++
        onProgress({ current: itemIndex, total: items.length, phase: 'processing', currentItem: item.title, percentage: itemIndex / items.length * 100 })
      }
    }
    if (result.itemsScanned % 50 === 0 && result.itemsScanned > 0) await db.forceSave()
  }
  if (isCancelled?.()) result.cancelled = true
}

/** Only a completed full inventory can authorize stale-parent removal. */
export async function reconcileKodiVideoInventory(
  db: ScanDatabase,
  context: KodiScanContext,
  scannedProviderIds: ReadonlySet<string>,
  result: ScanResult,
  isIncremental: boolean,
): Promise<void> {
  if (isIncremental || result.cancelled || result.errors.length > 0) return
  const type = context.libraryId === 'movies' ? 'movie' : 'episode'
  const existingItems: MediaItem[] = db.getMediaItems({ type, sourceId: context.sourceId, libraryId: context.libraryId })
  if (scannedProviderIds.size === 0 && existingItems.length > 0) {
    throw new Error(`Incomplete ${context.label} inventory: server returned no items while ${existingItems.length} are stored`)
  }
  for (const item of existingItems) {
    if (item.id && !scannedProviderIds.has(item.plex_id)) {
      await db.deleteMediaItem(item.id)
      result.itemsRemoved++
    }
  }
}
