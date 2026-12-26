import { createHash } from 'node:crypto'
import { access as fsAccess, mkdir, readFile, readdir } from 'node:fs/promises'
import Database from 'better-sqlite3'
import { configuredOptimStreamDataDirectory } from './OptimStreamDataDirectory.mjs'
import path from 'node:path'

import { candidateEncodingKey, type CandidateEncodingParameters, type MeasuredCandidate } from '../MeasuredOptimizationPolicy'
import type { OptimStreamSizeLowerBound, OptimStreamTransferObservation } from '../OptimStreamObjective'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import { parseMeasuredEncoderControl } from './OptimizationEncoderPolicy'
import { hasValidMeasuredCandidateMetrics, isOptimizationMetricBasis, sameOptimizationMetricContract, type OptimizationMetricBasis, VMAF_SCORE_MAXIMUM } from '../OptimizationMetricBasis'
import { optimStreamCommandFingerprint, optimStreamObservationMatches } from './OptimStreamSourceIdentity.mjs'
import { canonicalTotalityDataDirectory } from './EncoderCapabilitySnapshotStore'

/** The durable observation deliberately has no source/sample path.  Paths are
 * run-local implementation details and must never become a cache identity. */
export type CachedOptimStreamCandidate = Omit<MeasuredCandidate, 'samplePaths'>

export interface OptimStreamWarmSource {
  sourceSha256: string
  compatibility: string
  // The source's available video bytes per second, after retaining other streams.
  maximumVideoRate: number
}

export function optimStreamWarmSource(sourceSha256: string | undefined, video: NonNullable<FileAnalysisResult['video']>,
  context: readonly unknown[], maximumVideoRate: number | undefined): OptimStreamWarmSource | undefined {
  if (!sourceSha256 || !SHA256.test(sourceSha256) || !isFinitePositive(maximumVideoRate)) return undefined
  const { codec, bitDepth, width, height, frameRate, colorSpace, colorTransfer, colorPrimaries, colorRange } = video
  return { sourceSha256, compatibility: createHash('sha256')
    .update(JSON.stringify([context, codec, bitDepth, width, height, frameRate, colorSpace, colorTransfer, colorPrimaries, colorRange]))
    .digest('hex'), maximumVideoRate }
}

export interface OptimStreamObservation {
  candidate: CachedOptimStreamCandidate
  /** Wall time of the positive probe, for diagnostics only. */
  probeWallMs: number
  /** Elapsed dispatch cost including admission and source preparation; absent in older rows. */
  dispatchWallMs?: number
  /** Absent for historical isolated observations. Throughput times are not isolated costs. */
  timingMode?: 'isolated' | 'parallel-devices' | 'desktop-review'
  /** Measurement identity of the actual FFmpeg command, independent of the search catalogue. */
  commandFingerprint?: string
  warmSource?: OptimStreamWarmSource
}

export interface OptimStreamObservationStoreOptions {
  /** Explicit per-identity retention bounds. By default retain all distinct observations. */
  maxEntries?: number
  maxBytes?: number
}

export const OPTIM_STREAM_OBSERVATION_STORE_VERSION = 1

interface PersistedObservationFile {
  version: typeof OPTIM_STREAM_OBSERVATION_STORE_VERSION
  identity: string
  observations: OptimStreamObservation[]
}

const DEFAULT_WARM_START_LIMIT = 256
type StoredSizeRejection = {
  source: OptimStreamWarmSource
  bound: OptimStreamSizeLowerBound
  commandFingerprint?: string
  timingMode: NonNullable<OptimStreamObservation['timingMode']>
}
const MAX_OBSERVATION_BYTES = 5 * 1024 * 1024
const SHA256 = /^[a-f0-9]{64}$/

const isFiniteNonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isFinitePositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
const isString = (value: unknown): value is string => typeof value === 'string'

/** Keep durable observations limited to evidence needed for future ranking.
 * Raw native-noise vectors and recursive finalist reports belong to diagnostics
 * and can otherwise multiply every cached coordinate. */
function compactCandidate(measured: MeasuredCandidate): Omit<MeasuredCandidate, 'samplePaths' | 'finalistValidation'> {
  const { samplePaths: _samplePaths, finalistValidation: _finalistValidation, grainDiagnostics, ...candidate } = measured
  if (!grainDiagnostics) return candidate
  const compactGrainDiagnostics = grainDiagnostics.map(window => {
    if (window.source.status !== 'measured' || !('structural' in window)) return window
    return {
      sampleIndex: window.sampleIndex,
      source: {
        status: 'measured' as const,
        sourceRemoved: window.source.sourceRemoved,
        ...(window.source.signalledFrames === undefined ? {} : { signalledFrames: window.source.signalledFrames }),
      },
      structural: window.structural,
      ...(window.synthesis ? { synthesis: window.synthesis } : {}),
      acceptanceEvaluated: false as const,
    }
  })
  return { ...candidate, grainDiagnostics: compactGrainDiagnostics }
}

