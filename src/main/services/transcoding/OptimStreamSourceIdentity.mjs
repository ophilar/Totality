import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { hashFileIdentity, fileStatIdentity, sameHashFileStat } from '../utils/FileHash.mjs'

export { sha256File, sameHashFileStat as sameOptimStreamSourceStat } from '../utils/FileHash.mjs'

/** Content identity for exact measurement reuse; stat only guards the read. */
export async function hashOptimStreamSourceIdentity(sourcePath, expectedStat, signal) {
  const { sha256, bytes } = await hashFileIdentity(sourcePath, { expected: expectedStat, signal })
  return { sha256, bytes }
}

/** Local identity uses the existing stable-file stat contract, without reading
 * video bytes. Its tagged metadata digest is a cache key, not a content hash.
 * The cache is local to this host; copying a file requires fresh measurement
 * or an explicitly requested content identity. */
export async function resolveOptimStreamSourceIdentity(sourcePath, {
  expectedStat,
  expectedSha256,
  expectedSourceKey,
  sessionIdentity,
  identityMode = 'filesystem',
  signal,
} = {}) {
  signal?.throwIfAborted()
  const actual = await lstat(sourcePath, { bigint: true })
  if (!sameHashFileStat(expectedStat ?? actual, actual))
    throw new Error('Source changed before identity resolution')
  const filesystem = fileStatIdentity(actual)
  // Production cannot silently fall back to reading the video. Research
  // may explicitly request a content digest.
  const contentRequired = identityMode === 'content'
  if (!contentRequired && actual.ino <= 0n) throw new Error('Filesystem does not provide a usable local file identifier')
  if (!contentRequired && expectedSha256 !== undefined) throw new Error('Content digests are restricted to research')
  const key = createHash('sha256').update(JSON.stringify(['optimstream-local-source-v1', process.platform, hostname(), filesystem])).digest('hex')
  const local = { kind: 'filesystem-v1', key, bytes: filesystem.size, filesystem }
  if (sessionIdentity?.kind === 'filesystem-v1' && (contentRequired || sessionIdentity.key !== key))
    throw new Error('Source identity changed between measurements')
  const identity = sessionIdentity ?? (contentRequired
    ? await hashOptimStreamSourceIdentity(sourcePath, actual, signal) : local)
  if (expectedSourceKey !== undefined && (identity.kind !== 'filesystem-v1' || identity.key !== expectedSourceKey))
    throw new Error('Source filesystem identity mismatch')
  if (expectedSha256 !== undefined && identity.sha256 !== expectedSha256)
    throw new Error(`Source SHA-256 mismatch: expected ${expectedSha256}, measured ${identity.sha256}`)
  signal?.throwIfAborted()
  if (!sameHashFileStat(actual, await lstat(sourcePath, { bigint: true })))
    throw new Error('Source changed during identity resolution')
  return identity
}

/** Existing internal cache slots require a 64-hex identifier. Preserve content
 * keys for explicit SHA-256 operations; local keys have a separate namespace. */
export function optimStreamSourceKey(identity) {
  return identity?.kind === 'filesystem-v1' ? identity.key : identity?.sha256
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
