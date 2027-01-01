import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { writeFile, lstat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const MAX_RECEIPT_BYTES = 1024 * 1024
const MAX_PROTOCOL2_RECEIPT_BYTES = 32 * MAX_RECEIPT_BYTES
const MAX_PROGRESS_LINE = 8 * 1024 * 1024

export class OptimStreamProcessUnconfirmedError extends Error {}
let terminationFailure

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function boundedProgressPhase(phase) {
  let result = ''
  for (let index = 0; index < Math.min(phase.length, 160); index++) {
    const code = phase.charCodeAt(index)
    result += code < 32 || code === 127 ? ' ' : phase[index]
  }
  return result
}

async function runRequest(executable, request, requestDirectory, { signal, onProgress, validateReceipt, expectedSourceKey, supervised = true, maximumReceiptBytes = MAX_RECEIPT_BYTES, runtimeBinding }) {
  if (terminationFailure) throw terminationFailure
  signal?.throwIfAborted()
  if (!path.isAbsolute(executable) || /\.(?:cmd|bat)$/i.test(executable)) {
    throw new Error('OPTIMSTREAM_EXECUTABLE must identify an absolute executable or .mjs entry point; shell wrappers are unsupported')
  }
  if(runtimeBinding){
    if(executable!==runtimeBinding.entry || request.ffmpegPath && request.ffmpegPath!==runtimeBinding.ffmpegPath || request.ffprobePath && request.ffprobePath!==runtimeBinding.ffprobePath)
      throw new Error('OptimStream request conflicts with its confirmed runtime binding')
    request={...request,ffmpegPath:runtimeBinding.ffmpegPath,ffprobePath:runtimeBinding.ffprobePath}
  }
  const serialized = JSON.stringify(request)
  if (Buffer.byteLength(serialized) > MAX_RECEIPT_BYTES) throw new Error('OptimStream request exceeds ' + MAX_RECEIPT_BYTES / (1024 * 1024) + ' MiB')
  const requestPath = path.join(requestDirectory, 'optimstream-request-' + randomUUID() + '.json')
  await writeFile(requestPath, serialized, { flag: 'wx', mode: 0o600 })
  signal?.throwIfAborted()
  const script = /\.mjs$/i.test(executable)
  return new Promise((resolve, reject) => {
    const child = spawn(script ? (runtimeBinding ? runtimeBinding.nodeExecutable : 'node') : executable, [...(script ? [executable] : []), '--request', requestPath, ...(supervised ? ['--supervised'] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
      ...(runtimeBinding ? {env:{...process.env,...runtimeBinding.childEnv}} : {}),
    })
    const stdout = []
    let bytes = 0, invalid, spawnError, progressFailure, lastProgressPhase
    let pending = '', discardLine = false
    const decoder = new StringDecoder('utf8')
    const cancel = () => child.stdin.end()
    const abortListener = signal && addAbortListener(signal, cancel)
    // The peer may close stdin before the caller does. Wait for its receipt.
    child.stdin.on('error', () => {})
    if (!supervised) child.stdin.end()
    child.once('error', error => { spawnError = error })
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (invalid) return
      if (bytes > maximumReceiptBytes) {
        invalid = new Error('OptimStream receipt exceeds ' + maximumReceiptBytes / MAX_RECEIPT_BYTES + ' MiB')
        stdout.length = 0
        cancel()
      } else stdout.push(chunk)
    })
    const consumeEvents = (async () => {
      for await (const chunk of child.stderr) {
      const lines = decoder.write(chunk).split('\n')
      for (const [index, line] of lines.entries()) {
        if (!discardLine && pending.length + line.length <= MAX_PROGRESS_LINE) pending += line
        else { pending = ''; discardLine = true }
        if (index === lines.length - 1) break
        if (!discardLine && !progressFailure && !signal?.aborted) {
          let event
          try { event = JSON.parse(pending) } catch { /* diagnostics are not progress events */ }
          if (event?.event === 'optimization-progress' && typeof event.phase === 'string') {
            lastProgressPhase = boundedProgressPhase(event.phase)
            const sealedEvidence = event.phase === 'qualified-panel-sealed' ? {
              qualification: event.qualification,
              selectionReceipts: event.selectionReceipts,
              optimalityCertified: event.optimalityCertified,
              publicationQualified: event.publicationQualified,
            } : undefined
            if (event.phase !== 'qualified-panel-sealed' || (
              sealedEvidence.qualification === 'audited-staging-recommendation' &&
              sealedEvidence.optimalityCertified === false && sealedEvidence.publicationQualified === false &&
              Array.isArray(sealedEvidence.selectionReceipts) && sealedEvidence.selectionReceipts.length > 0 &&
              sealedEvidence.selectionReceipts.length <= 3 && sealedEvidence.selectionReceipts.every(receipt =>
                receipt?.version === 1 && isDigest(receipt.sourceKey) && typeof receipt.candidateKey === 'string' &&
                receipt.candidateKey.length > 0 && receipt.qualification === sealedEvidence.qualification &&
                isDigest(expectedSourceKey) && receipt.sourceKey === expectedSourceKey) &&
              new Set(sealedEvidence.selectionReceipts.map(receipt => receipt.candidateKey)).size === sealedEvidence.selectionReceipts.length &&
              sealedEvidence.selectionReceipts.every(receipt => receipt.sourceKey === sealedEvidence.selectionReceipts[0].sourceKey)
            )) {
              try { await onProgress?.({ phase: event.phase, ...(sealedEvidence ? { sealedEvidence } : {}) }) }
              catch (error) { progressFailure ??= error; cancel() }
            } else {
              progressFailure ??= new Error('OptimStream sealed progress evidence is invalid')
              cancel()
            }
          }
        }
        pending = ''; discardLine = false
      }
      }
    })().catch(error => { progressFailure ??= error; cancel() })
    child.once('close', async (code, exitSignal) => {
      await consumeEvents
      abortListener?.[Symbol.dispose]()
      if (spawnError && !child.pid) { reject(spawnError); return }
      let receipt
      if (bytes && !invalid) {
        try {
          // No lossy replacement characters may turn corrupt wire bytes into an
          // otherwise admissible JSON receipt. Preserve the existing BOM policy.
          receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(stdout, bytes)))
        } catch (error) { invalid = error }
      }
      if (invalid || spawnError || exitSignal || !validateReceipt(receipt, code) || receipt.error?.kind === 'termination-unconfirmed') {
        const processOutcome = exitSignal ? 'signal ' + exitSignal : code !== null ? 'exit ' + code : 'exit status unavailable'
        const phase = lastProgressPhase ? '; last phase: ' + lastProgressPhase : ''
        terminationFailure = new OptimStreamProcessUnconfirmedError(
          'OptimStream termination or verification receipt could not be confirmed (' +
          processOutcome + (bytes ? '' : '; no terminal receipt') + phase + ')', {
          cause: invalid ?? spawnError ?? receipt?.error?.message ?? exitSignal ?? code,
        })
        reject(terminationFailure)
        return
      }
      if (progressFailure) { reject(progressFailure); return }
      if (signal?.aborted) { reject(signal.reason); return }
      resolve(receipt)
    })
  })
}