function identityPath(directory: string, identity: string): string {
  return path.join(directory, `observations-${identity}.json`)
}

function assertIdentity(identity: string): void {
  if (!SHA256.test(identity)) throw new Error('OptimStream observation identity must be a lowercase SHA-256 digest')
}

/** A censored size receipt must prove a finite lower bound above its source's video-rate ceiling. */
function censoredSizeRateRatio(source: OptimStreamWarmSource, bound: OptimStreamSizeLowerBound): number {
  assertIdentity(source.sourceSha256)
  assertIdentity(source.compatibility)
  const ratio = bound.prefixOutputBytes / bound.plannedSampleDurationSeconds / source.maximumVideoRate
  if (!isFinitePositive(source.maximumVideoRate) || !isFinitePositive(bound.plannedSampleDurationSeconds) ||
      !Number.isSafeInteger(bound.prefixOutputBytes) || !Number.isFinite(ratio) || ratio <= 1) {
    throw new Error('Invalid OptimStream censored size receipt')
  }
  return ratio
}

type IndexedSizeRejection = { identity: string; candidate_key: string; timing_mode: string; compatibility: string; source_sha256: string; source_rate: number; payload: string }

function validateCensoredSizeReceipt(value: StoredSizeRejection): number {
  if (!value || !value.source || !value.bound ||
      !isString(value.source.sourceSha256) || !isString(value.source.compatibility) ||
      !['isolated', 'parallel-devices', 'desktop-review'].includes(value.timingMode) ||
      (value.commandFingerprint !== undefined && !SHA256.test(value.commandFingerprint))) {
    throw new Error('Invalid OptimStream censored size receipt')
  }
  return censoredSizeRateRatio(value.source, value.bound)
}

/** Query indexes are projections of the payload, not independent evidence. */
function decodeIndexedSizeRejection(row: IndexedSizeRejection) {
  assertIdentity(row.identity)
  const value = JSON.parse(row.payload) as StoredSizeRejection
  const ratio = validateCensoredSizeReceipt(value)
  if (row.candidate_key !== candidateEncodingKey(value.bound) ||
      row.timing_mode !== value.timingMode || row.compatibility !== value.source.compatibility ||
      row.source_sha256 !== value.source.sourceSha256 || row.source_rate !== value.source.maximumVideoRate) {
    throw new Error('Indexed OptimStream censored size receipt differs from its payload')
  }
  return { value, ratio }
}

function validateCandidate(value: unknown): value is CachedOptimStreamCandidate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  // Reject rather than silently persisting a path accidentally added by a caller.
  if ('samplePaths' in candidate || Object.keys(candidate).some(key => /(?:^|)(?:source|sample).*path/i.test(key))) return false
  if (!isString(candidate.encoder) || !candidate.encoder ||
      (candidate.gpuId !== undefined && !isString(candidate.gpuId)) ||
      !isString(candidate.preset) || !candidate.preset || !Number.isFinite(candidate.quality) ||
      !hasValidMeasuredCandidateMetrics(candidate) || (candidate.metricBasis !== undefined && !isOptimizationMetricBasis(candidate.metricBasis))) return false
  if (candidate.measuredBitDepth !== undefined && candidate.measuredBitDepth !== 8 && candidate.measuredBitDepth !== 10) return false
  if (candidate.measuredRateControlMode !== undefined && candidate.measuredRateControlMode !== 'nvenc-hevc-constqp') return false
  if (candidate.measuredEncoderControl !== undefined) {
    if (!isString(candidate.measuredEncoderControl) || candidate.measuredRateControlMode !== undefined) return false
    try { parseMeasuredEncoderControl(candidate.measuredEncoderControl, candidate.encoder) } catch { return false }
  }
  if (candidate.encodingDurationMs !== undefined && !isFiniteNonnegative(candidate.encodingDurationMs)) return false
  if (candidate.sourceSelfVmaf !== undefined && (!isFiniteNonnegative(candidate.sourceSelfVmaf) || candidate.sourceSelfVmaf > VMAF_SCORE_MAXIMUM)) return false
  if (candidate.sourceCambiMean !== undefined && !isFiniteNonnegative(candidate.sourceCambiMean)) return false
  if (candidate.playbackBlockers !== undefined && (!Array.isArray(candidate.playbackBlockers) || candidate.playbackBlockers.length !== 0)) return false
  if (candidate.qualityRejectedReason !== undefined || candidate.incompleteMeasurement !== false) return false
  if (candidate.sampleResponseFingerprint !== undefined && !isString(candidate.sampleResponseFingerprint)) return false
  if (candidate.searchSummary !== undefined) {
    const summary = candidate.searchSummary as Record<string, unknown>
    const measuredCount = summary?.measuredCount
    const maximumCandidates = summary?.maximumCandidates
    if (!summary || !Number.isInteger(measuredCount) || (measuredCount as number) < 0 ||
        !Number.isInteger(maximumCandidates) || (maximumCandidates as number) < 0 || typeof summary.budgetReached !== 'boolean') return false
    const { catalogueSize, resolvedCount } = summary
    if (catalogueSize !== undefined && (typeof catalogueSize !== 'number' || !Number.isInteger(catalogueSize) || catalogueSize < 0)) return false
    if (resolvedCount !== undefined && (typeof resolvedCount !== 'number' || !Number.isInteger(resolvedCount) || resolvedCount < 0 ||
        (typeof catalogueSize === 'number' && resolvedCount > catalogueSize))) return false
  }
  return true
}

