import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { writeFile, lstat, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { hashOptimStreamSourceIdentity, sameOptimStreamSourceStat, candidateEncodingKey } from './OptimStreamSourceIdentity.mjs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { SDR_VMAF_V1_MODEL, VMAF_SCORE_MAXIMUM } from '../OptimizationMetricContract.mjs'

const MAX_RECEIPT_BYTES = 1024 * 1024
const MAX_PROTOCOL2_RECEIPT_BYTES = 32 * MAX_RECEIPT_BYTES
const MAX_PROGRESS_LINE = 8 * 1024 * 1024

export class OptimStreamProcessUnconfirmedError extends Error {}
let terminationFailure

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function validScores(value) {
  return value && [value.vmafMean, value.vmafP5].every(score => Number.isFinite(score) && score >= 0 && score <= VMAF_SCORE_MAXIMUM) &&
    Number.isFinite(value.cambiMean) && value.cambiMean >= 0 &&
    Number.isSafeInteger(value.sampleCount) && value.sampleCount > 0 &&
    Number.isSafeInteger(value.frameCount) && value.frameCount >= value.sampleCount
}

function validateReceipt(value, code) {
  if (value?.protocolVersion !== 1 || value.operation !== 'verify-output') return false
  if (code === 0) return !value.error && validScores(value.report) && validScores(value.report.matchedFinalist) &&
    value.report.vmafModel === SDR_VMAF_V1_MODEL && value.report.vmafMaximum === VMAF_SCORE_MAXIMUM &&
    value.report.comparison === 'no-observed-regression-on-matched-finalist-windows'
  return code === 1 && !value.report && ['verification-failed', 'quality-regression', 'cancelled', 'termination-unconfirmed'].includes(value.error?.kind) &&
    typeof value.error.message === 'string' && value.error.message.length > 0
}

/** The caller owns a private request directory and staging; only a terminal
 * receipt from the installed optimizer permits cleanup after process exit. */
export function runOptimStreamVerification(executable, request, { signal, onProgress } = {}) {
  return runRequest(executable, request, request.outputDirectory, { signal, onProgress, validateReceipt })
}

async function runRequest(executable, request, requestDirectory, { signal, onProgress, onEvent, validateReceipt, supervised = true, maximumReceiptBytes = MAX_RECEIPT_BYTES }) {
  if (terminationFailure) throw terminationFailure
  signal?.throwIfAborted()
  if (!path.isAbsolute(executable) || /\.(?:cmd|bat)$/i.test(executable)) {
    throw new Error('OPTIMSTREAM_EXECUTABLE must identify an absolute executable or .mjs entry point; shell wrappers are unsupported')
  }
  const serialized = JSON.stringify(request)
  const maximumRequestBytes = request.reviewResume ? 32 * MAX_RECEIPT_BYTES : MAX_RECEIPT_BYTES
  if (Buffer.byteLength(serialized) > maximumRequestBytes) throw new Error('OptimStream request exceeds ' + maximumRequestBytes / MAX_RECEIPT_BYTES + ' MiB')
  const requestPath = path.join(requestDirectory, 'optimstream-request-' + randomUUID() + '.json')
  await writeFile(requestPath, serialized, { flag: 'wx', mode: 0o600 })
  signal?.throwIfAborted()
  const script = /\.mjs$/i.test(executable)
  return new Promise((resolve, reject) => {
    const child = spawn(script ? 'node' : executable, [...(script ? [executable] : []), '--request', requestPath, ...(supervised ? ['--supervised'] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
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
      if (bytes > maximumReceiptBytes) {
        invalid = new Error('OptimStream receipt exceeds ' + maximumReceiptBytes / MAX_RECEIPT_BYTES + ' MiB')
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
        if (discardLine && onEvent) {
          progressFailure ??= new Error('Oversized OptimStream review event')
          cancel()
        }
        if (!discardLine && !progressFailure && !signal?.aborted) {
          let event
          try { event = JSON.parse(pending) } catch { /* diagnostics are not progress events */ }
          if ((event?.event === 'verification-progress' || event?.event === 'optimization-progress' && request.protocolVersion === 2) && typeof event.phase === 'string') {
            lastProgressPhase = event.phase.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160)
            try { await onProgress?.(event.phase) } catch (error) { progressFailure ??= error; cancel() }
          } else if (onEvent && typeof event?.event === 'string' && event.event.startsWith('review-')) {
            try {
              const blockers = await onEvent(event)
              if (!signal?.aborted) await new Promise((resolve, reject) => child.stdin.write(JSON.stringify({
                sequence: event.sequence, ...(blockers === undefined ? {} : { blockers }),
              }) + '\n', error => error ? reject(error) : resolve()))
            } catch (error) { progressFailure ??= error; cancel() }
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
        try { receipt = JSON.parse(Buffer.concat(stdout).toString('utf8')) } catch (error) { invalid = error }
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


/** Protocol 2 leaves solver, measurements and selected encoding with the engine.
 * During the coordinated cutover only, the protocol-1 entry points below remain
 * for the still-unmigrated review callers. Do not translate old approvals. */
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
          !['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(receipt.qualification)) return false
      selections.push(receipt)
    }
  }
  return isDeepStrictEqual(report.selectionReceipts ?? [], selections)
}

export function runOptimStreamDiscovery(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== undefined || request.outputPath !== undefined ||
      request.reviewDirectory !== undefined || request.solverKind !== undefined)
    throw new Error('OptimStream discovery requires an ordinary protocol-2 source request')
  return runRequest(executable, request, requestDirectory, {
    ...options, maximumReceiptBytes: MAX_PROTOCOL2_RECEIPT_BYTES,
    validateReceipt: (value, code) => validDiscovery(value, code, request),
  })
}

export async function runOptimStreamSelectedExecution(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== 'encode-selection' ||
      !isDigest(request.expectedSourceKey) || request.selection?.sourceKey !== request.expectedSourceKey)
    throw new Error('OptimStream selected execution requires an engine-issued source-bound receipt')
  const receipt = await runRequest(executable, request, requestDirectory, {
    ...options, maximumReceiptBytes: MAX_PROTOCOL2_RECEIPT_BYTES,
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
        Number.isSafeInteger(encoding.outputBytes) && encoding.outputBytes > 0 &&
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

export function runOptimStreamCapabilities(executable, request, requestDirectory, options = {}) {
  if (request.protocolVersion !== 2 || request.operation !== 'capabilities')
    throw new Error('OptimStream capabilities require protocol 2')
  return runRequest(executable, request, requestDirectory, {
    ...options, supervised: false,
    validateReceipt(value, code) {
      if (validProtocol2Error(value, code, 'capabilities')) return true
      return code === 0 && value?.protocolVersion === 2 && value.operation === 'capabilities' &&
        !value.error && isDigest(value.report?.fingerprint) && typeof value.report.detectedAt === 'string' &&
        value.report.deviceEncoders !== null && typeof value.report.deviceEncoders === 'object' &&
        !Array.isArray(value.report.deviceEncoders)
    },
  })
}

/** Admit only source-bound, acknowledged artifacts. The caller owns the
 * existing review checkpoint store and all target-specific playback checks. */
export async function runOptimStreamReview(executable, request, requestDirectory, callbacks) {
  const { signal, onProgress, onSourcePrepared, onMeasuredSample, onMeasuredCandidates, validateSample } = callbacks
  if (!isDigest(request.expectedSourceSha256) || !Number.isSafeInteger(request.measurementVersion) || !Number.isSafeInteger(request.searchVersion))
    throw new Error('Review requires an exact source and measurement version')
  const root = await realpath(request.reviewDirectory)
  if (!(await lstat(request.reviewDirectory)).isDirectory()) throw new Error('Review root is not an ordinary directory')
  const candidates = new Map(), samples = new Map(), resumedKeys = new Set(), updatedResumeKeys = new Set()
  let directory, scope, sequence = 0, preparationSeen = false, resumeAdmitted = false
  const bind = value => value?.sourceIdentity?.sha256 === request.expectedSourceSha256 &&
    value.measurementVersion === request.measurementVersion && value.searchVersion === request.searchVersion && isDigest(value.measurementScope) &&
    (scope === undefined || value.measurementScope === scope)
  async function checkFile(file, expectedDigest, phase = 'tuning') {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Review sample path is invalid')
    const parent = phase === 'resume' ? path.dirname(file) : phase === 'audit' ? path.join(directory, 'audit') : directory
    const relative = path.relative(root, file)
    if (path.dirname(file) !== parent || !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        !isDigest(expectedDigest) || await realpath(parent) !== parent || await realpath(file) !== file)
      throw new Error('Review sample path or digest is invalid')
    const before = await lstat(file, { bigint: true })
    if (!before.isFile() || before.size <= 0n) throw new Error('Review sample is not a regular media file')
    const identity = await hashOptimStreamSourceIdentity(file, before, signal)
    if (identity.sha256 !== expectedDigest) throw new Error('Review sample digest mismatch')
    return before
  }
  const onEvent = async event => {
    signal?.throwIfAborted()
    if (event.protocolVersion !== 1 || event.sequence !== ++sequence || !bind(event))
      throw new Error('Review event does not match the requested source or sequence')
    if (event.event === 'review-started') {
      if (directory || typeof event.directory !== 'string' || path.dirname(event.directory) !== root ||
          !path.basename(event.directory).startsWith('optimstream-review-') ||
          await realpath(event.directory) !== event.directory || !(await lstat(event.directory)).isDirectory() ||
          !Array.isArray(event.windows) || event.windows.length !== request.samplePositions.length)
        throw new Error('Invalid review workspace or window plan')
      directory = event.directory
      scope = event.measurementScope
      return
    }
    if (!directory || event.directory !== directory) throw new Error('Review event changed its workspace')
    switch (event.event) {
      case 'review-progress':
        if (typeof event.stage !== 'string') throw new Error('Invalid review progress')
        await onProgress?.(event.stage)
        return
      case 'review-source-prepared':
        if (preparationSeen || !Array.isArray(event.preparation?.samples) ||
            event.preparation.samples.length !== request.samplePositions.length)
          throw new Error('Invalid review source preparation')
        await onSourcePrepared(event.preparation)
        preparationSeen = true
        return
      case 'review-resume-admitted': {
        const checkpoint = request.reviewResume?.checkpoint
        if (!preparationSeen || resumeAdmitted || !checkpoint || candidates.size || samples.size ||
            event.candidateCount !== checkpoint.candidates.length)
          throw new Error('Unexpected review resume admission')
        for (const [index, old] of checkpoint.candidates.entries()) {
          const { finalistValidation: _oldFinalist, searchSummary: _oldSearch, ...candidate } = old
          const key = candidateEncodingKey(candidate)
          if (candidates.has(key)) throw new Error('Duplicate resumed candidate')
          let bytes = 0
          for (const [sampleIndex, file] of candidate.samplePaths.entries()) {
            if (samples.has(file)) throw new Error('Duplicate resumed sample')
            const sha256 = checkpoint.sampleHashes[index][sampleIndex]
            const stat = await checkFile(file, sha256, 'resume')
            const outputBytes = Number(stat.size)
            bytes += outputBytes
            samples.set(file, { sample: { ...candidate, sampleIndex, samplePath: file, outputBytes }, sha256, resumed: true })
          }
          if (bytes !== candidate.outputBytes) throw new Error('Resumed candidate byte count mismatch')
          candidates.set(key, candidate)
          resumedKeys.add(key)
        }
        const partialSamples = checkpoint.partialSamples ?? []
        if ((event.partialSampleCount ?? 0) !== partialSamples.length)
          throw new Error('Resumed partial sample count mismatch')
        for (const [index, sample] of partialSamples.entries()) {
          if (samples.has(sample.samplePath) || candidates.has(candidateEncodingKey(sample)))
            throw new Error('Duplicate or completed partial sample')
          const sha256 = checkpoint.partialSampleHashes[index]
          const stat = await checkFile(sample.samplePath, sha256, 'resume')
          if (BigInt(sample.outputBytes) !== stat.size) throw new Error('Resumed partial sample byte count mismatch')
          samples.set(sample.samplePath, { sample, sha256, resumed: true })
        }
        if (event.sampleCount !== samples.size) throw new Error('Resumed sample count mismatch')
        resumeAdmitted = true
        return
      }
      case 'review-sample-scored': {
        const sample = event.sample
        if (!preparationSeen || !sample || !Number.isInteger(sample.sampleIndex) || sample.sampleIndex < 0 ||
            sample.sampleIndex >= request.samplePositions.length || samples.has(sample.samplePath))
          throw new Error('Unexpected review sample checkpoint')
        const before = await checkFile(sample.samplePath, event.sha256)
        if (BigInt(sample.outputBytes) !== before.size) throw new Error('Review sample byte count mismatch')
        const persistedHash = await onMeasuredSample(sample)
        if (persistedHash !== event.sha256 || !sameOptimStreamSourceStat(before, await lstat(sample.samplePath, { bigint: true })))
          throw new Error('Persisted review sample differs from its measured receipt')
        samples.set(sample.samplePath, { sample, sha256: event.sha256 })
        return
      }
      case 'review-validate-sample': {
        if (!['tuning', 'audit', 'resume'].includes(event.phase) ||
            event.phase !== 'audit' && samples.get(event.samplePath)?.sha256 !== event.sha256 ||
            event.phase === 'resume' && !samples.get(event.samplePath)?.resumed)
          throw new Error('Review playback validation lacks a scored sample receipt')
        const before = await checkFile(event.samplePath, event.sha256, event.phase)
        const blockers = await validateSample(event.samplePath, signal)
        if (!Array.isArray(blockers) || blockers.some(value => typeof value !== 'string') ||
            !sameOptimStreamSourceStat(before, await lstat(event.samplePath, { bigint: true })))
          throw new Error('Invalid review playback findings or changed sample')
        return blockers
      }
      case 'review-candidates-measured':
        if (!preparationSeen || !Array.isArray(event.candidates)) throw new Error('Missing review candidate evidence')
        for (const candidate of event.candidates) {
          const key = candidateEncodingKey(candidate)
          const prior = candidates.get(key)
          if (event.resumed === true) {
            if (!resumedKeys.has(key) || updatedResumeKeys.has(key) || !prior)
              throw new Error('Unrecognized resumed candidate update')
            const { playbackBlockers: _priorBlockers, ...priorEvidence } = prior
            const { playbackBlockers: _newBlockers, ...newEvidence } = candidate
            if (!isDeepStrictEqual(priorEvidence, newEvidence)) throw new Error('Resumed candidate measurement was modified')
            updatedResumeKeys.add(key)
          } else if (prior) throw new Error('Duplicate measured candidate')
          if (!Array.isArray(candidate.samplePaths) || !candidate.samplePaths.length ||
              new Set(candidate.samplePaths).size !== candidate.samplePaths.length ||
              candidate.samplePaths.some((file, index) => {
                const sample = samples.get(file)?.sample
                return !sample || sample.sampleIndex !== index || candidateEncodingKey(sample) !== key
              }) || candidate.samplePaths.reduce((sum, file) => sum + samples.get(file).sample.outputBytes, 0) !== candidate.outputBytes)
            throw new Error('Review candidate does not match its acknowledged samples')
          candidates.set(key, candidate)
        }
        await onMeasuredCandidates([...candidates.values()], false)
        return
      default: throw new Error('Unknown OptimStream review event')
    }
  }
  const receipt = await runRequest(executable, request, requestDirectory, { signal, onEvent, validateReceipt(value, code) {
    if (value?.protocolVersion !== 1 || value.operation !== 'review') return false
    if (code === 1) return !value.report && ['review-failed', 'cancelled', 'termination-unconfirmed'].includes(value.error?.kind) &&
      typeof value.error.message === 'string' && value.error.message.length > 0
    return [0, 2].includes(code) && !value.error && value.report && typeof value.report.decision === 'string'
  } })
  if (receipt.error) throw new Error(receipt.error.message)
  const report = receipt.report
  if (!directory || !bind(report) || (request.reviewResume && (!resumeAdmitted || updatedResumeKeys.size !== resumedKeys.size)) || report.reviewArtifacts?.directory !== directory ||
      report.reviewArtifacts.sampleCount !== samples.size ||
      report.hardwareSnapshotFingerprint !== request.expectedCapabilityFingerprint ||
      report.measurementFingerprint !== request.expectedMeasurementFingerprint ||
      report.maximumOutputBytesPerSecond !== request.videoRateCeiling)
    throw new Error('Final review report differs from acknowledged evidence')
  const coverage = report.catalogueCoverage
  if (!coverage || !Number.isSafeInteger(coverage.total) || coverage.total < 1 ||
      !Number.isSafeInteger(coverage.resolved) || coverage.resolved < 0 || coverage.resolved > coverage.total)
    throw new Error('Invalid review search coverage')
  const complete = report.partial === false && coverage.resolved === coverage.total &&
    coverage.unsupportedCount === 0 && report.probeFailureCount === 0
  await onMeasuredCandidates([...candidates.values()], complete)
  return { report, candidates: [...candidates.values()] }
}
