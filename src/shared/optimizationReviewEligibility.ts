/** Playback compatibility alone does not qualify an optimization action. */
export function isOptimizationReviewQueueable(item: { compatible: boolean; decisionStatus?: string } | null | undefined): boolean {
  return item?.compatible === true && (item.decisionStatus === 'actionable' || item.decisionStatus === 'sample_required')
}

/** Saved producer receipts use the exact persisted identity, not just a
 * candidate key that could have been issued with different evidence. */
export function sameOptimStreamReviewSelection(left: unknown, right: unknown): boolean {
  return left != null && right != null && JSON.stringify(left) === JSON.stringify(right)
}

type SelectionState = {
  compatible: boolean
  decisionStatus?: string
  reason?: string | null
  optimStreamSelection?: unknown
}

export function isAppliedOptimStreamReviewSelection(item: SelectionState, selection: unknown): boolean {
  return item.compatible === true && item.decisionStatus === 'sample_required' && item.reason === undefined &&
    sameOptimStreamReviewSelection(item.optimStreamSelection, selection)
}

/** The main process validates the authoritative receipt/source before calling
 * this transition. Preserve review identity and approval only on an exact
 * no-op; a changed coordinate, receipt or execution disposition invalidates it. */
export function applyOptimStreamReviewSelection<Result extends {
  episodes: readonly (SelectionState & { mediaItemId: number })[]
  userApproved?: boolean
  approvedAt?: string
  approvalFingerprint?: string
}>(result: Result, mediaItemId: number, selection: NonNullable<Result['episodes'][number]['optimStreamSelection']>): Result {
  const episode = result.episodes.find(plan => plan.mediaItemId === mediaItemId)
  if (!episode) throw new Error('Select a recommendation from the saved source review')
  if (isAppliedOptimStreamReviewSelection(episode, selection)) return result
  return { ...result, userApproved: false, approvedAt: undefined, approvalFingerprint: undefined,
    episodes: result.episodes.map(plan => plan.mediaItemId === mediaItemId
      ? { ...plan, optimStreamSelection: selection, compatible: true, decisionStatus: 'sample_required', reason: undefined } : plan) }
}

/** A pending discard retains exact review ownership but is no longer usable. */
export function isOptimizationReviewDiscardPending(review: { discardPending?: unknown }): boolean {
  if (review.discardPending === undefined) return false
  if (review.discardPending !== true) throw new Error('Invalid saved optimization review discard state')
  return true
}

export function assertOptimizationReviewAvailable(review: { discardPending?: unknown }): void {
  if (isOptimizationReviewDiscardPending(review)) throw new Error('Optimization review discard is pending')
}

/** Shared request-key contract: the checkpoint separator may never occur in
 * a request ID, including when retiring a persisted legacy background owner. */
export const PREFLIGHT_REQUEST_ID_MAX_LENGTH = 100
export const PREFLIGHT_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]+$/

/** Same generated identities used for new and recovered legacy preflights. */
export function backgroundPreflightIdentity(requestId: string) {
  return { preflightId: `preflight_${requestId}`, batchId: `batch_${requestId}` }
}