/** Protocol 2 leaves solver, measurements and selected encoding with the engine. */
function matchesSource(identity, expectedKey) {
  return identity?.kind === 'filesystem-v1' && isDigest(identity.key) &&
    (expectedKey === undefined || identity.key === expectedKey) &&
    typeof identity.bytes === 'string' && /^[1-9][0-9]*$/.test(identity.bytes)
}

function validProtocol2Error(value, code, operation) {
  if (code !== 1 || value?.protocolVersion !== 2 || value.report !== undefined ||
      typeof value.error?.message !== 'string' || !value.error.message.length) return false
  if (value.operation === 'request') return value.error.kind === 'invalid-request'
  return value.operation === operation &&
    ['request-failed', 'verification-failed', 'quality-regression', 'cancelled', 'termination-unconfirmed'].includes(value.error.kind)
}

function validDiscovery(value, code, request) {
  if (validProtocol2Error(value, code, 'discover')) return true
  const report = value?.report
  if (value?.protocolVersion !== 2 || value.operation !== undefined || value.error ||
      ![0, 2].includes(code) || !matchesSource(report?.sourceIdentity, request.expectedSourceKey) ||
      !Number.isSafeInteger(report.sourceBytes) || String(report.sourceBytes) !== report.sourceIdentity.bytes ||
      !Array.isArray(report.recommendations) || report.recommendations.length > 3 ||
      typeof report.decision !== 'string') return false
  const keys = new Set(), selections = []
  for (const row of report.recommendations) {
    if (typeof row?.candidateKey !== 'string' || !row.candidateKey.length || keys.has(row.candidateKey)) return false
    keys.add(row.candidateKey)
    if (row.selectionReceipt !== undefined) {
      const receipt = row.selectionReceipt
      if (receipt?.version !== 1 || receipt.sourceKey !== report.sourceIdentity.key ||
          receipt.candidateKey !== row.candidateKey || receipt.qualification !== row.qualification ||
          !isDeepStrictEqual(receipt.streamSelection, request.streamSelection) ||
          !isDeepStrictEqual(receipt.audioConversions ?? [], request.audioConversions ?? []) ||
          !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(receipt.qualification)) return false
      selections.push(receipt)
    }
  }
  return isDeepStrictEqual(report.selectionReceipts ?? [], selections)
}

