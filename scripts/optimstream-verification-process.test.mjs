import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import defaults from '../src/main/config/defaults.json' with { type: 'json' }
import { boundedOptimStreamDiscoveryRequest, resolveOptimStreamPreviewSelection, validOptimStreamPreviewReport, runOptimStreamDiscovery, runOptimStreamSelectedExecution, runOptimStreamCapabilities } from '../src/main/services/transcoding/OptimStreamVerificationProcess.mjs'

test('configured desktop discovery budget is explicit and preserves the requested source and settings', () => {
  const request = Object.freeze({
    protocolVersion: 2, sourcePath: path.resolve('source.mkv'), expectedSourceKey: 'a'.repeat(64),
    targetCodec: 'av1', encoderPolicy: 'hardware', gpuId: 'gpu-identity',
    qualityProfile: 'balanced', grainPolicy: 'preserve', outputContainer: 'mkv',
  })
  const result = boundedOptimStreamDiscoveryRequest(request, defaults.transcoding.optimStreamSearchTimeoutSeconds)
  assert.deepEqual(result, { ...request, timeoutSeconds: 300 })
  assert.deepEqual(boundedOptimStreamDiscoveryRequest(request, 42), { ...request, timeoutSeconds: 42 })
  for (const invalid of [undefined, 0, -1, NaN, Infinity, 1.5, 86401])
    assert.throws(() => boundedOptimStreamDiscoveryRequest(request, invalid), /timeout/)
  assert.equal(Object.hasOwn(request, 'timeoutSeconds'), false)
})

test('presentation preview binds the actual SEARCH142 common audit window and rejects changed evidence or publication', () => {
  const digest = character => character.repeat(64)
  const report=JSON.parse(readFileSync(new URL('../tests/fixtures/optimstream-preview-search142.json',import.meta.url),'utf8'))
  const {sourceIdentity,selectionReceipts:selections,recommendationRoles:roles}=report
  const quality=roles.quality.candidateKey, balanced=roles.balanced.candidateKey
  const selection=selections.find(receipt=>receipt.candidateKey===quality)
  const window=selection.auditPlan.windows[0]
  assert.deepEqual(window,{startSeconds:1716.4152,durationSeconds:1})
  for(const {candidateKey} of Object.values(roles)){
    const admitted=selections.find(receipt=>receipt.candidateKey===candidateKey)
    assert.deepEqual(resolveOptimStreamPreviewSelection(report,candidateKey,0),{selection:admitted,window})
  }
  assert.throws(()=>resolveOptimStreamPreviewSelection(report,'unknown',0),/No qualified preview/)
  assert.throws(()=>resolveOptimStreamPreviewSelection(report,quality,3),/No qualified preview/)
  const prior=selections.find(receipt=>receipt.candidateKey===balanced)
  const changed={...prior,auditPlan:{...prior.auditPlan,windows:[{...window,startSeconds:window.startSeconds+1},...prior.auditPlan.windows.slice(1)]}}
  const unmatched={...report,recommendations:report.recommendations.map(row=>row.candidateKey===balanced?{...row,selectionReceipt:changed}:row),
    selectionReceipts:selections.map(receipt=>receipt.candidateKey===balanced?changed:receipt)}
  assert.throws(()=>resolveOptimStreamPreviewSelection(unmatched,quality,0),/do not share/)
  assert.throws(()=>resolveOptimStreamPreviewSelection({...report,selectionReceipts:[]},quality,0),/does not match/)
  const request={protocolVersion:2,operation:'preview-selection',sourcePath:path.resolve('input.mkv'),
    expectedSourceKey:sourceIdentity.key,outputPath:path.resolve('preview.mkv'),selection,sampleIndex:0,timeoutSeconds:300}
  // Validate the response schema only: no encoded media is asserted by these
  // illustrative byte/hash/timing values.
  const preview={status:'decoded-sample',output:request.outputPath,outputBytes:500,sha256:digest('2'),candidateKey:quality,
    sampleIndex:0,window,measurementScope:selection.measurementScope,auditScope:selection.auditScope,
    auditResponseFingerprint:selection.auditResponseFingerprint,commandFingerprint:selection.commandFingerprint,
    encodingDurationMs:42,qualityMeasured:false,publicationQualified:false}
  const artifact={evidenceKind:'selection-preview-v1',sourceIdentity,preview}
  assert.equal(validOptimStreamPreviewReport(artifact,request),true)
  for(const invalid of [{...artifact,sourceIdentity:{...sourceIdentity,key:digest('b')}},
      {...artifact,encoding:{status:'verified-output'}},
      ...[{candidateKey:balanced},{window:{...window,startSeconds:window.startSeconds-1}},{sampleIndex:1},
        {auditScope:digest('b')},{commandFingerprint:digest('c')},{sha256:'invalid'},
        {publicationQualified:true},{qualityMeasured:true},{output:path.resolve('elsewhere.mkv')}]
        .map(change=>({...artifact,preview:{...preview,...change}}))])
    assert.equal(validOptimStreamPreviewReport(invalid,request),false)
})

