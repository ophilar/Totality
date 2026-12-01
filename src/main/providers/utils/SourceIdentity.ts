import { randomUUID } from 'node:crypto'
import type { ProviderType } from '../base/MediaProvider'

/** Persisted IDs are opaque and remain unchanged; new identities share one generator. */
export function resolveSourceId(type: ProviderType, sourceId?: string): string {
  return sourceId || `${type}_${randomUUID()}`
}