/** Build the desktop request with its explicit configured budget. No timeout
 * omission can accidentally turn the producer's discovery into an unbounded search. */
export function boundedOptimStreamDiscoveryRequest(request, timeoutSeconds) {
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400)
    throw new Error('OptimStream discovery timeout must be an integer from 1 to 86400 seconds')
  return { ...request, timeoutSeconds }
}

export function runOptimStreamDiscovery(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== undefined || request.outputPath !== undefined ||
      request.reviewDirectory !== undefined || request.solverKind !== undefined)
    throw new Error('OptimStream discovery requires an ordinary protocol-2 source request')
  return runRequest(executable, request, requestDirectory, {
    ...options, maximumReceiptBytes: MAX_PROTOCOL2_RECEIPT_BYTES,
    expectedSourceKey: request.expectedSourceKey,
    validateReceipt: (value, code) => validDiscovery(value, code, request),
  })
}

/** Choose an issued candidate and one common frozen audit window from the
 * saved discovery. No renderer-provided command, timestamp or output path is
 * used to resolve the selected coordinate. */
export function resolveOptimStreamPreviewSelection(report, candidateKey, sampleIndex) {
  if (!isDigest(report?.sourceIdentity?.key) || !Number.isSafeInteger(sampleIndex) || sampleIndex < 0 ||
      !Array.isArray(report.recommendations) || !Array.isArray(report.selectionReceipts))
    throw new Error('Preview requires a saved source-bound discovery and audit window index')
  const admitted = report.recommendations.flatMap(row => {
    const receipt = row.selectionReceipt
    if (!receipt || !['audited-staging-recommendation','calibrated-full-file-recommendation'].includes(receipt.qualification))
      return []
    if (receipt.version !== 1 || receipt.sourceKey !== report.sourceIdentity.key || receipt.candidateKey !== row.candidateKey ||
        !report.selectionReceipts.some(saved => isDeepStrictEqual(saved, receipt)) ||
        !['mkv','mp4'].includes(receipt.outputContainer) || !isDigest(receipt.commandFingerprint) ||
        !isDigest(receipt.measurementScope) || !isDigest(receipt.auditScope) || !isDigest(receipt.auditResponseFingerprint) ||
        receipt.auditPlan?.independent !== true || !Array.isArray(receipt.auditPlan.windows))
      throw new Error('Preview selection does not match the saved source and independent audit')
    return [receipt]
  })
  const selection = admitted.find(receipt => receipt.candidateKey === candidateKey)
  const window = selection?.auditPlan.windows[sampleIndex]
  if (!selection || !window || !Number.isFinite(window.startSeconds) || window.startSeconds < 0 ||
      !Number.isFinite(window.durationSeconds) || window.durationSeconds <= 0)
    throw new Error('No qualified preview exists at the requested audit window')
  // Comparable examples must cover identical source time, never independently
  // picked scenes. A missing shared window is an explicit unavailable result.
  if (admitted.some(receipt=>!isDeepStrictEqual(receipt.auditPlan.windows[sampleIndex],window)))
    throw new Error('Qualified recommendations do not share this audit window')
  return {selection,window}
}

export function validOptimStreamPreviewReport(report, request) {
  const preview = report?.preview
  return report?.evidenceKind === 'selection-preview-v1' && matchesSource(report.sourceIdentity, request.expectedSourceKey) &&
    preview?.status === 'decoded-sample' && preview.output === request.outputPath &&
    Number.isSafeInteger(preview.outputBytes) && preview.outputBytes > 0 && isDigest(preview.sha256) &&
    preview.candidateKey === request.selection.candidateKey && preview.sampleIndex === request.sampleIndex &&
    isDeepStrictEqual(preview.window,request.selection.auditPlan.windows[request.sampleIndex]) &&
    preview.measurementScope === request.selection.measurementScope &&
    preview.auditScope === request.selection.auditScope && preview.auditResponseFingerprint === request.selection.auditResponseFingerprint &&
    preview.commandFingerprint === request.selection.commandFingerprint &&
    Number.isFinite(preview.encodingDurationMs) && preview.encodingDurationMs >= 0 &&
    preview.publicationQualified === false && preview.qualityMeasured === false &&
    report.encoding === undefined && report.selectionReceipts === undefined
}