const emit = receipt => 'console.log(' + JSON.stringify(JSON.stringify(receipt)) + ')\n'

async function fixture(body, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'os verification boundary '))
  try {
    const executable = path.join(directory, 'worker.mjs')
    await writeFile(executable, "import { readFile } from 'node:fs/promises'\nconst request = JSON.parse(await readFile(process.argv[3], 'utf8'))\n" + body)
    return await run(executable, { outputDirectory: directory })
  } finally { await rm(directory, { recursive: true, force: true }) }
}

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
      { onProgress: event => progress.push(event.phase) })
    assert.deepEqual(result, discovery2)
  })
  assert.deepEqual(progress, [{ phase: 'audit' }])
})

test('protocol-2 selected execution admits only the producer-confirmed staged bytes', async () => {
  const worker = "import { writeFile } from 'node:fs/promises'\nimport { createHash } from 'node:crypto'\n" +
    "if(request.operation!=='encode-selection'||request.selection.candidateKey!=='coordinate')throw Error('wrong selection')\n" +
    "await writeFile(request.outputPath,'output')\n" +
    "console.log(JSON.stringify({protocolVersion:2,operation:'encode-selection',report:{sourceIdentity:{kind:'filesystem-v1',key:request.expectedSourceKey,bytes:'100'},selectedExecution:{candidateKey:'coordinate',discoveryRepeated:false,qualificationReused:true},encoding:{status:'verified-output',output:request.outputPath,outputBytes:6,outputSha256:createHash('sha256').update('output').digest('hex'),bytesSaved:94}}}))\n"
  await fixture(worker, async (executable, request) => {
    const outputPath = path.join(request.outputDirectory, 'selected.mkv')
    const result = await runOptimStreamSelectedExecution(executable, { protocolVersion: 2, operation: 'encode-selection',
      sourcePath: path.join(request.outputDirectory, 'source.mkv'), outputPath, expectedSourceKey: sourceIdentity2.key, selection: selection2 }, request.outputDirectory)
    assert.equal(result.report.encoding.status, 'verified-output')
    assert.equal(result.report.encoding.output, outputPath)
  })
})

test('protocol-2 selected execution rejects a staged byte count that differs from the terminal receipt', async () => {
  const worker = "import { writeFile } from 'node:fs/promises'\nimport { createHash } from 'node:crypto'\n" +
    "await writeFile(request.outputPath,'different output')\n" +
    "console.log(JSON.stringify({protocolVersion:2,operation:'encode-selection',report:{sourceIdentity:{kind:'filesystem-v1',key:request.expectedSourceKey,bytes:'100'},selectedExecution:{candidateKey:'coordinate',discoveryRepeated:false,qualificationReused:true},encoding:{status:'verified-output',output:request.outputPath,outputBytes:6,outputSha256:createHash('sha256').update('output').digest('hex'),bytesSaved:94}}}))\n"
  await fixture(worker, async (executable, request) => {
    const outputPath = path.join(request.outputDirectory, 'selected.mkv')
    await assert.rejects(runOptimStreamSelectedExecution(executable, { protocolVersion: 2, operation: 'encode-selection',
      sourcePath: path.join(request.outputDirectory, 'source.mkv'), outputPath, expectedSourceKey: sourceIdentity2.key, selection: selection2 }, request.outputDirectory),
    /Staged output differs from the OptimStream execution receipt/)
  })
})

