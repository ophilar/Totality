import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import type { MediaItem, MediaItemVersion } from '../../types/database'

/** Only the exact file's stored evidence can justify skipping analysis. */
export function isUnchangedVideoFile(
  file: Pick<MediaItem | MediaItemVersion, 'file_mtime' | 'file_size_bytes' | 'video_codec'> | undefined,
  mtime: number,
  size: number,
  ffprobeAvailable: boolean,
): boolean {
  return file !== undefined && file.file_mtime === mtime && file.file_size_bytes === size &&
    (!ffprobeAvailable || Boolean(file.video_codec))
}

/**
 * Reconcile a completed local-media inventory, preserving individual editions.
 * The caller must finish enumeration and processing before invoking this operation.
 */
export async function reconcileLocalInventory(
  db: DatabaseServiceInterface,
  storedItems: MediaItem[],
  observedPaths: ReadonlySet<string>
): Promise<{ removed: number; updated: MediaItem[] }> {
  let removed = 0
  const updated: MediaItem[] = []

  const ids = storedItems.map(item => {
    if (item.id === undefined) throw new Error('Cannot reconcile media without a database ID')
    return item.id
  })
  const versionsById = db.getItemVersionsForMediaIds(ids)
  for (const item of storedItems) {
    const id = item.id!
    const versions = versionsById.get(id) ?? []
    const observedVersions = versions.filter(version => observedPaths.has(version.file_path))

    if (observedVersions.length > 0) {
      if (observedVersions.length !== versions.length) {
        db.syncMediaItemVersions(id, observedVersions)
        updated.push(db.getMediaItem(id)!)
      } else if (!observedPaths.has(item.file_path)) {
        db.updateBestVersion(id)
        updated.push(db.getMediaItem(id)!)
      }
    } else if (!observedPaths.has(item.file_path)) {
      await db.deleteMediaItem(id)
      removed++
    }
  }

  return { removed, updated }
}
