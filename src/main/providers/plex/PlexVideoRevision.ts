import type { PlexMediaItem } from '../../types/plex'

/** A comparable Plex revision is complete item-level and every Media/Part
 * inventory coordinate that the current one-file-per-version model consumes.
 * No normalization, thresholds or processing timestamps are evidence. */
export function plexVideoRevision(item: PlexMediaItem, showTmdbId?: string, showTitleSort?: string): string | undefined {
  const positiveInt = (value: number) => Number.isSafeInteger(value) && value > 0
  const nonempty = (value: string) => typeof value === 'string' && value.trim().length > 0
  if (!positiveInt(item.updatedAt) || !positiveInt(item.duration) || !item.Media?.length) return undefined
  const mediaIds = new Set<number>()
  const partIds = new Set<number>()
  const paths = new Set<string>()
  const inventory: unknown[] = []
  for (const media of item.Media) {
    if (!positiveInt(media.id) || mediaIds.has(media.id) || media.Part?.length !== 1) return undefined
    const part = media.Part[0]
    if (!positiveInt(part.id) || partIds.has(part.id) || paths.has(part.file) || !nonempty(part.key) || !nonempty(part.file) ||
        !positiveInt(part.size) || !positiveInt(part.duration) || !nonempty(part.container) ||
        !positiveInt(media.duration) || !positiveInt(media.width) || !positiveInt(media.height) ||
        !positiveInt(media.bitrate) || !nonempty(media.videoCodec) || !nonempty(media.videoResolution) ||
        !nonempty(media.container) || !nonempty(media.videoFrameRate)) return undefined
    mediaIds.add(media.id)
    partIds.add(part.id)
    paths.add(part.file)
    inventory.push([media.id, media.duration, media.bitrate, media.width, media.height, media.aspectRatio,
      media.audioChannels, media.audioCodec, media.videoCodec, media.videoResolution, media.container,
      media.videoFrameRate, media.audioProfile, media.videoProfile,
      part.id, part.key, part.file, part.size, part.duration, part.container, part.audioProfile, part.videoProfile])
  }
  return JSON.stringify([item.updatedAt, item.duration, showTmdbId, showTitleSort, inventory])
}