test('protocol-2 selected execution rejects a producer receipt without a verified output digest', async () => {
  const transport = await import('../src/main/services/transcoding/OptimStreamVerificationProcess.mjs?missing-output-digest')
  const worker = "import { writeFile } from 'node:fs/promises'\n" +
    "await writeFile(request.outputPath,'output')\n" +
    "console.log(JSON.stringify({protocolVersion:2,operation:'encode-selection',report:{sourceIdentity:{kind:'filesystem-v1',key:request.expectedSourceKey,bytes:'100'},selectedExecution:{candidateKey:'coordinate',discoveryRepeated:false,qualificationReused:true},encoding:{status:'verified-output',output:request.outputPath,outputBytes:6,bytesSaved:94}}}))\n"
  await fixture(worker, async (executable, request) => {
    const outputPath = path.join(request.outputDirectory, 'selected.mkv')
    await assert.rejects(transport.runOptimStreamSelectedExecution(executable, { protocolVersion: 2, operation: 'encode-selection',
      sourcePath: path.join(request.outputDirectory, 'source.mkv'), outputPath, expectedSourceKey: sourceIdentity2.key, selection: selection2 }, request.outputDirectory),
    transport.OptimStreamProcessUnconfirmedError)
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
  const capabilities = { protocolVersion: 2, operation: 'capabilities', report: {
    fingerprint: 'b'.repeat(64), detectedAt: '2026-01-01T00:00:00Z', ffmpeg: false, engines: [],
    gpus: [], deviceEncoders: { software: [] },
    encodingMatrix: { devices: [{ id: 'software', name: 'Software', kind: 'software' }], codecs: [] },
  } }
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
  const transport = await import('../src/main/services/transcoding/OptimStreamVerificationProcess.mjs?missing-terminal-receipt')
  const worker = "console.error(JSON.stringify({event:'optimization-progress',phase:'source-probe'}))\n" +
    "console.error(JSON.stringify({event:'optimization-progress',phase:'audit:'+String.fromCharCode(0,31,127)+'vmaf'}))\n" +
    "console.error('unstructured and potentially sensitive diagnostic')\nprocess.exitCode=9"
  await fixture(worker, async (executable, request) => {
    const run = () => transport.runOptimStreamDiscovery(executable,
      { protocolVersion: 2, sourcePath: path.join(request.outputDirectory, 'source.mkv') }, request.outputDirectory)
    const captured = await run().catch(error => error)
    assert.ok(captured instanceof transport.OptimStreamProcessUnconfirmedError)
    assert.match(captured.message, /exit 9; no terminal receipt; last phase: audit:   vmaf/)
    assert.doesNotMatch(captured.message, /potentially sensitive/)
    assert.equal(captured.cause, 9)
    await assert.rejects(run(), error => error === captured)
  })
})


test('terminal receipt transport accepts split valid UTF-8 and rejects malformed UTF-8 without clearing termination latch', async () => {
  const transport = await import('../src/main/services/transcoding/OptimStreamVerificationProcess.mjs?strict-utf8')
  const receipt = { protocolVersion: 2, operation: 'discover', error: { kind: 'cancelled', message: 'DÃƒÂ©couverte' } }
  const worker = "const bytes=Buffer.from(" + JSON.stringify(JSON.stringify(receipt)) + ")\n" +
    "const start=bytes.indexOf(0xc3)\nprocess.stdout.write(bytes.subarray(0,start+1))\n" +
    "await new Promise(resolve=>setImmediate(resolve))\nprocess.stdout.write(bytes.subarray(start+1))\nprocess.exitCode=1"
  await fixture(worker, async (executable, request) => {
    const result=await transport.runOptimStreamDiscovery(executable,{protocolVersion:2,sourcePath:path.join(request.outputDirectory,'source.mkv')},request.outputDirectory)
    assert.deepEqual(result,receipt)
  })
  const malformedWorker = worker.replace('process.stdout.write(bytes.subarray(start+1))','process.stdout.write(Buffer.concat([Buffer.from([0xff]),bytes.subarray(start+2)]))')
  await fixture(malformedWorker, async (executable, request) => {
    const run=()=>transport.runOptimStreamDiscovery(executable,{protocolVersion:2,sourcePath:path.join(request.outputDirectory,'source.mkv')},request.outputDirectory)
    const error=await run().catch(error=>error)
    assert.ok(error instanceof transport.OptimStreamProcessUnconfirmedError)
    assert.match(String(error.cause),/not valid for encoding utf-8/i)
    await assert.rejects(run(),next=>next===error)
  })
})

test('oversized terminal receipt drains actual child stdout and preserves the first terminal failure', async () => {
  const transport=await import('../src/main/services/transcoding/OptimStreamVerificationProcess.mjs?oversized-receipt')
  await fixture("for(let i=0;i<18;i++){if(!process.stdout.write(Buffer.alloc(64*1024,0x20)))await new Promise(resolve=>process.stdout.once('drain',resolve))}\n", async (executable, request) => {
    const run=()=>transport.runOptimStreamCapabilities(executable,{protocolVersion:2,operation:'capabilities'},request.outputDirectory)
    const error=await run().catch(error=>error)
    assert.ok(error instanceof transport.OptimStreamProcessUnconfirmedError)
    assert.match(String(error.cause),/receipt exceeds 1 MiB/)
    await assert.rejects(run(),next=>next===error)
  })
})

test('terminal UTF-8 BOM remains an invalid JSON wire receipt', async () => {
  const transport=await import('../src/main/services/transcoding/OptimStreamVerificationProcess.mjs?receipt-bom')
  const producer="process.stdout.write(Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from("+JSON.stringify(JSON.stringify(discovery2))+")]))"
  await fixture(producer,async (executable,request)=>{
    await assert.rejects(transport.runOptimStreamDiscovery(executable,{protocolVersion:2,sourcePath:path.join(request.outputDirectory,'source.mkv')},request.outputDirectory),{name:'Error',message:/could not be confirmed/})
  })
})


test('confirmed OptimStream binding uses exact paths and process-local environment', async () => {
  const {validateOptimStreamRuntimeBinding,runtimeChildEnvironment,legacyRuntimeConflict}=await import('../src/main/services/transcoding/OptimStreamRuntimeBinding.mjs')
  const parentData=process.env.OPTIMSTREAM_DATA_DIR
  const worker="if(process.execPath!==request.ffmpegPath||request.ffmpegPath!==request.ffprobePath)throw Error('unexpected executable pair')\n"+
    "if(process.env.OPTIMSTREAM_DATA_DIR!==process.env.TOTALITY_OPTIMSTREAM_DATA_DIR||process.env.OPTIMSTREAM_VMAFX_BACKEND!=='cpu'||process.env.OPTIMSTREAM_VMAFX_FFMPEG!==process.execPath)throw Error('unexpected runtime environment')\n"+emit(discovery2)
  await fixture(worker, async (entry, request) => {
    await mkdir(path.join(request.outputDirectory,'scratch'))
    const input={entry,nodeExecutable:process.execPath,ffmpegPath:process.execPath,ffprobePath:process.execPath,scorerExecutable:process.execPath,scorerBackend:'cpu',dataDirectory:request.outputDirectory}
    const binding=await validateOptimStreamRuntimeBinding(input)
    assert.equal(legacyRuntimeConflict(binding,{}),false)
    assert.equal(legacyRuntimeConflict(binding,{OPTIMSTREAM_DATA_DIR:path.resolve('another-root')}),true)
    for(const invalid of [{...input,entry:'relative.mjs'},{...input,nodeExecutable:null},{...input,dataDirectory:entry},{...input,ffprobePath:path.join(request.outputDirectory,'missing')},{...input,scorerBackend:'unknown'}])
      await assert.rejects(validateOptimStreamRuntimeBinding(invalid))
    const runtimeBinding={entry,nodeExecutable:binding.nodeExecutable,ffmpegPath:binding.ffmpegPath,ffprobePath:binding.ffprobePath,childEnv:runtimeChildEnvironment(binding)}
    const req={protocolVersion:2,sourcePath:path.join(request.outputDirectory,'source.mkv'),expectedSourceKey:sourceIdentity2.key,timeoutSeconds:300}
    assert.deepEqual(await runOptimStreamDiscovery(entry,req,request.outputDirectory,{runtimeBinding}),discovery2)
    await assert.rejects(runOptimStreamDiscovery(entry,{...req,ffprobePath:path.join(request.outputDirectory,'other')},request.outputDirectory,{runtimeBinding}),/conflicts/)
    assert.equal(process.env.OPTIMSTREAM_DATA_DIR,parentData)
  })
})
