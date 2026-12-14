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
