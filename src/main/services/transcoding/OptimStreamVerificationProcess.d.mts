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

/** The opaque selection receipt is returned to the producer unchanged. */
export type OptimStreamSelectionReceipt = Readonly<Record<string, unknown> & {
  version: 1
  sourceKey: string
  candidateKey: string
  qualification: 'audited-staging-recommendation' | 'calibrated-full-file-recommendation'
}>
export interface OptimStreamDiscoveryRequest {
  protocolVersion: 2
  sourcePath: string
  expectedSourceKey?: string
  targetCodec?: 'hevc' | 'av1'
  encoderPolicy?: 'automatic' | 'hardware' | 'software'
  gpuId?: string
  qualityProfile?: 'transparent' | 'balanced' | 'maximum_savings'
  grainPolicy?: 'preserve' | 'remove'
  outputContainer?: 'mkv' | 'mp4'
  ffmpegPath?: string
  ffprobePath?: string
  timeoutSeconds?: number
}
export interface OptimStreamSelectedExecutionRequest {
  protocolVersion: 2
  operation: 'encode-selection'
  sourcePath: string
  outputPath: string
  expectedSourceKey: string
  selection: OptimStreamSelectionReceipt
  ffmpegPath?: string
  ffprobePath?: string
}
export interface OptimStreamCapabilitiesRequest {
  protocolVersion: 2
  operation: 'capabilities'
  refreshCapabilities?: boolean
  ffmpegPath?: string
  ffprobePath?: string
}
export type OptimStreamProtocol2Error = {
  protocolVersion: 2
  operation: 'request' | 'discover' | 'encode-selection' | 'capabilities'
  error: { kind: 'invalid-request' | 'request-failed' | 'verification-failed' | 'quality-regression' | 'cancelled' | 'termination-unconfirmed'; message: string }
  report?: never
}
export type OptimStreamDiscoveryReport = Record<string, unknown> & {
  sourceIdentity: { kind: 'filesystem-v1'; key: string; bytes: string }
  sourceBytes: number
  decision: string
  recommendations: Array<Record<string, unknown> & { candidateKey: string; qualification: string; selectionReceipt?: OptimStreamSelectionReceipt }>
  selectionReceipts?: OptimStreamSelectionReceipt[]
}
export type OptimStreamSelectedExecutionReport = Record<string, unknown> & {
  sourceIdentity: OptimStreamDiscoveryReport['sourceIdentity']
  encoding?: ({ status: 'verified-output'; output: string; outputBytes: number; bytesSaved: number } |
    { status: 'not-qualified' | 'encoding-incomplete' | 'verification-incomplete' | 'no-verified-output'; reason?: string })
}
export interface OptimStreamCapabilitiesReport {
  fingerprint: string
  detectedAt: string
  deviceEncoders: Record<string, string[]>
}
type Protocol2Result<Report> = { protocolVersion: 2; operation?: 'encode-selection' | 'capabilities'; report: Report; error?: never } | OptimStreamProtocol2Error
type Protocol2Options = { signal?: AbortSignal; onProgress?: (phase: string) => void | Promise<void> }
export function runOptimStreamDiscovery(executable: string, request: OptimStreamDiscoveryRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamDiscoveryReport>>
export function runOptimStreamSelectedExecution(executable: string, request: OptimStreamSelectedExecutionRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamSelectedExecutionReport>>
export function runOptimStreamCapabilities(executable: string, request: OptimStreamCapabilitiesRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamCapabilitiesReport>>