export async function runOptimStreamSelectedPreview(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== 'preview-selection' ||
      !isDigest(request.expectedSourceKey) || request.selection?.sourceKey !== request.expectedSourceKey ||
      !Number.isSafeInteger(request.sampleIndex) || request.sampleIndex < 0 ||
      !request.selection.auditPlan?.windows?.[request.sampleIndex])
    throw new Error('OptimStream preview requires an exact source-bound selection and audit window')
  const receipt=await runRequest(executable,request,requestDirectory,{
    ...options, expectedSourceKey:request.expectedSourceKey,
    validateReceipt(value,code){
      if (validProtocol2Error(value,code,'preview-selection')) return true
      return code===0&&value?.protocolVersion===2&&value.operation==='preview-selection'&&!value.error&&
        validOptimStreamPreviewReport(value.report,request)
    },
  })
  if (receipt.report) {
    const staged=await lstat(request.outputPath,{bigint:true})
    if (!staged.isFile()||staged.size!==BigInt(receipt.report.preview.outputBytes))
      throw new Error('Preview artifact differs from its confirmed receipt')
  }
  return receipt
}

export async function runOptimStreamSelectedExecution(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== 'encode-selection' ||
      !isDigest(request.expectedSourceKey) || request.selection?.sourceKey !== request.expectedSourceKey)
    throw new Error('OptimStream selected execution requires an engine-issued source-bound receipt')
  const receipt = await runRequest(executable, request, requestDirectory, {
    ...options, expectedSourceKey: request.expectedSourceKey, maximumReceiptBytes: MAX_PROTOCOL2_RECEIPT_BYTES,
    validateReceipt(value, code) {
      if (validProtocol2Error(value, code, 'encode-selection')) return true
      const report = value?.report
      if (value?.protocolVersion !== 2 || value.operation !== 'encode-selection' || value.error ||
          !matchesSource(report?.sourceIdentity, request.expectedSourceKey)) return false
      const encoding = report.encoding
      if (code === 2) return encoding?.status !== 'verified-output'
      return code === 0 && report.selectedExecution?.candidateKey === request.selection.candidateKey &&
        report.selectedExecution.discoveryRepeated === false && report.selectedExecution.qualificationReused === true &&
        encoding?.status === 'verified-output' && encoding.output === request.outputPath &&
        Number.isSafeInteger(encoding.outputBytes) && encoding.outputBytes > 0 && isDigest(encoding.outputSha256) &&
        Number.isSafeInteger(encoding.bytesSaved) && encoding.bytesSaved > 0 &&
        BigInt(encoding.outputBytes) + BigInt(encoding.bytesSaved) === BigInt(report.sourceIdentity.bytes)
    },
  })
  if (receipt.report?.encoding?.status === 'verified-output') {
    const staged = await lstat(request.outputPath, { bigint: true })
    if (!staged.isFile() || staged.size !== BigInt(receipt.report.encoding.outputBytes))
      throw new Error('Staged output differs from the OptimStream execution receipt')
  }
  return receipt
}

