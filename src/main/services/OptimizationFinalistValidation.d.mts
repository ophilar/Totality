import type { CandidateEncodingParameters, MeasuredCandidate } from './MeasuredOptimizationPolicy'
import type { SampleWindow, SampledSavingsRejection } from './MeasuredOptimizationService'

export interface LabeledSampleWindow extends SampleWindow { label: string }
export interface IndependentValidationPlan {
  positions: readonly number[]
  windows: SampleWindow[]
  overlaps: Array<{ windowIndex: number; with: string }>
  independent: boolean
}
export type FinalistMeasurement =
  | { status: 'passed'; measurement: MeasuredCandidate }
  | { status: 'rejected'; reason: string; measurement?: MeasuredCandidate; sampledSavingsRejection?: SampledSavingsRejection }
  | { status: 'insufficient'; reason: string }
export type FinalistObservation = FinalistMeasurement & { candidate: CandidateEncodingParameters }
export type FinalistOutcome =
  | { status: 'validated'; winner: MeasuredCandidate; observations: FinalistObservation[] }
  | { status: 'insufficient-validation'; reason: string; observations: FinalistObservation[] }
  | { status: 'no-audited-qualifier' | 'not-started-no-observed-qualifier'; observations: FinalistObservation[] }

export function independentValidationPlan(
  measurement: { planMeasuredSampleWindows(durationMs: number, positions: readonly number[], windowSeconds: number): SampleWindow[] },
  durationMs: number, positions: readonly number[], windowSeconds: number, excluded: readonly LabeledSampleWindow[],
): IndependentValidationPlan
export function isAbortFrom(error: unknown, signal: AbortSignal): boolean
export function auditRankedFinalists(
  ranked: readonly MeasuredCandidate[], signal: AbortSignal, measureOne: (candidate: MeasuredCandidate) => Promise<FinalistMeasurement>,
): Promise<FinalistOutcome>
export function createFinalistAudit(options: {
  signal: AbortSignal
  keyOf: (candidate: MeasuredCandidate) => string
  measureOne: (candidate: MeasuredCandidate) => Promise<FinalistMeasurement>
  pickWinner: (previous: MeasuredCandidate, next: MeasuredCandidate) => MeasuredCandidate
}): { visit(ranked: readonly MeasuredCandidate[]): Promise<void>; outcome(): FinalistOutcome }
