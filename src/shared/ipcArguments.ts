/** The public renderer methods whose wire arguments differ from their call arguments. */
export const RPC_ARGUMENTS = {
  sourcesGetEnabled: () => [undefined, true] as const,
  seriesGetEpisodesByIdentity: (seriesTitle: string, sourceId: string, seriesIdentityKey: string, libraryId: string) =>
    [seriesTitle, sourceId, seriesIdentityKey ?? null, libraryId] as const,
  taskQueueGetTaskHistory: () => ['task'] as const,
  taskQueueGetMonitoringHistory: () => ['monitoring'] as const,
  taskQueueClearTaskHistory: () => ['task'] as const,
  taskQueueClearMonitoringHistory: () => ['monitoring'] as const,
  getMediaItemsSlim: (filters?: unknown) => [filters, 'card'] as const,
  musicGetAlbumsByArtist: (artistId: number) => [{ artistId: artistId ?? null }] as const,
  musicGetTracksByAlbum: (albumId: number) => [{ albumId: albumId ?? null }] as const,
  refreshCapabilities: () => [true] as const,
  seriesGetEpisodes: (seriesIdentityKey: string, sourceId?: string, libraryId?: string) =>
    [seriesIdentityKey, sourceId, undefined, libraryId] as const,
  clientLog: (level: 'info' | 'warn' | 'error', source: string, message: string) =>
    [{ level, source, message }] as const,
  duplicatePlaybackTargetProfile: (sourceId: string, name: string) =>
    [{ sourceId, name }] as const,
  startOptimizationCalibration: (requestId: string, includeAv1: boolean) =>
    [{ requestId, includeAv1 }] as const,
}

/** Web JSON arrays cannot distinguish undefined from null. Preserve omitted positions explicitly. */
export function encodeRpcArguments(args: readonly unknown[]): { args: readonly unknown[]; omittedArgs?: number[] } {
  const omittedArgs = args.flatMap((arg, index) => arg === undefined ? [index] : [])
  return omittedArgs.length ? { args, omittedArgs } : { args }
}

export function decodeRpcArguments(args: unknown, omittedArgs?: unknown): unknown[] {
  if (!Array.isArray(args)) throw new Error('Invalid RPC arguments')
  if (omittedArgs === undefined) return args
  if (!Array.isArray(omittedArgs)) throw new Error('Invalid omitted RPC arguments')
  const result = [...args]
  const seen = new Set<number>()
  for (const index of omittedArgs) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= args.length ||
        args[index] !== null || seen.has(index)) throw new Error('Invalid omitted RPC argument index')
    seen.add(index)
    result[index] = undefined
  }
  return result
}
