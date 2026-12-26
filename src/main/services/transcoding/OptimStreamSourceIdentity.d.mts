import type { BigIntStats } from 'node:fs'

export function sameOptimStreamSourceStat(a: BigIntStats, b: BigIntStats): boolean
export { sha256File } from '../utils/FileHash.mjs'
export function hashOptimStreamSourceIdentity(sourcePath: string, expected?: BigIntStats, signal?: AbortSignal): Promise<{ sha256: string; bytes: string }>
/** Legacy content identity for protocol 1/research only. Local identity is obtained from the installed OptimStream executable. */
export function resolveOptimStreamSourceIdentity(sourcePath: string, options?: {
  expectedStat?: BigIntStats; expectedSha256?: string; sessionIdentity?: { sha256: string; bytes: string }; signal?: AbortSignal
}): Promise<{ sha256: string; bytes: string }>
export function optimStreamMeasurementKey(scope: readonly unknown[]): string
export function optimStreamMeasurementScope(scope: {
  sourceSha256: string; measurementVersion: number; capabilityFingerprint: string; measurementFingerprint: string
  metricBasis?: import('../OptimizationMetricBasis').OptimizationMetricBasis
  windows: readonly import('../MeasuredOptimizationService').SampleWindow[]; outputExtension: string
  grainPolicy: import('./GrainPolicy').GrainPolicy; referenceFilter?: string
}): string
export function optimStreamCommandFingerprint(command: readonly string[]): string
export function optimStreamObservationMatches(fingerprint: unknown, command: readonly string[]): boolean

import type { CandidateEncodingParameters } from '../MeasuredOptimizationPolicy'
export function candidateDeviceKey(candidate: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId'>): string
export function candidateFamilyKey(candidate: Omit<CandidateEncodingParameters, 'quality'>): string
export function candidateEncodingKey(candidate: CandidateEncodingParameters): string
