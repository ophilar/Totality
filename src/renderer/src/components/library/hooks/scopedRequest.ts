export type LibraryLoadKind = 'libraries' | 'stats' | 'completeness' | 'music' | 'musicCompleteness'

/** A request is current only within its original scope and loader generation. */
export function beginScopedRequest<K>(
  currentScope: { current: Map<K, number> },
  scope: Map<K, number>,
  key: K,
): () => boolean {
  const generation = (scope.get(key) ?? 0) + 1
  scope.set(key, generation)
  return () => currentScope.current === scope && scope.get(key) === generation
}
