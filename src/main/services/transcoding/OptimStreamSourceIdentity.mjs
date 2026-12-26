import { createHash } from 'node:crypto'
import { hashFileIdentity } from '../utils/FileHash.mjs'

export { sha256File, sameHashFileStat as sameOptimStreamSourceStat } from '../utils/FileHash.mjs'

/** Content identity for exact measurement reuse; stat only guards the read. */
export async function hashOptimStreamSourceIdentity(sourcePath, expectedStat, signal) {
  const { sha256, bytes } = await hashFileIdentity(sourcePath, { expected: expectedStat, signal })
  return { sha256, bytes }
}

/** Resolve one source identity for a measurement operation.
 * A comparison session supplies the already verified identity to every arm;
 * a fresh operation hashes once and validates any caller-supplied digest.
 * Keeping this contract here prevents callers from accidentally treating an
 * expected digest as evidence or implementing a second cache authority. */
export async function resolveOptimStreamSourceIdentity(sourcePath, {
  expectedStat,
  expectedSha256,
  sessionIdentity,
  signal,
} = {}) {
  const identity = sessionIdentity ?? await hashOptimStreamSourceIdentity(sourcePath, expectedStat, signal)
  if (expectedSha256 !== undefined && identity.sha256 !== expectedSha256) {
    throw new Error(`Source SHA-256 mismatch: expected ${expectedSha256}, measured ${identity.sha256}`)
  }
  return identity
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