function validateObservation(value: unknown): value is OptimStreamObservation {
  if (!value || typeof value !== 'object') return false
  const observation = value as Record<string, unknown>
  const source = observation.warmSource as Partial<OptimStreamWarmSource> | undefined
  if (source !== undefined && (!source || !isString(source.sourceSha256) || !SHA256.test(source.sourceSha256) ||
      !isString(source.compatibility) || !SHA256.test(source.compatibility) || !isFinitePositive(source.maximumVideoRate))) return false
  return validateCandidate(observation.candidate) && isFinitePositive(observation.probeWallMs) &&
    (observation.dispatchWallMs === undefined || isFinitePositive(observation.dispatchWallMs) && observation.dispatchWallMs >= observation.probeWallMs) &&
    (observation.timingMode === undefined || observation.timingMode === 'isolated' || observation.timingMode === 'parallel-devices' || observation.timingMode === 'desktop-review') &&
    (observation.commandFingerprint === undefined || isString(observation.commandFingerprint) && SHA256.test(observation.commandFingerprint))
}

/** Identify the old metric schema without fabricating missing color/range
 * provenance. The temporary values are solely for classification; the
 * original payload is archived verbatim and never returned as a measurement. */
function lacksLegacyColorRangeEvidence(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const row = value as OptimStreamObservation
  const basis = row.candidate?.metricBasis
  if (!basis || typeof basis !== 'object' ||
      (basis.colorEvidence !== undefined && basis.rangeEvidence !== undefined)) return false
  return validateObservation({ ...row, candidate: { ...row.candidate, metricBasis: {
    ...basis, colorEvidence: basis.colorEvidence ?? 'ambiguous', rangeEvidence: basis.rangeEvidence ?? 'unknown',
  } } })
}

/** The same coordinate can have different commands and timing contexts. */
function observationKey(item: OptimStreamObservation): string {
  return JSON.stringify([candidateEncodingKey(item.candidate), item.commandFingerprint ?? null, item.timingMode ?? 'isolated'])
}

function encode(file: PersistedObservationFile): Buffer {
  return Buffer.from(JSON.stringify(file) + '\n', 'utf8')
}

function trimToBounds(identity: string, input: readonly OptimStreamObservation[], maxEntries: number, maxBytes: number): OptimStreamObservation[] {
  const observations = [...input].slice(-maxEntries)
  while (observations.length && encode({ version: OPTIM_STREAM_OBSERVATION_STORE_VERSION, identity, observations }).byteLength > maxBytes) observations.shift()
  return observations
}

function decode(value: unknown, identity: string): OptimStreamObservation[] | undefined {
  if (!value || typeof value !== 'object') return undefined
  const file = value as Partial<PersistedObservationFile>
  if (file.version !== OPTIM_STREAM_OBSERVATION_STORE_VERSION || file.identity !== identity || !Array.isArray(file.observations)) return undefined
  const observations = file.observations.filter(validateObservation)
  return observations.length === file.observations.length ? observations : undefined
}

/** Use the normal OS application-data directory for all production profiles.
 * The explicit directory constructor remains useful for isolated unit tests. */
export function createCanonicalOptimStreamObservationStore(profileDirectory: string) {
  const directory = configuredOptimStreamDataDirectory()
  // Moving an explicit root is a verified local operation, not an automatic
  // import from unrelated sibling profiles.
  return directory ? createOptimStreamObservationStore(directory)
    : createOptimStreamObservationStore(canonicalTotalityDataDirectory(), {}, profileDirectory)
}