function validOptimStreamCapabilitiesReport(report) {
  if (!report || typeof report.ffmpeg !== 'boolean' || !Array.isArray(report.engines) ||
      report.engines.some(engine => engine !== 'ffmpeg') || !Array.isArray(report.gpus) || !report.encodingMatrix ||
      !Array.isArray(report.encodingMatrix.devices) || !Array.isArray(report.encodingMatrix.codecs) ||
      !report.deviceEncoders || typeof report.deviceEncoders !== 'object' || Array.isArray(report.deviceEncoders)) return false
  const gpuIds = new Set()
  for (const gpu of report.gpus) {
    if (!gpu || typeof gpu.id !== 'string' || !gpu.id || gpuIds.has(gpu.id) || typeof gpu.name !== 'string' || !gpu.name ||
        !['NVIDIA', 'Intel', 'AMD', 'Apple', 'Unknown'].includes(gpu.vendor) ||
        gpu.driverVersion !== undefined && typeof gpu.driverVersion !== 'string' ||
        gpu.renderDevicePath !== undefined && typeof gpu.renderDevicePath !== 'string') return false
    gpuIds.add(gpu.id)
    const selector = gpu.encoderDeviceSelector
    if (selector !== undefined && !(selector && (
      selector.kind === 'directx' && Number.isSafeInteger(selector.index) && selector.index >= 0 &&
        typeof selector.vendorId === 'string' && /^(?:0x)?[a-f0-9]+$/i.test(selector.vendorId) &&
        typeof selector.deviceId === 'string' && /^(?:0x)?[a-f0-9]+$/i.test(selector.deviceId) ||
      selector.kind === 'nvenc' && Number.isSafeInteger(selector.index) && selector.index >= 0 ||
      selector.kind === 'drm' && typeof selector.path === 'string' && selector.path.length > 0
    ))) return false
  }
  if (report.engines.length > 1 || report.ffmpeg !== report.engines.includes('ffmpeg')) return false
  for (const [id, encoders] of Object.entries(report.deviceEncoders))
    if (!id || !Array.isArray(encoders) || encoders.some(encoder => typeof encoder !== 'string' || !encoder)) return false
  const { devices, codecs } = report.encodingMatrix
  if (devices.length !== gpuIds.size + 1 || devices[0]?.id !== 'software' || devices[0]?.kind !== 'software' ||
      devices[0]?.name !== 'Software' ||
      devices.some(device => !device || typeof device.id !== 'string' || typeof device.name !== 'string' ||
        !['software', 'hardware'].includes(device.kind)) ||
      devices.slice(1).some((device, index) => device.id !== report.gpus[index]?.id ||
        device.name !== report.gpus[index]?.name || device.kind !== 'hardware') ||
      new Set(devices.map(device => device.id)).size !== devices.length ||
      codecs.some(codec => !codec || !['h264', 'hevc', 'av1'].includes(codec.codec) || !Array.isArray(codec.capabilities) ||
        codec.capabilities.length !== devices.length || codec.capabilities.some(value => typeof value !== 'boolean')) ||
      new Set(codecs.map(codec => codec.codec)).size !== codecs.length ||
      devices.some(device => !Object.hasOwn(report.deviceEncoders, device.id)) ||
      Object.keys(report.deviceEncoders).some(id => !devices.some(device => device.id === id))) return false
  return true
}

export async function runOptimStreamCapabilities(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== 'capabilities')
    throw new Error('OptimStream capabilities require protocol 2')
  const result = await runRequest(executable, request, requestDirectory, {
    ...options, supervised: false,
    validateReceipt(value, code) {
      if (validProtocol2Error(value, code, 'capabilities')) return true
      return code === 0 && value?.protocolVersion === 2 && value.operation === 'capabilities' &&
        !value.error && isDigest(value.report?.fingerprint) && typeof value.report.detectedAt === 'string' &&
        value.report.deviceEncoders !== null && typeof value.report.deviceEncoders === 'object' &&
        !Array.isArray(value.report.deviceEncoders)
    },
  })
  if (!result.error) {
    const report = result.report
    if (!Array.isArray(report?.gpus) || !report.encodingMatrix || !Array.isArray(report.encodingMatrix.devices) ||
        !Array.isArray(report.encodingMatrix.codecs) || typeof report.ffmpeg !== 'boolean' || !Array.isArray(report.engines))
      throw new Error('OptimStream capability response is incomplete; upgrade OptimStream to provide the canonical hardware snapshot')
    if (!validOptimStreamCapabilitiesReport(report))
      throw new Error('OptimStream capability response does not match the canonical hardware snapshot contract')
  }
  return result
}

export function mergeOptimStreamSealedEvidenceBySource(existing, incoming) {
  const sourceKey = incoming.selectionReceipts[0]?.sourceKey
  if (!isDigest(sourceKey) || incoming.selectionReceipts.some(receipt => receipt.sourceKey !== sourceKey))
    throw new Error('OptimStream sealed evidence must identify one source')
  const previous = existing.find(evidence => evidence.selectionReceipts[0]?.sourceKey === sourceKey)
  if (previous) {
    if (isDeepStrictEqual(previous, incoming)) return [...existing]
    throw new Error('OptimStream issued conflicting sealed evidence for one source')
  }
  return [...existing, incoming]
}
