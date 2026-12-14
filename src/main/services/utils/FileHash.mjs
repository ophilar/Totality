import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

// Reuse one bounded read buffer. A 1 MiB chunk reduced warm-cache
// read-loop overhead without the larger allocation of a 4 MiB chunk.
const readBytes = 1024 * 1024
const execute = promisify(execFile)
const identityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
const sha256Pattern = /^[a-f0-9]{64}$/
const verityPattern = /^(?:sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128})$/

function requireRegularStat(value) {
  if (!value?.isFile?.() || identityFields.some(field => typeof value[field] !== 'bigint'))
    throw new Error('File identity requires a regular file with nanosecond stat evidence')
}

/** Serialize the same identity fields used by the stable-file guard. */
export function fileStatIdentity(value) {
  requireRegularStat(value)
  return Object.fromEntries(identityFields.map(field => [field, String(value[field])]))
}

export function sameHashFileStat(a, b) {
  requireRegularStat(a)
  return b?.isFile?.() === true && identityFields.every(field => a[field] === b[field])
}

async function withStableFile(filePath, expected, signal, action) {
  signal?.throwIfAborted()
  const before = await stat(filePath, { bigint: true })
  if (!sameHashFileStat(expected ?? before, before)) throw new Error('Source changed before content hashing')
  const handle = await open(filePath, 'r')
  try {
    if (!sameHashFileStat(before, await handle.stat({ bigint: true })))
      throw new Error('Source changed before content hashing')
    const value = await action(handle, before)
    signal?.throwIfAborted()
    if (!sameHashFileStat(before, await handle.stat({ bigint: true })) ||
        !sameHashFileStat(before, await stat(filePath, { bigint: true })))
      throw new Error('Source changed during content hashing')
    return value
  } finally {
    await handle.close()
  }
}

async function readExactHash(handle, size, signal) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(readBytes)
  let bytes = 0n
  for (;;) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    if (!bytesRead) break
    bytes += BigInt(bytesRead)
    hash.update(buffer.subarray(0, bytesRead))
  }
  signal?.throwIfAborted()
  if (bytes !== size) throw new Error('Source changed during content hashing')
  return hash.digest('hex')
}

/** Optional Linux proof, bound to the open file descriptor. The caller
 * explicitly supplies a trusted fsverity-utils executable. Never enable
 * verity, mutate a source, or trust filesystem notification heuristics. */
async function measureVerity(handle, executable, signal) {
  if (process.platform !== 'linux' || !executable) return undefined
  if (!path.isAbsolute(executable)) throw new Error('fsverity executable must be an absolute path')
  const target = '/proc/' + process.pid + '/fd/' + handle.fd
  try {
    const { stdout } = await execute(executable, ['measure', target], {
      signal, timeout: 5000, maxBuffer: 4096, encoding: 'utf8',
    })
    const line = stdout.trim()
    const separator = line.indexOf(' ')
    const digest = line.slice(0, separator)
    if (verityPattern.test(digest) && line.slice(separator).trim() === target) return digest
  } catch {
    signal?.throwIfAborted()
    // A missing utility, unsupported filesystem, permission failure, or
    // ordinary mutable file always takes the exact read path.
  }
  return undefined
}

/** macOS diagnostic evidence from the same open descriptor. The probe is a
 * trusted, direct native helper, not a general command executor. */
async function measureApfs(handle, executable, signal) {
  if (process.platform !== 'darwin' || !executable) return undefined
  if (!path.isAbsolute(executable)) throw new Error('APFS evidence executable must be an absolute trusted path')
  signal?.throwIfAborted()
  const started = performance.now()
  const raw = await new Promise((resolve, reject) => {
    const child = spawn(executable, ['--inherited-fd'], {
      stdio: ['ignore', 'pipe', 'ignore', handle.fd],
      signal, timeout: 5000, killSignal: 'SIGKILL',
    })
    const output = []
    let bytes = 0
    let failure = false
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 4096) { failure = true; child.kill('SIGKILL') }
      else output.push(chunk)
    })
    child.on('error', () => { failure = true })
    child.once('close', code => {
      if (signal?.aborted) reject(signal.reason)
      else resolve(!failure && code === 0 ? Buffer.concat(output).toString('utf8') : undefined)
    })
  })
  const unavailable = { kind: 'apfs', status: 'unavailable', wallMs: performance.now() - started }
  if (!raw) return unavailable
  let parsed
  try { parsed = JSON.parse(raw) } catch { return unavailable }
  const e = parsed?.evidence
  if (parsed?.status !== 'observed' || !e ||
      !['device', 'inode', 'bytes', 'birthSeconds', 'birthNanoseconds'].every(key => typeof e[key] === 'string' && /^\d+$/.test(e[key])) ||
      !Number.isSafeInteger(e.generation) || e.generation <= 0 || e.generation > 0xffffffff) return unavailable
  return { kind: 'apfs', status: 'observed', evidence: e, wallMs: performance.now() - started }
}

