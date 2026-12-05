/** Playback compatibility alone does not qualify an optimization action. */
export function isOptimizationReviewQueueable(item: { compatible: boolean; decisionStatus?: string } | null | undefined): boolean {
  return item?.compatible === true && (item.decisionStatus === 'actionable' || item.decisionStatus === 'sample_required')
}
