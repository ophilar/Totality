import type { BigIntStats } from 'node:fs'

export function sameOptimStreamSourceStat(a: BigIntStats, b: BigIntStats): boolean
export { sha256File } from '../utils/FileHash.mjs'
export function hashOptimStreamSourceIdentity(sourcePath: string, expected?: BigIntStats, signal?: AbortSignal): Promise<{ sha256: string; bytes: string }>
export type OptimStreamSourceIdentity =
  | { sha256: string; bytes: string }
  | { kind: 'filesystem-v1'; key: string; bytes: string; filesystem: Record<'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs', string> }
export function resolveOptimStreamSourceIdentity(sourcePath: string, options?: {
  expectedStat?: BigIntStats; expectedSha256?: string; expectedSourceKey?: string; sessionIdentity?: OptimStreamSourceIdentity;
  identityMode?: 'filesystem' | 'content'; signal?: AbortSignal
}): Promise<OptimStreamSourceIdentity>
export function optimStreamSourceKey(identity: OptimStreamSourceIdentity): string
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
