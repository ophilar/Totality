import { readFile, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { hashFileIdentity, sameHashFileStat, sparseFileFingerprint } from '../src/main/services/utils/FileHash.mjs'

const args = process.argv.slice(2)
if (args.length !== 1) throw new Error('Usage: node scripts/file-hash-benchmark.mjs <manifest.json>')
const input = JSON.parse(await readFile(args[0], 'utf8'))
if (!input || typeof input.source !== 'string' || !path.isAbsolute(input.source) ||
    !Number.isSafeInteger(input.trials) || input.trials < 1)
  throw new Error('Benchmark requires an absolute local source and explicit positive trial count')
const execute = promisify(execFile)
// Experimental historical baseline only (pre-056fd5f stream reader).
// Never used for production identity, and verify both read paths agree.
async function historicalStreamHash() {
  const started = performance.now()
  const before = await stat(input.source, { bigint: true })
  const hash = createHash('sha256')
  let bytes = 0n
  for await (const chunk of createReadStream(input.source)) {
    hash.update(chunk)
    bytes += BigInt(chunk.length)
  }
  if (bytes !== before.size || !sameHashFileStat(before, await stat(input.source, { bigint: true })))
    throw new Error('Historical benchmark source changed during hashing')
  return { sha256: hash.digest('hex'), bytes: String(bytes), wallMs: performance.now() - started }
}
if (input.compareHistoricalStream && (input.fsverityExecutable || input.ntfsLockedHash || input.apfsEvidenceExecutable))
  throw new Error('Historical stream comparison requires exact ordinary reads without native probes')
// The platform probes are diagnostic only. The exact read below is unchanged.
let ntfsCandidate
async function nativeEvidence(locked = false) {
  let binary, args
  if (process.platform === 'win32' && input.ntfsEvidence) {
    const root = process.env.SystemRoot
    if (!root || !path.isAbsolute(root)) return { kind: 'ntfs', status: 'unavailable' }
    binary = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = fileURLToPath(new URL('./file-hash-ntfs-evidence.ps1', import.meta.url))
    args = ['-NoProfile', '-NonInteractive', '-File', script, '-Source', input.source]
    if (locked) {
      args.push('-LockedHash')
      if (ntfsCandidate) args.push('-Prior', Buffer.from(JSON.stringify(ntfsCandidate)).toString('base64'))
    }
  } else return undefined
  const kind = 'ntfs'
  const started = performance.now()
  try {
    const { stdout } = await execute(binary, args, { windowsHide: true, timeout: locked ? input.ntfsLockedHashTimeoutMs : 15000, maxBuffer: 16384 })
    const result = JSON.parse(stdout)
    if (!['observed', 'unavailable'].includes(result.status)) throw new Error('Invalid native evidence')
    return { kind, ...result, wallMs: performance.now() - started }
  } catch (error) {
    return { kind, status: 'unavailable', diagnostic: error.message, wallMs: performance.now() - started }
  }
}

if (input.ntfsLockedHash && (!input.ntfsEvidence || !Number.isSafeInteger(input.ntfsLockedHashTimeoutMs) ||
    input.ntfsLockedHashTimeoutMs <= 0 || input.ntfsLockedHashTimeoutMs > 30 * 60 * 1000))
  throw new Error('Locked NTFS qualification requires ntfsEvidence and an explicit timeout up to 30 minutes')
let priorReceipt = input.priorReceiptFile ? JSON.parse(await readFile(input.priorReceiptFile, 'utf8')).receipt : undefined
const results = []
for (let trial = 0; trial < input.trials; trial++) {
  const locked = input.ntfsLockedHash ? await nativeEvidence(true) : undefined
  const nativeBefore = input.ntfsLockedHash ? undefined : await nativeEvidence()
  // Alternate order to avoid systematically favoring one reader with warm cache.
  let historical = input.compareHistoricalStream && trial % 2 === 0 ? await historicalStreamHash() : undefined
  const started = performance.now()
  const exact = await hashFileIdentity(input.source, { fsverityExecutable: input.fsverityExecutable, priorReceipt, apfsEvidenceExecutable: input.apfsEvidenceExecutable })
  const exactWallMs = performance.now() - started
  if (input.compareHistoricalStream) {
    historical ??= await historicalStreamHash()
    if (historical.sha256 !== exact.sha256 || historical.bytes !== exact.bytes)
      throw new Error('Historical stream and descriptor-bound SHA-256 disagree')
  }
  const first = results[0]?.exact
  if (first && (first.sha256 !== exact.sha256 || first.bytes !== exact.bytes)) throw new Error('Benchmark source changed between trials')
  priorReceipt = exact.receipt
  if (locked?.status === 'observed') {
    const native = locked.lockedHash
    if (native.Sha256 !== exact.sha256 || native.Bytes !== exact.bytes)
      throw new Error('NTFS candidate digest disagrees with independent SHA-256')
    ntfsCandidate = native.CandidateReceipt ? { evidence: native.After, sha256: exact.sha256 } : undefined
  } else ntfsCandidate = undefined
  let sparse
  if (input.ranges) {
    const began = performance.now()
    sparse = { ...(await sparseFileFingerprint(input.source, input.ranges)), wallMs: performance.now() - began }
  }
  const nativeAfter = input.ntfsLockedHash ? undefined : await nativeEvidence()
  results.push({ trial, exact, exactWallMs,
    ...(historical ? { historicalStream: historical, readOrder: trial % 2 === 0 ? 'stream-first' : 'descriptor-first' } : {}),
    ...(sparse ? { sparse } : {}), ...(nativeBefore ? { nativeBefore, nativeAfter } : {}), ...(locked ? { ntfsLockedQualification: locked } : {}) })
}
console.log(JSON.stringify({ platform: process.platform, source: input.source, results,
  ...(priorReceipt ? { receipt: priorReceipt } : {}) }, null, 2))
