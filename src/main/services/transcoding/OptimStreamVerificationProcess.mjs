import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { SDR_VMAF_V1_MODEL, VMAF_SCORE_MAXIMUM } from '../OptimizationMetricContract.mjs'

const MAX_RECEIPT_BYTES = 1024 * 1024
const MAX_PROGRESS_LINE = 64 * 1024

export class OptimStreamProcessUnconfirmedError extends Error {}
let terminationFailure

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
export async function runOptimStreamVerification(executable, request, { signal, onProgress } = {}) {
  if (terminationFailure) throw terminationFailure
  signal?.throwIfAborted()
  if (!path.isAbsolute(executable) || /\.(?:cmd|bat)$/i.test(executable)) {
    throw new Error('OPTIMSTREAM_EXECUTABLE must identify an absolute executable or .mjs entry point; shell wrappers are unsupported')
  }
  const serialized = JSON.stringify(request)
  if (Buffer.byteLength(serialized) > MAX_RECEIPT_BYTES) throw new Error('OptimStream request exceeds 1 MiB')
  const requestPath = path.join(request.outputDirectory, 'optimstream-request.json')
  await writeFile(requestPath, serialized, { flag: 'wx', mode: 0o600 })
  signal?.throwIfAborted()
  const script = /\.mjs$/i.test(executable)
  return new Promise((resolve, reject) => {
    const child = spawn(script ? 'node' : executable, [...(script ? [executable] : []), '--request', requestPath, '--supervised'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
    })
    const stdout = []
    let bytes = 0, invalid, spawnError, progressFailure
    let pending = '', discardLine = false
    const decoder = new StringDecoder('utf8')
    const cancel = () => child.stdin.end()
    const abortListener = signal && addAbortListener(signal, cancel)
    // The peer may close stdin before the caller does. Wait for its receipt.
    child.stdin.on('error', () => {})
    child.once('error', error => { spawnError = error })
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > MAX_RECEIPT_BYTES) {
        invalid = new Error('OptimStream receipt exceeds 1 MiB')
        cancel()
      } else stdout.push(chunk)
    })
    child.stderr.on('data', chunk => {
      const lines = decoder.write(chunk).split('\n')
      for (const [index, line] of lines.entries()) {
        if (!discardLine && pending.length + line.length <= MAX_PROGRESS_LINE) pending += line
        else { pending = ''; discardLine = true }
        if (index === lines.length - 1) break
        if (!discardLine && onProgress) {
          let event
          try { event = JSON.parse(pending) } catch { /* diagnostics are not progress events */ }
          if (event?.event === 'verification-progress' && typeof event.phase === 'string') {
            try { onProgress(event.phase) } catch (error) { progressFailure ??= error; cancel() }
          }
        }
        pending = ''; discardLine = false
      }
    })
    child.once('close', (code, exitSignal) => {
      abortListener?.[Symbol.dispose]()
      if (spawnError && !child.pid) { reject(spawnError); return }
      let receipt
      try { receipt = JSON.parse(Buffer.concat(stdout).toString('utf8')) } catch (error) { invalid ??= error }
      if (invalid || spawnError || exitSignal || !validateReceipt(receipt, code) || receipt.error?.kind === 'termination-unconfirmed') {
        terminationFailure = new OptimStreamProcessUnconfirmedError('OptimStream termination or verification receipt could not be confirmed', {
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
