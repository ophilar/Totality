import type { BigIntStats } from 'node:fs'

export interface FilesystemIdentity {
  kind: 'filesystem-v1'
  key: string
  bytes: string
  filesystem: Record<'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs', string>
}
export function fileStatIdentity(stat: BigIntStats): FilesystemIdentity['filesystem']
export function sameHashFileStat(a: BigIntStats, b: BigIntStats): boolean
export function resolveFilesystemIdentity(sourcePath: string, options?: {
  expectedStat?: BigIntStats; expectedSourceKey?: string; signal?: AbortSignal
}): Promise<FilesystemIdentity>
