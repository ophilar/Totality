import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { runOptimStreamVerification, runOptimStreamReview, OptimStreamProcessUnconfirmedError, runOptimStreamDiscovery, runOptimStreamSelectedExecution, runOptimStreamCapabilities } from '../src/main/services/transcoding/OptimStreamVerificationProcess.mjs'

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

const reviewWorker = [
  "import { mkdir, writeFile } from 'node:fs/promises'",
  "import { createHash } from 'node:crypto'",
  "import path from 'node:path'",
  "import { createInterface } from 'node:readline'",
  "const directory = path.join(request.reviewDirectory, 'optimstream-review-test')",
  "await mkdir(directory)",
  "const file = path.join(directory, 'sample.mkv')",
  "const bytes = Buffer.from('measured sample')",
  "await writeFile(file, bytes)",
  "const hash = createHash('sha256').update(bytes).digest('hex')",
  "const binding = { protocolVersion:1, sourceIdentity:{sha256:request.expectedSourceSha256}, measurementVersion:request.measurementVersion, searchVersion:request.searchVersion, measurementScope:'a'.repeat(64), directory }",
  "const lines = createInterface({input:process.stdin,crlfDelay:Infinity})",
  "const replies = lines[Symbol.asyncIterator]()",
  "let sequence = 0",
  "async function send(event, payload) { console.error(JSON.stringify({...binding,event,sequence:++sequence,...payload})); const reply = await replies.next(); if(reply.done) throw Error('caller cancelled'); const ack=JSON.parse(reply.value); if(ack.sequence!==sequence) throw Error('wrong acknowledgement'); return ack.blockers }",
  "try {",
  "await send('review-started',{windows:[{startSeconds:0,durationSeconds:1}]})",
  "await send('review-source-prepared',{preparation:{samples:[{}]}})",
  "if(request.reviewResume) {",
  "const {finalistValidation,searchSummary,...prior} = request.reviewResume.checkpoint.candidates[0]",
  "await send('review-resume-admitted',{candidateCount:1,sampleCount:1})",
  "const blockers = await send('review-validate-sample',{phase:'resume',samplePath:prior.samplePaths[0],sha256:request.reviewResume.checkpoint.sampleHashes[0][0]})",
  "await send('review-candidates-measured',{resumed:true,candidates:[{...prior,...(request.mutateResume?{outputBytes:prior.outputBytes+1}:{}),playbackBlockers:blockers}]})",
  "} else {",
  "const candidate = {encoder:'x265',preset:'medium',quality:20,outputBytes:bytes.length}",
  "await send('review-sample-scored',{sample:{...candidate,sampleIndex:0,samplePath:file},sha256:request.corruptDigest?'0'.repeat(64):hash})",
  "const blockers=await send('review-validate-sample',{phase:'tuning',samplePath:file,sha256:hash})",
  "await send('review-candidates-measured',{candidates:[{...candidate,samplePaths:[file],playbackBlockers:blockers}]})",
  "}",
  "console.log(JSON.stringify({protocolVersion:1,operation:'review',report:{...binding,decision:'fixture',reviewArtifacts:{directory,sampleCount:1},hardwareSnapshotFingerprint:request.expectedCapabilityFingerprint,measurementFingerprint:request.expectedMeasurementFingerprint,maximumOutputBytesPerSecond:request.videoRateCeiling,partial:false,catalogueCoverage:{total:1,resolved:1,unsupportedCount:0},probeFailureCount:0}}))",
  "} catch(error) { console.log(JSON.stringify({protocolVersion:1,operation:'review',error:{kind:'cancelled',message:error.message}})); process.exitCode=1 } finally { lines.close(); process.stdin.destroy() }",
].join('\n')

