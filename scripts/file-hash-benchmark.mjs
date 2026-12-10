import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { hashFileIdentity, sparseFileFingerprint } from '../src/main/services/utils/FileHash.mjs'

const args = process.argv.slice(2)
if (args.length !== 1) throw new Error('Usage: node scripts/file-hash-benchmark.mjs <manifest.json>')
const input = JSON.parse(await readFile(args[0], 'utf8'))
if (!input || typeof input.source !== 'string' || !path.isAbsolute(input.source) ||
    !Number.isSafeInteger(input.trials) || input.trials < 1)
  throw new Error('Benchmark requires an absolute local source and explicit positive trial count')
const execute = promisify(execFile)
async function ntfsEvidence() {
  if (!input.ntfsEvidence || process.platform !== 'win32') return undefined
  const root = process.env.SystemRoot
  if (!root || !path.isAbsolute(root)) return { status: 'unavailable' }
  const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = fileURLToPath(new URL('./file-hash-ntfs-evidence.ps1', import.meta.url))
  const started = performance.now()
  try {
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-File', script, '-Source', input.source],
      { windowsHide: true, timeout: 15000, maxBuffer: 16384 })
    const result = JSON.parse(stdout)
    if (!['observed', 'unavailable'].includes(result.status)) throw new Error('Invalid native evidence')
    return { ...result, wallMs: performance.now() - started }
  } catch (error) {
    return { status: 'unavailable', diagnostic: error.message, wallMs: performance.now() - started }
  }
}

let priorReceipt = input.priorReceiptFile ? JSON.parse(await readFile(input.priorReceiptFile, 'utf8')).receipt : undefined
const results = []
for (let trial = 0; trial < input.trials; trial++) {
  const ntfsBefore = await ntfsEvidence()
  const started = performance.now()
  const exact = await hashFileIdentity(input.source, { fsverityExecutable: input.fsverityExecutable, priorReceipt })
  const exactWallMs = performance.now() - started
  const first = results[0]?.exact
  if (first && (first.sha256 !== exact.sha256 || first.bytes !== exact.bytes)) throw new Error('Benchmark source changed between trials')
  priorReceipt = exact.receipt
  let sparse
  if (input.ranges) {
    const began = performance.now()
    sparse = { ...(await sparseFileFingerprint(input.source, input.ranges)), wallMs: performance.now() - began }
  }
  const ntfsAfter = await ntfsEvidence()
  results.push({ trial, exact, exactWallMs, ...(sparse ? { sparse } : {}), ...(ntfsBefore ? { ntfsBefore, ntfsAfter } : {}) })
}
console.log(JSON.stringify({ platform: process.platform, source: input.source, results,
  ...(priorReceipt ? { receipt: priorReceipt } : {}) }, null, 2))
