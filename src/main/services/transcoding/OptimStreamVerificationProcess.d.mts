import type { OutputQualityVerificationRequest, OutputQualityVerificationResult } from '../MeasuredOptimizationService'

export class OptimStreamProcessUnconfirmedError extends Error {}
export type OptimStreamVerificationRequest = Omit<OutputQualityVerificationRequest, 'signal' | 'onProgress' | 'approvedFinalist'> & {
  approvedFinalist: NonNullable<OutputQualityVerificationRequest['approvedFinalist']>
  protocolVersion: 1
  operation: 'verify-output'
  measurementVersion: number
  ffmpegPath: string
  ffprobePath: string
}
export type OptimStreamVerificationReceipt = {
  protocolVersion: 1
  operation: 'verify-output'
} & ({ report: OutputQualityVerificationResult } | {
  error: { kind: 'verification-failed' | 'quality-regression' | 'cancelled'; message: string }
})
export function runOptimStreamVerification(executable: string, request: OptimStreamVerificationRequest,
  options?: { signal?: AbortSignal; onProgress?: (phase: string) => void }): Promise<OptimStreamVerificationReceipt>

import type { CachedMeasurement, MeasuredCandidate, MeasuredCandidateSample, OptimizationQualityProfile } from '../MeasuredOptimizationPolicy'
import type { MeasurementSourcePreparation } from '../MeasuredOptimizationService'
import type { OptimizationStoppingDecision } from '../OptimizationStoppingDecision'
import type { IndependentValidationPlan } from '../OptimizationFinalistValidation.mjs'

export interface OptimStreamReviewRequest {
  protocolVersion: 1
  sourcePath: string
  expectedSourceSha256: string
  reviewDirectory: string
  reviewResume?: { checkpoint: CachedMeasurement; scope: string; commands: Array<[string, string]> }
  measurementVersion: number
  searchVersion: number
  expectedCapabilityFingerprint: string
  expectedMeasurementFingerprint: string
  samplePositions: number[]
  sampleDurationSeconds: number
  targetCodec: 'hevc' | 'av1'
  encoderPolicy: 'automatic' | 'hardware' | 'software'
  gpuId?: string
  qualityProfile: OptimizationQualityProfile
  grainPolicy: 'preserve' | 'remove'
  outputContainer: 'mkv' | 'mp4'
  videoRateCeiling: number
  ffmpegPath: string
  ffprobePath: string
}
export interface OptimStreamReviewReport {
  searchVersion: number
  decision: string
  partial: boolean
  catalogueCoverage: { total: number; resolved: number; stopping: OptimizationStoppingDecision }
  finalistValidation?: { status: string; plan: IndependentValidationPlan }
  validatedWinner?: MeasuredCandidate
  grainRankingBasis: NonNullable<MeasuredCandidate['searchSummary']>['grainRankingBasis']
}
export function runOptimStreamReview(executable: string, request: OptimStreamReviewRequest, requestDirectory: string, callbacks: {
  signal?: AbortSignal
  onProgress?: (phase: string) => Promise<void> | void
  onSourcePrepared: (preparation: MeasurementSourcePreparation) => Promise<void>
  onMeasuredSample: (sample: MeasuredCandidateSample) => Promise<string | void>
  onMeasuredCandidates: (candidates: MeasuredCandidate[], complete: boolean) => Promise<void>
  validateSample: (filePath: string, signal?: AbortSignal) => Promise<string[]>
}): Promise<{ report: OptimStreamReviewReport; candidates: MeasuredCandidate[] }>

export interface OptimStreamFilesystemIdentity {
  kind: 'filesystem-v1'
  key: string
  bytes: string
  filesystem: Record<'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs', string>
}
export function runOptimStreamSourceIdentity(executable: string, sourcePath: string,
  options?: { expectedSourceKey?: string; signal?: AbortSignal }): Promise<OptimStreamFilesystemIdentity>
