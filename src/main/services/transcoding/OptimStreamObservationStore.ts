import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { MeasuredCandidate } from '../MeasuredOptimizationPolicy'
import { parseMeasuredEncoderControl } from './OptimizationEncoderPolicy'

/** The durable observation deliberately has no source/sample path.  Paths are
 * run-local implementation details and must never become a cache identity. */
export type CachedOptimStreamCandidate = Omit<MeasuredCandidate, 'samplePaths'>

export interface OptimStreamObservation {
  candidate: CachedOptimStreamCandidate
  /** Wall time of the positive probe, for diagnostics only. */
  probeWallMs: number
  /** Measurement identity of the actual FFmpeg command, independent of the search catalogue. */
  commandFingerprint?: string
}

export interface OptimStreamObservationStoreOptions {
  /** Per identity bound.  A bounded file is preferable to an unbounded history. */
  maxEntries?: number
  maxBytes?: number
}

export const OPTIM_STREAM_OBSERVATION_STORE_VERSION = 1

interface PersistedObservationFile {
  version: typeof OPTIM_STREAM_OBSERVATION_STORE_VERSION
  identity: string
  observations: OptimStreamObservation[]
}

const DEFAULT_MAX_ENTRIES = 256
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const SHA256 = /^[a-f0-9]{64}$/

const isFiniteNonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isFinitePositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
const isString = (value: unknown): value is string => typeof value === 'string'

function identityPath(directory: string, identity: string): string {
  return path.join(directory, `observations-${identity}.json`)
}

function assertIdentity(identity: string): void {
  if (!SHA256.test(identity)) throw new Error('OptimStream observation identity must be a lowercase SHA-256 digest')
}

function candidateKey(candidate: CachedOptimStreamCandidate): string {
  return JSON.stringify([
    candidate.encoder, candidate.gpuId ?? null, candidate.preset, candidate.quality,
    candidate.measuredRateControlMode ?? null, candidate.measuredBitDepth ?? null,
    candidate.measuredEncoderControl ?? null,
  ])
}

function validMetricBasis(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object') return false
  const basis = value as Record<string, unknown>
  return isString(basis.model) && isString(basis.domain) && isFinitePositive(basis.vmafMaximum) &&
    isString(basis.qualityContract)
}

function validateCandidate(value: unknown): value is CachedOptimStreamCandidate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  // Reject rather than silently persisting a path accidentally added by a caller.
  if ('samplePaths' in candidate || Object.keys(candidate).some(key => /(?:^|)(?:source|sample).*path/i.test(key))) return false
  if (!isString(candidate.encoder) || !candidate.encoder ||
      (candidate.gpuId !== undefined && !isString(candidate.gpuId)) ||
      !isString(candidate.preset) || !candidate.preset || !Number.isFinite(candidate.quality) ||
      !isFinitePositive(candidate.outputBytes) || !isFinitePositive(candidate.sampledDurationSeconds) ||
      !isFiniteNonnegative(candidate.vmafMean) || candidate.vmafMean > 100 ||
      !isFiniteNonnegative(candidate.vmafP5) || candidate.vmafP5 > 100 ||
      !isFiniteNonnegative(candidate.cambiMean) || !validMetricBasis(candidate.metricBasis)) return false
  if (candidate.measuredBitDepth !== undefined && candidate.measuredBitDepth !== 8 && candidate.measuredBitDepth !== 10) return false
  if (candidate.measuredRateControlMode !== undefined && candidate.measuredRateControlMode !== 'nvenc-hevc-constqp') return false
  if (candidate.measuredEncoderControl !== undefined) {
    if (!isString(candidate.measuredEncoderControl) || candidate.measuredRateControlMode !== undefined) return false
    try { parseMeasuredEncoderControl(candidate.measuredEncoderControl, candidate.encoder) } catch { return false }
  }
  if (candidate.encodingDurationMs !== undefined && !isFiniteNonnegative(candidate.encodingDurationMs)) return false
  if (candidate.sourceSelfVmaf !== undefined && (!isFiniteNonnegative(candidate.sourceSelfVmaf) || candidate.sourceSelfVmaf > 100)) return false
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
  }
  return true
}

function validateObservation(value: unknown): value is OptimStreamObservation {
  if (!value || typeof value !== 'object') return false
  const observation = value as Record<string, unknown>
  return validateCandidate(observation.candidate) && isFinitePositive(observation.probeWallMs) &&
    (observation.commandFingerprint === undefined || isString(observation.commandFingerprint) && SHA256.test(observation.commandFingerprint))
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

export function createOptimStreamObservationStore(directory: string, options: OptimStreamObservationStoreOptions = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || !Number.isInteger(maxBytes) || maxBytes < 1024) throw new Error('Invalid OptimStream observation cache bounds')

  const read = async (identity: string): Promise<OptimStreamObservation[]> => {
    assertIdentity(identity)
    try {
      const raw = JSON.parse(await readFile(identityPath(directory, identity), 'utf8'))
      const observations = decode(raw, identity)
      if (!observations) return []
      return trimToBounds(identity, observations, maxEntries, maxBytes)
    } catch {
      // A truncated or hand-edited cache is a recoverable miss, never a failed run.
      return []
    }
  }

  const write = async (identity: string, input: readonly OptimStreamObservation[]): Promise<OptimStreamObservation[]> => {
    assertIdentity(identity)
    const observations = input.filter(validateObservation)
    if (observations.length !== input.length) throw new Error('Invalid OptimStream observation')
    const bounded = trimToBounds(identity, observations, maxEntries, maxBytes)
    const file: PersistedObservationFile = { version: OPTIM_STREAM_OBSERVATION_STORE_VERSION, identity, observations }
    file.observations = bounded
    const bytes = encode(file)
    if (bytes.byteLength > maxBytes) throw new Error('OptimStream observation cache entry exceeds its byte bound')
    await mkdir(directory, { recursive: true })
    const target = identityPath(directory, identity)
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, bytes, { flag: 'wx' })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
    return observations
  }

  const upsert = async (identity: string, observation: OptimStreamObservation): Promise<OptimStreamObservation[]> => {
    if (!validateObservation(observation)) throw new Error('Invalid OptimStream observation')
    const existing = await read(identity)
    const key = candidateKey(observation.candidate)
    const next = [...existing.filter(item => candidateKey(item.candidate) !== key), observation]
    return write(identity, next)
  }

  return { read, write, upsert }
}