const reviewHash = createHash('sha256').update('measured sample').digest('hex')
const reviewRequest = async (request, corruptDigest) => ({
  ...request, reviewDirectory: await realpath(request.outputDirectory), expectedSourceSha256:'b'.repeat(64),
  measurementVersion:33, searchVersion:72, samplePositions:[.5], expectedCapabilityFingerprint:'c'.repeat(64),
  expectedMeasurementFingerprint:'d'.repeat(64), videoRateCeiling:100, corruptDigest,
})

test('supervised review waits for persisted hashes and returns application playback findings', async () => {
  const calls = []
  await fixture(reviewWorker, async (executable, request) => {
    const { candidates } = await runOptimStreamReview(executable, await reviewRequest(request, false), request.outputDirectory, {
      async onSourcePrepared() { calls.push('preparation') },
      async onMeasuredSample() { await new Promise(resolve => setTimeout(resolve, 15)); calls.push('sample'); return reviewHash },
      async validateSample() { calls.push('playback'); return ['application playback blocker'] },
      async onMeasuredCandidates(rows, complete) { assert.deepEqual(rows[0].playbackBlockers,['application playback blocker']); calls.push(complete?'complete':'candidate') },
    })
    assert.equal(candidates.length,1)
  })
  assert.deepEqual(calls,['preparation','sample','playback','candidate','complete'])
})

test('corrupt review sample cannot reach the checkpoint writer or playback validation', async () => {
  await fixture(reviewWorker, async (executable, request) => {
    await assert.rejects(runOptimStreamReview(executable, await reviewRequest(request, true), request.outputDirectory, {
      async onSourcePrepared() {},
      async onMeasuredSample() { assert.fail('corrupt sample reached persistence') },
      async validateSample() { assert.fail('corrupt sample reached playback') },
      async onMeasuredCandidates() { assert.fail('corrupt sample reached candidate checkpoint') },
    }), /digest mismatch/)
  })
})

async function resumeFixture(request, mutateResume) {
  const result = await reviewRequest(request, false)
  const file = path.join(result.reviewDirectory, 'prior.mkv')
  await writeFile(file, 'measured sample')
  const candidate = { encoder: 'x265', preset: 'medium', quality: 20,
    outputBytes: Buffer.byteLength('measured sample'), samplePaths: [file], finalistValidation: { old: true } }
  return { ...result, mutateResume, reviewResume: { checkpoint: {
    candidates: [candidate], sampleHashes: [[reviewHash]],
  } } }
}

test('resumed candidate reuses verified prior bytes and refreshes playback findings', async () => {
  const calls = []
  await fixture(reviewWorker, async (executable, request) => {
    const resume = await resumeFixture(request, false)
    const { candidates } = await runOptimStreamReview(executable, resume, request.outputDirectory, {
      async onSourcePrepared() { calls.push('preparation') },
      async onMeasuredSample() { assert.fail('resumed candidate was encoded again') },
      async validateSample(file) {
        assert.equal(file, resume.reviewResume.checkpoint.candidates[0].samplePaths[0])
        calls.push('playback')
        return ['refreshed blocker']
      },
      async onMeasuredCandidates(rows, complete) {
        assert.equal(rows.length, 1)
        assert.equal(rows[0].finalistValidation, undefined)
        assert.deepEqual(rows[0].playbackBlockers, ['refreshed blocker'])
        calls.push(complete ? 'complete' : 'candidate')
      },
    })
    assert.equal(candidates.length, 1)
  })
  assert.deepEqual(calls, ['preparation', 'playback', 'candidate', 'complete'])
})

test('resumed candidate metrics cannot be changed by a playback update', async () => {
  await fixture(reviewWorker, async (executable, request) => {
    await assert.rejects(runOptimStreamReview(executable, await resumeFixture(request, true), request.outputDirectory, {
      async onSourcePrepared() {},
      async onMeasuredSample() { assert.fail('unexpected encode') },
      async validateSample() { return [] },
      async onMeasuredCandidates() { assert.fail('changed metrics reached checkpoint') },
    }), /measurement was modified/)
  })
})

