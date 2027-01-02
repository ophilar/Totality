import type { TaskStatus } from '@main/types/taskQueue'

const DECISION_LABELS: Readonly<Record<string, string>> = {
  already_optimized: 'Up to date',
  actionable: 'Ready',
  incompatible: 'Not compatible',
  insufficient_evidence: 'Needs analysis',
}

export function optimizationDecisionLabel(status?: string): string {
  return status ? DECISION_LABELS[status] ?? 'Needs review' : 'Decision unavailable'
}

const COVERAGE_LABELS: Readonly<Record<string, string>> = {
  complete: 'Complete',
  partial: 'Partial',
  insufficient: 'Limited',
}

export function optimizationCoverageLabel(coverage?: string | null): string {
  return coverage ? COVERAGE_LABELS[coverage] ?? 'Unavailable' : 'Unavailable'
}

/** Cancelling requests remain owned by the queue until native termination. */
export function isActiveOptimizationPreparationStatus(status: TaskStatus): status is 'queued' | 'running' | 'cancelling' {
  return status === 'queued' || status === 'running' || status === 'cancelling'
}
