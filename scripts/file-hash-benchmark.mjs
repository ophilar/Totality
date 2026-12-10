import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { hashFileIdentity, sparseFileFingerprint } from '../src/main/services/utils/FileHash.mjs'

const args = process.argv.slice(2)
if (args.length !== 1) throw new Error('Usage: node scripts/file-hash-benchmark.mjs <manifest.json>')
const input = JSON.parse(await readFile(args[0], 'utf8'))
if (!input || typeof input.source !== 'string' || !path.isAbsolute(input.source) ||
    !Number.isSafeInteger(input.trials) || input.trials < 1)
  throw new Error('Benchmark requires an absolute local source and explicit positive trial count')
let priorReceipt = input.priorReceiptFile ? JSON.parse(await readFile(input.priorReceiptFile, 'utf8')).receipt : undefined
const results = []
for (let trial = 0; trial < input.trials; trial++) {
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
  results.push({ trial, exact, exactWallMs, ...(sparse ? { sparse } : {}) })
}
console.log(JSON.stringify({ platform: process.platform, source: input.source, results,
  ...(priorReceipt ? { receipt: priorReceipt } : {}) }, null, 2))
