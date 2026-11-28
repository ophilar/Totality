// Process-wide source mutation admission shared with the background task queue.
export const sourceMutations = new Set<string>()

export function blocksSourceTask(sourceId?: string): boolean {
  return sourceId ? sourceMutations.has(sourceId) : sourceMutations.size > 0
}
