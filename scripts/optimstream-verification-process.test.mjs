import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runOptimStreamVerification, OptimStreamProcessUnconfirmedError } from '../src/main/services/transcoding/OptimStreamVerificationProcess.mjs'

const protocolVersion = 1, operation = 'verify-output'
const scores = { vmafMean: 99, vmafP5: 98, cambiMean: 1, sampleCount: 1, frameCount: 24 }
const validReceipt = { protocolVersion, operation, report: { ...scores, matchedFinalist: scores,
  vmafMaximum: 100, vmafModel: 'vmaf_v1.0.16_3d0h', comparison: 'no-observed-regression-on-matched-finalist-windows' } }
const failure = kind => ({ protocolVersion, operation, error: { kind, message: kind } })
const emit = receipt => 'console.log(' + JSON.stringify(JSON.stringify(receipt)) + ')\n'

async function fixture(body, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'os verification boundary '))
  try {
    const executable = path.join(directory, 'worker.mjs')
    await writeFile(executable, "import { readFile } from 'node:fs/promises'\nconst request = JSON.parse(await readFile(process.argv[3], 'utf8'))\n" + body)
    return await run(executable, { protocolVersion, operation, outputDirectory: directory })
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test('real child receives the request, returns one complete receipt and emits progress', async () => {
  const phases = []
  await fixture("if (request.operation !== 'verify-output' || process.argv[4] !== '--supervised') throw Error('wrong request')\nconsole.error(JSON.stringify({event:'verification-progress',phase:'matched scenes'}))\n" + emit(validReceipt), async (executable, request) => {
    assert.deepEqual(await runOptimStreamVerification(executable, request, { onProgress: phase => phases.push(phase) }), validReceipt)
  })
  assert.deepEqual(phases, ['matched scenes'])
})

test('quality rejection is a terminal receipt, not a transport success for publication', async () => {
  const receipt = failure('quality-regression')
  await fixture(emit(receipt) + 'process.exitCode=1', async (executable, request) => {
    assert.deepEqual(await runOptimStreamVerification(executable, request), receipt)
  })
})

test('abort closes stdin and waits for the real child to report cleanup', async () => {
  const controller = new AbortController()
  const receipt = failure('cancelled')
  await fixture("process.stdin.resume()\nconsole.error(JSON.stringify({event:'verification-progress',phase:'ready'}))\nawait new Promise(resolve=>process.stdin.once('end',resolve))\n" + emit(receipt) + 'process.exitCode=1', async (executable, request) => {
    await assert.rejects(runOptimStreamVerification(executable, request, { signal: controller.signal, onProgress: () => controller.abort() }), { name: 'AbortError' })
  })
})

test('unconfirmed receipt prevents further external work', async () => {
  await fixture("console.log('not a receipt')", async (executable, request) => {
    await assert.rejects(runOptimStreamVerification(executable, request), OptimStreamProcessUnconfirmedError)
    await assert.rejects(runOptimStreamVerification(executable, request), OptimStreamProcessUnconfirmedError)
  })
})
