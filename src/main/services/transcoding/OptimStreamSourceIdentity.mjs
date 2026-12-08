import { createHash } from 'node:crypto'
import path from 'node:path'

const sourceStatFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']

function requireSourceStat(stat) {
  if (!stat?.isFile?.() || sourceStatFields.some(field => typeof stat[field] !== 'bigint')) {
    throw new Error('OptimStream source identity requires a regular file with nanosecond stat evidence')
  }
}

export function sameOptimStreamSourceStat(a, b) {
  requireSourceStat(a)
  return b?.isFile?.() === true && sourceStatFields.every(field => a[field] === b[field])
}

export function optimStreamSourceIdentity(sourcePath, fileStat) {
  requireSourceStat(fileStat)
  const absolute = path.resolve(sourcePath)
  const normalized = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const identity = [normalized, ...sourceStatFields.map(field => String(fileStat[field]))]
  return { sha256: createHash('sha256').update(JSON.stringify(identity)).digest('hex'), bytes: String(fileStat.size) }
}

// Search order and other available candidates are not measurement inputs.
export const optimStreamMeasurementKey = scope =>
  createHash('sha256').update(JSON.stringify(['optimstream-measurement-v2', ...scope])).digest('hex')

/** Canonical exact observation scope for desktop and standalone measurement.
 * The actual candidate command is checked separately on every reuse. */
export const optimStreamMeasurementScope = ({ sourceSha256, measurementVersion, capabilityFingerprint, measurementFingerprint,
  metricBasis, windows, outputExtension, grainPolicy, referenceFilter }) =>
  optimStreamMeasurementKey([sourceSha256, measurementVersion, capabilityFingerprint, measurementFingerprint,
    metricBasis, windows, outputExtension, ...(grainPolicy === 'remove' ? [grainPolicy, referenceFilter] : [])])

export const optimStreamCommandFingerprint = command =>
  createHash('sha256').update(JSON.stringify(command)).digest('hex')

export const optimStreamObservationMatches = (fingerprint, command) =>
  typeof fingerprint === 'string' && fingerprint === optimStreamCommandFingerprint(command)

/** Stable persisted candidate identity, shared by live search and offline replay.
 * Preserve the existing tuple order and omission rules for observation caches. */
const candidateDevice = candidate => [candidate.encoder, candidate.gpuId ?? null]
const candidateControls = candidate => [
  ...(candidate.measuredRateControlMode ? [candidate.measuredRateControlMode] : []),
  ...(candidate.measuredBitDepth === undefined ? [] : [candidate.measuredBitDepth]),
  ...(candidate.measuredEncoderControl ? [candidate.measuredEncoderControl] : []),
]

export const candidateDeviceKey = candidate => JSON.stringify(candidateDevice(candidate))
export const candidateFamilyKey = candidate => JSON.stringify([...candidateDevice(candidate), candidate.preset, ...candidateControls(candidate)])
export const candidateEncodingKey = candidate => JSON.stringify([...candidateDevice(candidate), candidate.preset, candidate.quality, ...candidateControls(candidate)])
