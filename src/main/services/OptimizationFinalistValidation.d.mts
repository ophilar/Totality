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
export const independentComparisonPlan: typeof independentValidationPlan
export function isAbortFrom(error: unknown, signal: AbortSignal): boolean
export function auditRankedFinalists(
  ranked: readonly MeasuredCandidate[], signal: AbortSignal, measureOne: (candidate: MeasuredCandidate) => Promise<FinalistMeasurement>,
): Promise<FinalistOutcome>
export const FINALIST_VALIDATION_POSITIONS: readonly number[]
export const FINALIST_VALIDATION_WINDOW_SECONDS: number
export const COMPLETED_OUTPUT_VALIDATION_POSITIONS: readonly number[]
export function finalistValidationReserveMs(searchBudgetMs: number): number
export function estimateFinalistPanelMs(options: { completeProbeMs: readonly number[]; coldPreparationMs: number; finalistCount: number; tuningWindowSeconds: number; auditWindowSeconds: number }): number | undefined
export function createOptimizationTimeBudget(totalMs: number | undefined, options?: { reserveFinalist?: boolean; parentSignal?: AbortSignal; enforceTuning?: boolean }): {
  reserveMs: number; tuningDeadline: number; totalDeadline: number; tuningTimeout: AbortSignal | undefined;
  searchSignal: AbortSignal | undefined; validationSignal: AbortSignal;
  reserveForFinalists(estimatedMs: number): boolean;
}
export function evaluateFinalistMeasurement(
  policy: Pick<typeof import('./MeasuredOptimizationPolicy'), 'selectMeasuredCandidate' | 'MeasuredQualityError'>,
  profile: import('./MeasuredOptimizationPolicy').OptimizationQualityProfile, maximumOutputBytesPerSecond: number,
  result: import('./MeasuredOptimizationService').MeasuredSampleResult | undefined,
): FinalistMeasurement

export type DiagnosticProfileChoice = ReturnType<typeof import('./MeasuredOptimizationPolicy').inBudgetOptimStreamChoices>[number]
export type DiagnosticProfileObservation = DiagnosticProfileChoice & (
  | { status: 'observed'; measurement: MeasuredCandidate }
  | { status: 'rejected'; reason: string; measurement?: MeasuredCandidate }
  | { status: 'insufficient'; reason: string }
)
type FinalistPolicy = Pick<typeof import('./MeasuredOptimizationPolicy'), 'selectMeasuredCandidate' | 'MeasuredQualityError'>
type FinalistEconomics = Parameters<typeof import('./MeasuredOptimizationPolicy').selectMeasuredCandidate>[3]
type ProfilePanel = { status: 'panel-observed' | 'panel-incomplete'; observations: DiagnosticProfileObservation[] }

export function createIndependentFinalistPanel(
  signal: AbortSignal,
  measureOne: (candidate: MeasuredCandidate) => Promise<import('./MeasuredOptimizationService').MeasuredSampleResult | undefined>,
): {
  measure(candidate: MeasuredCandidate): Promise<import('./MeasuredOptimizationService').MeasuredSampleResult | undefined>
  qualify(policy: FinalistPolicy, profile: import('./MeasuredOptimizationPolicy').OptimizationQualityProfile,
    cap: number, economics: FinalistEconomics, diagnostics: ProfilePanel | undefined,
    ranked: () => readonly MeasuredCandidate[]): Promise<FinalistOutcome>
  qualify(policy: FinalistPolicy, profile: import('./MeasuredOptimizationPolicy').OptimizationQualityProfile,
    cap: number, economics: FinalistEconomics, diagnostics: ProfilePanel | undefined,
    ranked: () => readonly MeasuredCandidate[] | undefined): Promise<FinalistOutcome | undefined>
  auditChoices(choices: readonly DiagnosticProfileChoice[], tuningCandidates: readonly MeasuredCandidate[]): Promise<ProfilePanel>
  auditProfiles(policy: Pick<typeof import('./MeasuredOptimizationPolicy'), 'inBudgetOptimStreamChoices'>,
    cap: number | undefined, economics: FinalistEconomics, tuningCandidates: readonly MeasuredCandidate[],
    choices: readonly DiagnosticProfileChoice[]): Promise<{ panel: ProfilePanel; heldOutChoices: DiagnosticProfileChoice[] }>
}

export function selectIndependentPanelFinalist(
  policy: Pick<typeof import('./MeasuredOptimizationPolicy'), 'selectMeasuredCandidate' | 'MeasuredQualityError'>,
  profile: import('./MeasuredOptimizationPolicy').OptimizationQualityProfile, cap: number | undefined,
  economics: Parameters<typeof import('./MeasuredOptimizationPolicy').selectMeasuredCandidate>[3],
  panel: Awaited<ReturnType<ReturnType<typeof createIndependentFinalistPanel>['auditChoices']>>,
): FinalistOutcome