export function createOptimStreamObservationStore(directory: string, options: OptimStreamObservationStoreOptions = {},
  legacyProfileDirectory?: string) {
  const maxEntries = options.maxEntries ?? Infinity
  const maxBytes = options.maxBytes ?? Infinity
  const bounded = options.maxEntries !== undefined || options.maxBytes !== undefined
  if ((options.maxEntries !== undefined && (!Number.isSafeInteger(maxEntries) || maxEntries < 1)) ||
      (options.maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1024))) throw new Error('Invalid OptimStream observation cache bounds')

  // Import legacy profile databases once, preserving their original files.
  // Only explicit active-profile and sibling Totality profile directories are
  // considered; never recursively scan arbitrary user folders.
  const importProfiles = async (db: Database.Database) => {
    if (legacyProfileDirectory === undefined) return
    const parent = path.dirname(directory)
    const entries = await readdir(parent, { withFileTypes: true })
    const candidates = new Set([legacyProfileDirectory, ...entries.filter(entry => entry.isDirectory() &&
      /^totality(?:[-_.].+)?$/i.test(entry.name)).map(entry => path.join(parent, entry.name))])
    db.exec(`CREATE TABLE IF NOT EXISTS imported_observation_profiles (filename TEXT PRIMARY KEY)`)
    for (const candidate of candidates) {
      const normalizeDirectory = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
      if (normalizeDirectory(candidate) === normalizeDirectory(directory)) continue
      const filename = path.join(candidate, 'optimstream-observations.sqlite3')
      if (db.prepare('SELECT 1 FROM imported_observation_profiles WHERE filename = ?').get(filename)) continue
      let previous: Database.Database
      try {
        await fsAccess(filename)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      previous = new Database(filename, { readonly: true, fileMustExist: true })
      try {
        const tables = new Set(previous.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
        db.transaction(() => {
          if (db.prepare('SELECT 1 FROM imported_observation_profiles WHERE filename = ?').get(filename)) return
          if (tables.has('observations')) {
            const rows = previous.prepare<[], { identity: string; candidate_key: string; payload: string }>(
              'SELECT identity,candidate_key,payload FROM observations ORDER BY seq').all()
            const insert = db.prepare('INSERT OR IGNORE INTO observations (identity,candidate_key,payload) VALUES (?,?,?)')
            const archive = db.prepare('INSERT INTO archived_observations (identity,candidate_key,payload,reason) VALUES (?,?,?,?)')
            for (const row of rows) {
              assertIdentity(row.identity)
              const value: unknown = JSON.parse(row.payload)
              if (validateObservation(value)) insert.run(row.identity, observationKey(value), row.payload)
              else if (lacksLegacyColorRangeEvidence(value)) archive.run(row.identity,row.candidate_key,row.payload,'legacy-missing-color-range-evidence')
              else throw new Error('Invalid historical OptimStream observation in ' + filename)
            }
          }
          if (tables.has('archived_observations')) {
            const rows = previous.prepare<[], { identity: string; candidate_key: string; payload: string; reason: string }>(
              'SELECT identity,candidate_key,payload,reason FROM archived_observations').all()
            const archive = db.prepare('INSERT INTO archived_observations (identity,candidate_key,payload,reason) VALUES (?,?,?,?)')
            for (const row of rows) archive.run(row.identity,row.candidate_key,row.payload,row.reason)
          }
          if (tables.has('size_rejections')) {
            const rows = previous.prepare<[], IndexedSizeRejection>(
              'SELECT identity,candidate_key,timing_mode,compatibility,source_sha256,source_rate,payload FROM size_rejections').all()
            const insert = db.prepare('INSERT OR IGNORE INTO size_rejections VALUES (?,?,?,?,?,?,?)')
            for (const row of rows) {
              decodeIndexedSizeRejection(row)
              insert.run(row.identity,row.candidate_key,row.timing_mode,row.compatibility,row.source_sha256,row.source_rate,row.payload)
            }
          }
          db.prepare('INSERT INTO imported_observation_profiles VALUES (?)').run(filename)
        }).immediate()
      } finally { previous.close() }
    }
  }
  let imported = false
  const withDatabase = async <T>(run: (db: Database.Database) => T): Promise<T> => {
    await mkdir(directory, { recursive: true })
    const db = new Database(path.join(directory, 'optimstream-observations.sqlite3'), { timeout: 1000 })
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS observations (
        seq INTEGER PRIMARY KEY,
        identity TEXT NOT NULL,
        candidate_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE (identity, candidate_key)
      );
      CREATE INDEX IF NOT EXISTS observations_by_identity ON observations (identity, seq);
      CREATE INDEX IF NOT EXISTS observations_warm_compatibility ON observations
        (json_extract(payload, '$.warmSource.compatibility'), seq);
      CREATE TABLE IF NOT EXISTS size_rejections (
        identity TEXT NOT NULL, candidate_key TEXT NOT NULL, timing_mode TEXT NOT NULL,
        compatibility TEXT NOT NULL, source_sha256 TEXT NOT NULL, source_rate REAL NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY(identity, candidate_key, timing_mode)
      );
      CREATE INDEX IF NOT EXISTS size_rejections_compatibility ON size_rejections(compatibility, source_rate);`)
      // Schema migration is atomic. Archive only the recognized older
      // metric schema, byte-for-byte in the same database; malformed evidence
      // still fails explicitly. Archived rows never enter exact or transfer
      // searches, and migration cannot be retried partially.
      if (Number(db.pragma('user_version', { simple: true })) < 2) db.transaction(() => {
        const version = Number(db.pragma('user_version', { simple: true }))
        if (version >= 2) return
        db.exec(`CREATE TABLE IF NOT EXISTS archived_observations (
          original_seq INTEGER PRIMARY KEY, identity TEXT NOT NULL,
          candidate_key TEXT NOT NULL, payload TEXT NOT NULL, reason TEXT NOT NULL
        )`)
        const rows = db.prepare<[], { seq: number; identity: string; candidate_key: string; payload: string }>(
          'SELECT seq, identity, candidate_key, payload FROM observations ORDER BY seq').all()
        const archive = db.prepare('INSERT INTO archived_observations VALUES (?, ?, ?, ?, ?)')
        const remove = db.prepare('DELETE FROM observations WHERE seq = ?')
        const update = db.prepare('UPDATE observations SET candidate_key = ? WHERE seq = ?')
        let archived = 0
        for (const row of rows) {
          const observation: unknown = JSON.parse(row.payload)
          if (!validateObservation(observation)) {
            if (!lacksLegacyColorRangeEvidence(observation)) throw new Error('Invalid stored OptimStream observation')
            archive.run(row.seq, row.identity, row.candidate_key, row.payload, 'legacy-missing-color-range-evidence')
            remove.run(row.seq)
            archived++
          } else if (version === 0) {
            update.run(observationKey(observation), row.seq)
          }
        }
        db.pragma('user_version = 2')
        return archived
      }).immediate()
      if (!imported) {
        await importProfiles(db)
        imported = true
      }
      return run(db)
    } finally {
      db.close()
    }
  }

  const select = (db: Database.Database, identity: string): OptimStreamObservation[] => {
    const rows = db.prepare<[string], { payload: string }>(
      'SELECT payload FROM observations WHERE identity = ? ORDER BY seq',
    ).all(identity)
    return rows.map(row => {
      const observation: unknown = JSON.parse(row.payload)
      if (!validateObservation(observation)) throw new Error('Invalid stored OptimStream observation')
      return observation
    })
  }

  const readPrevious = async (identity: string): Promise<OptimStreamObservation[]> => {
    try {
      const decoded = decode(JSON.parse(await readFile(identityPath(directory, identity), 'utf8')), identity)
      if (!decoded) throw new Error('Invalid OptimStream observation content')
      return decoded
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Could not load existing OptimStream observations', { cause: error })
    }
  }

  const merge = (db: Database.Database, identity: string, initial: readonly OptimStreamObservation[],
    updates: readonly OptimStreamObservation[]): void => db.transaction(() => {
    // Migration and writes use the same transaction. A competing process may
    // have already imported this identity; never replace its current evidence.
    const exists = hasStoredIdentity(db, identity)
    const insert = db.prepare('INSERT INTO observations (identity, candidate_key, payload) VALUES (?, ?, ?)')
    const remove = db.prepare('DELETE FROM observations WHERE identity = ? AND candidate_key = ?')
    for (const item of [...(exists ? [] : initial), ...updates]) {
      if (!validateObservation(item) || !trimToBounds(identity, [item], 1, Math.min(maxBytes, MAX_OBSERVATION_BYTES)).length) {
        throw new Error('Invalid or oversized OptimStream observation')
      }
      const key = observationKey(item)
      remove.run(identity, key)
      insert.run(identity, key, JSON.stringify(item))
    }
    if (bounded) {
      const current = select(db, identity)
      const retained = new Set(trimToBounds(identity, current, maxEntries, maxBytes).map(observationKey))
      for (const item of current) if (!retained.has(observationKey(item))) remove.run(identity, observationKey(item))
    }
  }).immediate()

  const hasStoredIdentity = (db: Database.Database, identity: string) => Boolean(db.prepare(
    'SELECT 1 FROM observations WHERE identity = ? UNION ALL SELECT 1 FROM archived_observations WHERE identity = ? LIMIT 1',
  ).get(identity, identity))

  const read = async (identity: string): Promise<OptimStreamObservation[]> => {
    assertIdentity(identity)
    const { current, stored } = await withDatabase(db => ({ current: select(db, identity), stored: hasStoredIdentity(db, identity) }))
    if (stored) return bounded ? trimToBounds(identity, current, maxEntries, maxBytes) : current
    const previous = await readPrevious(identity)
    if (!previous.length) return current
    return withDatabase(db => {
      merge(db, identity, previous, [])
      return select(db, identity)
    })
  }

  const upsertMany = async (identity: string, observations: readonly OptimStreamObservation[]): Promise<void> => {
    assertIdentity(identity)
    if (!observations.length) return
    // The normal write touches only this exact coordinate/command/timing key,
    // not the entire source's measurement history.
    const migrated = await withDatabase(db => {
      if (!hasStoredIdentity(db, identity)) return false
      merge(db, identity, [], observations)
      return true
    })
    if (!migrated) {
      const previous = await readPrevious(identity)
      await withDatabase(db => merge(db, identity, previous, observations))
    }
  }

  const upsert = (identity: string, observation: OptimStreamObservation) => upsertMany(identity, [observation])

  /** Persist only complete current measured evidence, without run-local sample paths.
   * Callers still verify source identity and own timing, scheduling and playback policy. */
  const upsertMeasured = async (identity: string, measured: MeasuredCandidate,
    evidence: Omit<OptimStreamObservation, 'candidate' | 'commandFingerprint'>,
    command: () => readonly string[]): Promise<boolean> => {
    if (measured.incompleteMeasurement !== false || measured.qualityRejectedReason ||
        measured.playbackBlockers?.length || !measured.metricBasis) return false
    const candidate = compactCandidate(measured)
    await upsert(identity, { ...evidence, candidate, commandFingerprint: optimStreamCommandFingerprint(command()) })
    return true
  }

  /** Same-source parameters survive metric/version invalidation. Old scores
   * only rank suggestions; they never become current measurements. */
  const readSameSourceWarmStarts = async (sourceSha256: string, maximumVideoRate: number): Promise<Array<{ candidateKey: string; probeWallMs: number; sameSource: true }>> => {
    assertIdentity(sourceSha256)
    if (!isFinitePositive(maximumVideoRate)) throw new Error('Invalid current video rate for OptimStream historical warm starts')
    const collect = (db: Database.Database) => {
      const tables = db.prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('observations','archived_observations')").all()
      return tables.flatMap(({ name }) => {
        const rows = db.prepare<[string], { payload: string }>(
          `SELECT payload FROM ${name} WHERE json_extract(payload, '$.warmSource.sourceSha256') = ?`).all(sourceSha256)
        return rows.map(({ payload }) => {
          const value: unknown = JSON.parse(payload)
          if (!validateObservation(value) && !lacksLegacyColorRangeEvidence(value)) throw new Error('Invalid historical OptimStream observation')
          return value as OptimStreamObservation
        })
      })
    }
    const rows = await withDatabase(collect)
    const rate = (row: OptimStreamObservation) => row.candidate.outputBytes / row.candidate.sampledDurationSeconds
    const eligible = rows.filter(row => row.candidate.gpuId !== undefined &&
      rate(row) <= Math.min(maximumVideoRate, row.warmSource!.maximumVideoRate))
      .sort((a, b) => b.candidate.vmafP5 - a.candidate.vmafP5 || b.candidate.vmafMean - a.candidate.vmafMean ||
        rate(a) - rate(b) || a.probeWallMs - b.probeWallMs)
    const seen = new Set<string>()
    return eligible.flatMap(row => {
      const candidateKey = candidateEncodingKey(row.candidate)
      if (seen.has(candidateKey)) return []
      seen.add(candidateKey)
      return [{ candidateKey, probeWallMs: row.probeWallMs, sameSource: true as const }]
    })
  }

  const readWarmStarts = (source: OptimStreamWarmSource, timingMode: NonNullable<OptimStreamObservation['timingMode']> = 'isolated') => withDatabase(db => {
    const rows = db.prepare<{ compatibility: string; sourceSha256: string; rate: number; limit: number; timingMode: string },
      { payload: string }>(`
      WITH compatible AS (
        SELECT seq, payload,
          json_extract(payload, '$.warmSource.maximumVideoRate') AS prior_rate,
          json_extract(payload, '$.candidate.outputBytes') * 1.0 /
            json_extract(payload, '$.candidate.sampledDurationSeconds') AS measured_rate
        FROM observations
        WHERE json_extract(payload, '$.warmSource.compatibility') = @compatibility
          AND json_extract(payload, '$.candidate.gpuId') IS NOT NULL
          AND coalesce(json_extract(payload, '$.timingMode'), 'isolated') = @timingMode
      )
      SELECT payload FROM compatible WHERE measured_rate <= prior_rate
      ORDER BY max(prior_rate / @rate, @rate / prior_rate),
        json_extract(payload, '$.candidate.vmafP5') DESC,
        json_extract(payload, '$.candidate.vmafMean') DESC,
        measured_rate, json_extract(payload, '$.probeWallMs'), seq DESC LIMIT @limit`)
      .all({ compatibility: source.compatibility, sourceSha256: source.sourceSha256,
        rate: source.maximumVideoRate, limit: Math.min(maxEntries, DEFAULT_WARM_START_LIMIT), timingMode })
    const ranked = rows.map(({ payload }) => {
      const value: unknown = JSON.parse(payload)
      if (!validateObservation(value) || !value.warmSource) throw new Error('Invalid stored OptimStream warm-start evidence')
      return value
    })
    const seen = new Set<string>()
    return ranked.flatMap(observation => {
      const candidateKey = candidateEncodingKey(observation.candidate)
      if (seen.has(candidateKey)) return []
      seen.add(candidateKey)
      return [{ candidateKey, probeWallMs: observation.probeWallMs }]
    })
  })

  /** Censored receipts remain distinct from scored measurements in one database. */
  const upsertSizeRejection = async (identity: string, source: OptimStreamWarmSource,
    bound: OptimStreamSizeLowerBound, timingMode: NonNullable<OptimStreamObservation['timingMode']> = 'isolated', command?: readonly string[]) => {
    assertIdentity(identity)
    const value: StoredSizeRejection = { source, bound, timingMode, ...(command ? { commandFingerprint: optimStreamCommandFingerprint(command) } : {}) }
    validateCensoredSizeReceipt(value)
    await withDatabase(db => {
      db.prepare(`INSERT INTO size_rejections (identity,candidate_key,timing_mode,compatibility,source_sha256,source_rate,payload)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(identity,candidate_key,timing_mode) DO UPDATE SET payload=excluded.payload,
        compatibility=excluded.compatibility,source_sha256=excluded.source_sha256,source_rate=excluded.source_rate`)
        .run(identity,candidateEncodingKey(bound),timingMode,source.compatibility,source.sourceSha256,source.maximumVideoRate,JSON.stringify(value))
    })
  }

  /** Exact censored evidence requires the same scope and candidate command.
   * Older receipts without a command fingerprint remain transfer evidence only. */
  const readSizeRejections = (identity: string) => {
    assertIdentity(identity)
    return withDatabase(db => db.prepare<[string], IndexedSizeRejection>(
      'SELECT identity,candidate_key,timing_mode,compatibility,source_sha256,source_rate,payload FROM size_rejections WHERE identity = ?'
    ).all(identity).flatMap(row => {
      const { value } = decodeIndexedSizeRejection(row)
      return value.commandFingerprint ? [{ bound: value.bound, commandFingerprint: value.commandFingerprint }] : []
    }))
  }

  /** Exact metrics are independent of review artifacts. Keep incompatible timing
   * out of both acquisition costs and the terminal encoding-effort objective. */
  const readExact = async (identity: string, catalogue: readonly CandidateEncodingParameters[],
    metricBasis: OptimizationMetricBasis | undefined, timingMode: NonNullable<OptimStreamObservation['timingMode']>,
    maximumOutputBytesPerSecond: number | undefined, commandFor: (point: CandidateEncodingParameters) => readonly string[],
    excluded: ReadonlySet<string> = new Set()) => {
    const byKey = new Map(catalogue.map(point => [candidateEncodingKey(point), point]))
    const seen = new Set(excluded)
    const observations = [...await read(identity)].reverse()
    const sameMode = (row: OptimStreamObservation) => (row.timingMode ?? 'isolated') === timingMode
    const measurements: Array<{ candidate: MeasuredCandidate; compatibleTiming: boolean; dispatchWallMs?: number }> = []
    for (const row of [...observations.filter(sameMode), ...observations.filter(row => !sameMode(row))]) {
      const { candidate, commandFingerprint, dispatchWallMs } = row
      const key = candidateEncodingKey(candidate)
      const point = byKey.get(key)
      if (!point || seen.has(key) || !optimStreamObservationMatches(commandFingerprint, commandFor(point)) ||
          !sameOptimizationMetricContract(metricBasis, candidate.metricBasis)) continue
      const compatibleTiming = sameMode(row)
      measurements.push({ candidate: { ...candidate, ...(compatibleTiming ? {} : { encodingDurationMs: undefined }), playbackBlockers: [] },
        compatibleTiming, ...(compatibleTiming && isFinitePositive(dispatchWallMs) ? { dispatchWallMs } : {}) })
      seen.add(key)
    }
    const sizeLowerBounds: OptimStreamSizeLowerBound[] = []
    for (const { bound, commandFingerprint } of await readSizeRejections(identity)) {
      const key = candidateEncodingKey(bound)
      const point = byKey.get(key)
      if (!point || seen.has(key) || !optimStreamObservationMatches(commandFingerprint, commandFor(point)) ||
          maximumOutputBytesPerSecond === undefined ||
          !(bound.prefixOutputBytes > maximumOutputBytesPerSecond * bound.plannedSampleDurationSeconds)) continue
      sizeLowerBounds.push(bound)
      seen.add(key)
    }
    return { measurements, sizeLowerBounds }
  }

  /** Both feasible and oversized scored evidence, excluding the current title. */
  const readTransferObservations = (source: OptimStreamWarmSource,
    timingMode: NonNullable<OptimStreamObservation['timingMode']> = 'isolated',
    currentVideoCap = source.maximumVideoRate): Promise<OptimStreamTransferObservation[]> => withDatabase(db => {
    if (!isFinitePositive(currentVideoCap)) throw new Error('Invalid current video cap for OptimStream transfer evidence')
    const rows = db.prepare<{ compatibility: string; sourceSha256: string; rate: number; limit: number; timingMode: string },
      { payload: string }>(`
      SELECT payload FROM observations
      WHERE json_extract(payload, '$.warmSource.compatibility') = @compatibility
        AND json_extract(payload, '$.warmSource.sourceSha256') <> @sourceSha256
        AND coalesce(json_extract(payload, '$.timingMode'), 'isolated') = @timingMode
      ORDER BY max(json_extract(payload, '$.warmSource.maximumVideoRate') / @rate,
        @rate / json_extract(payload, '$.warmSource.maximumVideoRate')), seq DESC LIMIT @limit`)
      .all({ compatibility: source.compatibility, sourceSha256: source.sourceSha256,
        rate: source.maximumVideoRate, limit: Math.min(maxEntries, DEFAULT_WARM_START_LIMIT), timingMode })
    const seen = new Set<string>()
    const scored: OptimStreamTransferObservation[] = rows.flatMap(({ payload }) => {
      const value: unknown = JSON.parse(payload)
      if (!validateObservation(value) || !value.warmSource) throw new Error('Invalid stored OptimStream transfer evidence')
      const { candidate, warmSource, dispatchWallMs } = value
      const key = JSON.stringify([warmSource.sourceSha256, candidateEncodingKey(candidate)])
      if (seen.has(key)) return []
      seen.add(key)
      return [{ point: candidate, sourceSha256: warmSource.sourceSha256,
        rateRatio: candidate.outputBytes / candidate.sampledDurationSeconds / warmSource.maximumVideoRate,
        sourceRateRatio: warmSource.maximumVideoRate / currentVideoCap,
        p5: candidate.vmafP5, mean: candidate.vmafMean, cambi: candidate.cambiMean,
        ...(dispatchWallMs === undefined ? {} : { probeSecondsPerSampleSecond: dispatchWallMs / 1000 / candidate.sampledDurationSeconds }) }]
    })
    const rejected = db.prepare<{ compatibility: string; sourceSha256: string; rate: number; limit: number; timingMode: string },
      IndexedSizeRejection>(`SELECT identity,candidate_key,timing_mode,compatibility,source_sha256,source_rate,payload FROM size_rejections WHERE compatibility=@compatibility
      AND source_sha256<>@sourceSha256 AND timing_mode=@timingMode
      ORDER BY max(source_rate/@rate,@rate/source_rate), identity,candidate_key LIMIT @limit`)
      .all({ compatibility: source.compatibility, sourceSha256: source.sourceSha256, rate: source.maximumVideoRate,
        limit: Math.min(maxEntries, DEFAULT_WARM_START_LIMIT), timingMode })
    for (const row of rejected) {
      const { value, ratio } = decodeIndexedSizeRejection(row)
      const { bound, source: previous } = value
      const key = JSON.stringify([previous.sourceSha256, candidateEncodingKey(bound)])
      if (seen.has(key)) continue
      seen.add(key)
      scored.push({ point: bound, sourceSha256: previous.sourceSha256, rateRatio: ratio,
        sourceRateRatio: previous.maximumVideoRate / currentVideoCap, censored: true })
    }
    return scored
  })

  const archivedObservationCount = () => withDatabase(db => db.prepare<[], { count: number }>(
    'SELECT count(*) AS count FROM archived_observations').get()!.count)

  return { read, readExact, upsert, upsertMany, upsertMeasured, readWarmStarts, readSameSourceWarmStarts, readTransferObservations, upsertSizeRejection, readSizeRejections, archivedObservationCount }
}
