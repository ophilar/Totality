import type { BigIntStats } from 'node:fs'

export function sameOptimStreamSourceStat(a: BigIntStats, b: BigIntStats): boolean
export function optimStreamSourceIdentity(sourcePath: string, fileStat: BigIntStats): { sha256: string; bytes: string }
export function optimStreamMeasurementKey(scope: readonly unknown[]): string
export function optimStreamCommandFingerprint(command: readonly string[]): string
export function optimStreamObservationMatches(fingerprint: unknown, command: readonly string[]): boolean

import type { CandidateEncodingParameters } from '../MeasuredOptimizationPolicy'
export function candidateDeviceKey(candidate: Pick<CandidateEncodingParameters, 'encoder' | 'gpuId'>): string
export function candidateFamilyKey(candidate: Omit<CandidateEncodingParameters, 'quality'>): string
export function candidateEncodingKey(candidate: CandidateEncodingParameters): string