test('resumed partial window enters candidate evidence without a second sample checkpoint', async () => {
  const partialWorker = reviewWorker.replace(
    "const {finalistValidation,searchSummary,...prior} = request.reviewResume.checkpoint.candidates[0]",
    "const partial = request.reviewResume.checkpoint.partialSamples[0]; const prior = {encoder:partial.encoder,preset:partial.preset,quality:partial.quality,outputBytes:partial.outputBytes,samplePaths:[partial.samplePath]}"
  ).replace("candidateCount:1,sampleCount:1", "candidateCount:0,sampleCount:1,partialSampleCount:1")
    .replace("request.reviewResume.checkpoint.sampleHashes[0][0]", "request.reviewResume.checkpoint.partialSampleHashes[0]")
    .replace("resumed:true,candidates:", "candidates:")
  await fixture(partialWorker, async (executable, request) => {
    const resume = await resumeFixture(request, false)
    const prior = resume.reviewResume.checkpoint.candidates[0]
    const checkpoint = resume.reviewResume.checkpoint
    checkpoint.partialSamples = [{ ...prior, sampleIndex:0, samplePath:prior.samplePaths[0] }]
    checkpoint.partialSampleHashes = checkpoint.sampleHashes[0]
    checkpoint.candidates = []
    checkpoint.sampleHashes = []
    const { candidates } = await runOptimStreamReview(executable, resume, request.outputDirectory, {
      async onSourcePrepared() {},
      async onMeasuredSample() { assert.fail('retained partial window was encoded again') },
      async validateSample(file) { assert.equal(file, prior.samplePaths[0]); return [] },
      async onMeasuredCandidates(rows) { assert.equal(rows.length, 1); assert.deepEqual(rows[0].samplePaths, prior.samplePaths) },
    })
    assert.equal(candidates.length, 1)
  })
})


const sourceIdentity2 = { kind: 'filesystem-v1', key: 'a'.repeat(64), bytes: '100' }
const selection2 = { version: 1, sourceKey: sourceIdentity2.key, candidateKey: 'coordinate', qualification: 'audited-staging-recommendation' }
const discovery2 = { protocolVersion: 2, report: { sourceIdentity: sourceIdentity2, sourceBytes: 100, decision: 'sample-relative-recommendation',
  recommendations: [{ candidateKey: selection2.candidateKey, qualification: selection2.qualification, selectionReceipt: selection2 }],
  selectionReceipts: [selection2] } }

test('protocol-2 ordinary discovery preserves engine-issued selection receipts, including incomplete search', async () => {
  const progress = []
  const worker = "if (request.protocolVersion !== 2 || request.solverKind !== undefined || request.reviewDirectory || process.argv[4] !== '--supervised') throw Error('not ordinary discovery')\n" +
    "console.error(JSON.stringify({event:'optimization-progress',phase:'audit'}))\n" + emit(discovery2) + 'process.exitCode=2'
  await fixture(worker, async (executable, request) => {
    const result = await runOptimStreamDiscovery(executable, { protocolVersion: 2, sourcePath: path.join(request.outputDirectory, 'source.mkv') }, request.outputDirectory,
      { onProgress: phase => progress.push(phase) })
    assert.deepEqual(result, discovery2)
  })
  assert.deepEqual(progress, ['audit'])
})

test('protocol-2 selected execution admits only the producer-confirmed staged bytes', async () => {
  const worker = "import { writeFile } from 'node:fs/promises'\n" +
    "if(request.operation!=='encode-selection'||request.selection.candidateKey!=='coordinate')throw Error('wrong selection')\n" +
    "await writeFile(request.outputPath,'output')\n" +
    "console.log(JSON.stringify({protocolVersion:2,operation:'encode-selection',report:{sourceIdentity:{kind:'filesystem-v1',key:request.expectedSourceKey,bytes:'100'},selectedExecution:{candidateKey:'coordinate',discoveryRepeated:false,qualificationReused:true},encoding:{status:'verified-output',output:request.outputPath,outputBytes:6,bytesSaved:94}}}))\n"
  await fixture(worker, async (executable, request) => {
    const outputPath = path.join(request.outputDirectory, 'selected.mkv')
    const result = await runOptimStreamSelectedExecution(executable, { protocolVersion: 2, operation: 'encode-selection',
      sourcePath: path.join(request.outputDirectory, 'source.mkv'), outputPath, expectedSourceKey: sourceIdentity2.key, selection: selection2 }, request.outputDirectory)
    assert.equal(result.report.encoding.status, 'verified-output')
    assert.equal(result.report.encoding.output, outputPath)
  })
})

