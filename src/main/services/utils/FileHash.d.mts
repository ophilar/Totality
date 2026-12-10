import type { BigIntStats } from 'node:fs'

export type VerityHashReceipt = { kind: 'linux-fs-verity-v1'; verityDigest: string; bytes: string; sha256: string }
export function sameHashFileStat(a: BigIntStats, b: BigIntStats): boolean
export function hashFileIdentity(filePath: string, options?: {
  expected?: BigIntStats; signal?: AbortSignal; fsverityExecutable?: string; priorReceipt?: VerityHashReceipt
}): Promise<{ sha256: string; bytes: string; method: 'verified-reuse' | 'full-sha256'; receipt?: VerityHashReceipt }>
export function sha256File(filePath: string, signal?: AbortSignal): Promise<string>
export function sparseFileFingerprint(filePath: string, ranges: readonly { offset: number; length: number }[], signal?: AbortSignal):
  Promise<{ kind: 'sparse-hint-v1'; digest: string; sampledBytes: number; bytes: string }>