/** Authoritative SHA-256, with optional explicitly trusted local fs-verity
 * receipt reuse. A receipt is derived only from a full read of a protected
 * file. It is not an externally supplied checksum or a cache key itself.
 * The caller owns persistence and trust of its own prior receipts. */
export async function hashFileIdentity(filePath, { expected, signal, fsverityExecutable, priorReceipt, apfsEvidenceExecutable } = {}) {
  return withStableFile(filePath, expected, signal, async (handle, before) => {
    const bytes = String(before.size)
    const apfsBefore = await measureApfs(handle, apfsEvidenceExecutable, signal)
    const verityDigest = await measureVerity(handle, fsverityExecutable, signal)
    const validReceipt = verityDigest !== undefined && priorReceipt?.kind === 'linux-fs-verity-v1' &&
      priorReceipt.verityDigest === verityDigest && priorReceipt.bytes === bytes && sha256Pattern.test(priorReceipt.sha256)
    const sha256 = validReceipt ? priorReceipt.sha256 : await readExactHash(handle, before.size, signal)
    // A proof must survive the read. No metadata-based bypass on mutable files.
    const proof = verityDigest && verityDigest === await measureVerity(handle, fsverityExecutable, signal)
    if (validReceipt && !proof) throw new Error('Native file evidence changed during digest reuse')
    const receipt = proof ? { kind: 'linux-fs-verity-v1', verityDigest, bytes, sha256 } : undefined
    const apfsAfter = await measureApfs(handle, apfsEvidenceExecutable, signal)
    let nativeEvidence
    if (apfsBefore && apfsAfter) {
      const sameDescriptorGeneration = apfsBefore.status === 'observed' && apfsAfter.status === 'observed' &&
        apfsBefore.evidence.bytes === bytes && JSON.stringify(apfsBefore.evidence) === JSON.stringify(apfsAfter.evidence)
      if (apfsBefore.status === 'observed' && apfsAfter.status === 'observed' && !sameDescriptorGeneration)
        throw new Error('Source changed during content hashing')
      nativeEvidence = { before: apfsBefore, after: apfsAfter, sameDescriptorGeneration }
    }
    return { sha256, bytes, method: validReceipt ? 'verified-reuse' : 'full-sha256',
      ...(receipt ? { receipt } : {}), ...(nativeEvidence ? { nativeEvidence } : {}) }
  })
}

export async function sha256File(filePath, signal) {
  return (await hashFileIdentity(filePath, { signal })).sha256
}

/** Explicit sparse candidate hint, never accepted as exact identity.
 * Ranges are selected by the caller's experiment, not by hidden defaults. */
export async function sparseFileFingerprint(filePath, ranges, signal) {
  if (!Array.isArray(ranges) || !ranges.length) throw new Error('Sparse fingerprint requires explicit ranges')
  return withStableFile(filePath, undefined, signal, async (handle, before) => {
    const hash = createHash('sha256').update('totality-sparse-hint-v1\0').update(String(before.size))
    let end = 0
    let sampledBytes = 0
    const buffer = Buffer.allocUnsafe(readBytes)
    for (const range of ranges) {
      const { offset, length } = range
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length <= 0 || offset < end ||
          !Number.isSafeInteger(offset + length) || BigInt(offset + length) > before.size ||
          !Number.isSafeInteger(sampledBytes + length))
        throw new Error('Sparse fingerprint requires ordered non-overlapping in-file ranges')
      hash.update('\0' + offset + ':' + length + '\0')
      end = offset + length
      sampledBytes += length
      let position = offset
      while (position < end) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position)
        if (!bytesRead) throw new Error('Source changed during sparse fingerprinting')
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
    }
    return { kind: 'sparse-hint-v1', digest: hash.digest('hex'), sampledBytes, bytes: String(before.size) }
  })
}