test('protocol-2 execution rejection remains a nonpublishable terminal result', async () => {
  const rejection = { protocolVersion: 2, operation: 'encode-selection', report: { sourceIdentity: sourceIdentity2, encoding: { status: 'no-verified-output', reason: 'quality' } } }
  await fixture(emit(rejection) + 'process.exitCode=2', async (executable, request) => {
    const result = await runOptimStreamSelectedExecution(executable, { protocolVersion: 2, operation: 'encode-selection',
      sourcePath: path.join(request.outputDirectory, 'source.mkv'), outputPath: path.join(request.outputDirectory, 'selected.mkv'),
      expectedSourceKey: sourceIdentity2.key, selection: selection2 }, request.outputDirectory)
    assert.deepEqual(result, rejection)
  })
})

test('protocol-2 capability request is not a supervised media job', async () => {
  const capabilities = { protocolVersion: 2, operation: 'capabilities', report: { fingerprint: 'b'.repeat(64), detectedAt: '2026-01-01T00:00:00Z', deviceEncoders: {} } }
  await fixture("if(process.argv[4]||request.operation!=='capabilities')throw Error('wrong capability request')\n" + emit(capabilities), async (executable, request) => {
    assert.deepEqual(await runOptimStreamCapabilities(executable, { protocolVersion: 2, operation: 'capabilities' }, request.outputDirectory), capabilities)
  })
})

test('protocol-2 discovery cancellation waits for the terminal receipt', async () => {
  const controller = new AbortController()
  const cancelled = { protocolVersion: 2, operation: 'discover', error: { kind: 'cancelled', message: 'cancelled' } }
  const worker = "process.stdin.resume()\nconsole.error(JSON.stringify({event:'optimization-progress',phase:'ready'}))\nawait new Promise(resolve=>process.stdin.once('end',resolve))\n" +
    emit(cancelled) + 'process.exitCode=1'
  await fixture(worker, async (executable, request) => {
    await assert.rejects(runOptimStreamDiscovery(executable, { protocolVersion: 2, sourcePath: path.join(request.outputDirectory, 'source.mkv') },
      request.outputDirectory, { signal: controller.signal, onProgress: () => controller.abort() }), { name: 'AbortError' })
  })
})

test('protocol-2 exit without receipt preserves exit and last phase, and prevents further external work', async () => {
  const worker = "console.error(JSON.stringify({event:'optimization-progress',phase:'source-probe'}))\n" +
    "console.error(JSON.stringify({event:'optimization-progress',phase:'audit: vmaf'}))\n" +
    "console.error('unstructured and potentially sensitive diagnostic')\nprocess.exitCode=9"
  await fixture(worker, async (executable, request) => {
    const run = () => runOptimStreamDiscovery(executable,
      { protocolVersion: 2, sourcePath: path.join(request.outputDirectory, 'source.mkv') }, request.outputDirectory)
    const captured = await run().catch(error => error)
    assert.ok(captured instanceof OptimStreamProcessUnconfirmedError)
    assert.match(captured.message, /exit 9; no terminal receipt; last phase: audit: vmaf/)
    assert.doesNotMatch(captured.message, /potentially sensitive/)
    assert.equal(captured.cause, 9)
    await assert.rejects(run(), error => error === captured)
  })
})
