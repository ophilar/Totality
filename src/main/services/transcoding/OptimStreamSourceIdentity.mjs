import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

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

export async function sha256File(filePath, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

/** Content identity for exact measurement reuse; stat only guards the read. */
export async function hashOptimStreamSourceIdentity(sourcePath, expected, signal) {
  const before = await stat(sourcePath, { bigint: true })
  if (!sameOptimStreamSourceStat(expected ?? before, before)) throw new Error('Source changed before content hashing')
  const sha256 = await sha256File(sourcePath, signal)
  if (!sameOptimStreamSourceStat(before, await stat(sourcePath, { bigint: true }))) throw new Error('Source changed during content hashing')
  return { sha256, bytes: String(before.size) }
}

// Search order and other available candidates are not measurement inputs.
export const optimStreamMeasurementKey = scope =>
  createHash('sha256').update(JSON.stringify(['optimstream-measurement-v3-content', ...scope])).digest('hex')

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
