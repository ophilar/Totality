import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { APP_CONFIG } from '@main/config'
import { MEASUREMENT_VERSION, OPTIMIZATION_SEARCH_VERSION, SHOW_PREFLIGHT_SETTING_PREFIX } from '../MeasuredOptimizationPolicy'
import type { DatabaseServiceInterface } from '../../database/DatabaseInterface'
import { calibrationCodecStages } from './OptimizationCodecPolicy'
const HASH_DIRECTORY = /^[a-f0-9]{64}$/

/** Only account for ordinary files and directories. Never traverse symbolic links. */
async function directoryBytes(directory: string): Promise<number> {
  let bytes = 0
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name)
    if (entry.isDirectory()) bytes += await directoryBytes(filePath)
    else if (entry.isFile()) bytes += (await fs.stat(filePath)).size
  }
  return bytes
}

/** Derive the sole review-owned sample directory. */
export function transientReviewSampleDirectory(root: string, preflightId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(preflightId) || preflightId.toLowerCase() === 'cache') throw new Error('Invalid preflight sample directory')
  return path.resolve(root, preflightId)
}

/** Ordinary, exact child of the existing sample workspace; absence is distinct
 * from invalid ownership. Never follow a symbolic review directory. */
export async function hasOwnedReviewSampleDirectory(root: string, directory: string): Promise<boolean> {
  const ordinary = async (file: string) => {
    try {
      if (!(await fs.lstat(file)).isDirectory()) throw new Error('Review sample workspace is not an ordinary owned directory')
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  if (!await ordinary(root) || !await ordinary(directory)) return false
  if (path.relative(await fs.realpath(root), await fs.realpath(directory)) !== path.basename(directory))
    throw new Error('Review sample workspace is not an ordinary owned directory')
  return true
}

/** Durable mark before native deletion, exact CAS completion after absence.
 * The DB owner verifies pending queue and background ownership atomically. */
export async function discardOwnedReviewSamples(
  db: Pick<DatabaseServiceInterface, 'prepareOptimizationReviewDiscard' | 'compareAndSetOptimizationReview'>,
  root: string, preflightId: string, expected: string,
): Promise<void> {
  const directory = transientReviewSampleDirectory(root, preflightId)
  const key = `${SHOW_PREFLIGHT_SETTING_PREFIX}${preflightId}`
  const pending = db.prepareOptimizationReviewDiscard(key, expected)
  if (await hasOwnedReviewSampleDirectory(root, directory))
    await fs.rm(directory, { recursive: true, force: true })
  if (await hasOwnedReviewSampleDirectory(root, directory))
    throw new Error('Review sample directory remains after discard')
  db.compareAndSetOptimizationReview({ key, expected: pending, value: null })
}

/** Calibration representatives are always remeasured after interruption. */
export async function pruneAbandonedCalibrationSamples(root: string, isBusy: () => boolean): Promise<{ removed: number; reclaimedBytes: number }> {
  const result = { removed: 0, reclaimedBytes: 0 }
  if (isBusy()) return result
  let entries: import('node:fs').Dirent[]
  try {
    if (!(await fs.lstat(root)).isDirectory()) throw new Error('Optimization sample root is not an ordinary directory')
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    throw error
  }
  const stages = new Set<string>(calibrationCodecStages(true).map(stage => stage.stage))
  for (const entry of entries) {
    if (isBusy()) break
    const identity = /^calibration_task_\d+_[a-z0-9]+_([a-z0-9-]+)_\d+$/.exec(entry.name)
    if (!entry.isDirectory() || !identity || !stages.has(identity[1])) continue
    const directory = path.join(root, entry.name)
    const bytes = await directoryBytes(directory)
    if (isBusy()) break
    await fs.rm(directory, { recursive: true, force: true })
    result.removed++
    result.reclaimedBytes += bytes
  }
  return result
}

/** Collect cache ownership from durable reviews, resumable checkpoints and queued jobs. */
export function collectProtectedSampleKeys(
  root: string,
  reviews: Readonly<Record<string, string>>,
  checkpoints: Readonly<Record<string, string>>,
  queuedSamples: readonly string[],
): Set<string> {
  const protectedKeys = new Set<string>()
  const retainPath = (samplePath: string) => {
    const relative = path.relative(root, path.resolve(samplePath))
    if (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) {
      const key = relative.split(path.sep)[0]
      if (HASH_DIRECTORY.test(key)) protectedKeys.add(key)
    }
  }
  type Owner = { samplePaths?: string[]; sourceAnalysis?: { optimizationMeasurement?: { cacheKey?: string } } }
  const retainOwner = (owner: Owner) => {
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) throw new Error('Unrecognized sample owner; sample-cache eviction deferred')
    const key = owner.sourceAnalysis?.optimizationMeasurement?.cacheKey
    if (key !== undefined) {
      if (typeof key !== 'string' || !HASH_DIRECTORY.test(key)) throw new Error('Invalid sample owner cache key; sample-cache eviction deferred')
      protectedKeys.add(key)
    }
    if (owner.samplePaths !== undefined && (!Array.isArray(owner.samplePaths) || owner.samplePaths.some(sample => typeof sample !== 'string'))) {
      throw new Error('Invalid sample owner paths; sample-cache eviction deferred')
    }
    for (const sample of owner.samplePaths ?? []) retainPath(sample)
  }
  for (const raw of Object.values(reviews)) {
    const review = JSON.parse(raw) as { result?: { episodes?: Owner[] } }
    if (!Array.isArray(review?.result?.episodes)) throw new Error('Unrecognized stored review; sample-cache eviction deferred')
    for (const episode of review.result.episodes) retainOwner(episode)
  }
  for (const raw of Object.values(checkpoints)) {
    const checkpoint = JSON.parse(raw) as { version?: number; plan?: Owner }
    if (checkpoint?.version !== 1 || !checkpoint.plan) throw new Error('Unrecognized preflight checkpoint; sample-cache eviction deferred')
    retainOwner(checkpoint.plan)
  }
  for (const sample of queuedSamples) retainPath(sample)
  return protectedKeys
}

export interface MeasuredSampleRetentionOptions {
  root: string
  records: Readonly<Record<string, string>>
  protectedKeys: ReadonlySet<string>
  settingPrefix: string
  deleteRecord: (settingKey: string) => Promise<void>
  isActive?: (key: string) => boolean
  force?: boolean
  now?: number
  maxBytes?: number
}

/**
 * Cache-only retention. Never delete source media, user files, current incomplete
 * measurements, or samples referenced by a saved review/checkpoint/queued task.
 * Unowned measurements from older incompatible policies cannot be reused.
 */
export async function pruneMeasuredSampleCache(options: MeasuredSampleRetentionOptions): Promise<{ removed: number; reclaimedBytes: number }> {
  const { root, records, protectedKeys, settingPrefix, deleteRecord } = options
  const now = options.now ?? Date.now()
  const policy = APP_CONFIG.transcoding.measuredSampleCache
  const maxBytes = options.maxBytes ?? policy.maxBytes
  if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('Invalid measured-sample cache capacity')
  let entries: import('node:fs').Dirent[]
  try {
    if (!(await fs.lstat(path.dirname(root))).isDirectory() || !(await fs.lstat(root)).isDirectory()) throw new Error('Optimization sample cache root is not an ordinary directory')
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { removed: 0, reclaimedBytes: 0 }
    throw error
  }
  const candidates: Array<{ key: string; directory: string; bytes: number; mtimeMs: number; orphan: boolean; obsolete: boolean }> = []
  let totalBytes = 0
  for (const entry of entries) {
    // The cache owns only hash-named real directories; everything else is ignored.
    if (!entry.isDirectory() || !HASH_DIRECTORY.test(entry.name)) continue
    const directory = path.join(root, entry.name)
    const [metadata, bytes] = await Promise.all([fs.stat(directory), directoryBytes(directory)])
    totalBytes += bytes
    const recordKey = `${settingPrefix}${entry.name}`
    const raw = records[recordKey]
    let complete = false
    let obsolete = false
    if (raw) {
      try {
        const record = JSON.parse(raw) as { cacheKey?: string; complete?: boolean; version?: number; searchVersion?: number }
        complete = record.cacheKey === entry.name && record.complete === true
        obsolete = record.cacheKey === entry.name && typeof record.version === 'number' && Number.isInteger(record.version) &&
          typeof record.searchVersion === 'number' && Number.isInteger(record.searchVersion) &&
          record.version <= MEASUREMENT_VERSION && record.searchVersion <= OPTIMIZATION_SEARCH_VERSION &&
          (record.version < MEASUREMENT_VERSION || record.searchVersion < OPTIMIZATION_SEARCH_VERSION)
      } catch {
        // Unparseable records are preserved until explicitly invalidated.
      }
    }
    const orphan = raw === undefined
    if ((orphan || complete || obsolete) && !protectedKeys.has(entry.name)) {
      candidates.push({ key: entry.name, directory, bytes, mtimeMs: metadata.mtimeMs, orphan, obsolete })
    }
  }
  candidates.sort((left, right) => left.mtimeMs - right.mtimeMs)
  let removed = 0
  let reclaimedBytes = 0
  for (const candidate of candidates) {
    const ageMs = now - candidate.mtimeMs
    const expired = ageMs >= policy.maxAgeMs
    const overBudget = totalBytes > maxBytes && ageMs >= policy.minEvictionAgeMs
    if (!options.force && !candidate.obsolete && !expired && !(candidate.orphan && ageMs >= policy.minEvictionAgeMs) && !overBudget) continue
    if (options.isActive?.(candidate.key)) continue
    if (!candidate.orphan) await deleteRecord(`${settingPrefix}${candidate.key}`)
    await fs.rm(candidate.directory, { recursive: true, force: true })
    totalBytes -= candidate.bytes
    reclaimedBytes += candidate.bytes
    removed++
  }
  return { removed, reclaimedBytes }
}
