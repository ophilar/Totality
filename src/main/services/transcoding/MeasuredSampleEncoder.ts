import type { CandidateEncodingParameters } from '../MeasuredOptimizationPolicy'
import type { MeasurementProcessRunner, SampleWindow } from '../MeasuredOptimizationService'
import { PathUtils } from '../utils/PathUtils'
import { getErrorMessage } from '../utils/errorUtils'
import { MediaProcessExitError, hasMediaInfrastructureFailure } from './OptimStreamMediaProcess'
import { CandidateMeasurementError, UnsupportedEncoderControlError } from './CandidateMeasurementError'

export interface SampleEncoderRequest {
  readonly binary: string
  readonly candidate: CandidateEncodingParameters
  readonly template: string[]
  readonly inputPath: string
  readonly window: SampleWindow
  readonly signal?: AbortSignal
}

/** Sample-only adapter: the caller owns paths, measurement, qualification and
 * cleanup. A replacement must verify the requested controls and identify its
 * executable/configuration before its observations can be reused. */
export interface MeasuredSampleEncoder {
  fingerprint(binary: string, signal?: AbortSignal): Promise<string>
  verify(request: SampleEncoderRequest & { signal: AbortSignal }): Promise<void>
  encode(request: SampleEncoderRequest & { outputPath: string }): Promise<{ args: string[]; encodingDurationMs: number }>
}

export function buildMeasuredCandidateArgs(template: string[], inputPath: string, outputPath: string, window: SampleWindow): string[] {
  const args = template.map(arg => arg === '<input>' ? PathUtils.sanitizeAbsolutePath(inputPath) : arg === '<output>' ? outputPath : arg)
  for (let index = args.length - 1; index > 0; index--) {
    if (args[index] === '0:t?' && args[index - 1] === '-map') args.splice(index - 1, 2)
  }
  const inputIndex = args.indexOf('-i')
  args.splice(inputIndex, 0, '-ss', String(window.startSeconds))
  const trim = `trim=duration=${window.durationSeconds},setpts=PTS-STARTPTS`
  const filterIndex = args.indexOf('-vf')
  if (filterIndex >= 0) args[filterIndex + 1] = `${trim},${args[filterIndex + 1]}`
  else args.splice(args.length - 1, 0, '-vf', trim)
  args.splice(args.length - 1, 0, '-an', '-sn', '-dn', '-enc_time_base:v:0', 'demux')
  return args
}

export async function verifyOptimStreamEncoderFrameProduction(
  runner: MeasurementProcessRunner, binary: string, template: string[], inputPath: string, window: SampleWindow,
  signal: AbortSignal,
): Promise<void> {
  // A synthetic input does not produce hardware surfaces for real-input
  // QSV/D3D11 paths. Probe exactly the requested sample path, without an artifact.
  const args = buildMeasuredCandidateArgs(template, inputPath, '-', window).slice(0, -1)
  let progress: string
  try {
    progress = await runner.run(binary, ['-v', 'warning', '-xerror', ...args,
      '-frames:v', '36', '-progress', 'pipe:1', '-f', 'null', '-'], signal)
  } catch (error) {
    if (!(error instanceof MediaProcessExitError) || error.code === null || hasMediaInfrastructureFailure(error.stderr)) throw error
    // Only an explicit NVENC capability message for a requested control
    // is independent of the CQ coordinate. Generic initialization failures,
    // busy devices, driver failures and zero-frame exits are inconclusive.
    if (template.includes('-weighted_pred') && template[template.indexOf('-weighted_pred') + 1] === '1' &&
        /\[(?:av1|hevc|h264)_nvenc @ [^\]\r\n]+\]\s*Weighted Prediction not supported\s*(?:\r?\n|$)/i.test(error.stderr)) {
      throw new UnsupportedEncoderControlError(error)
    }
    throw new CandidateMeasurementError(error)
  }
  if (!/^frame=[ \t]*[1-9]\d*[ \t]*\r?$/m.test(progress)) throw new CandidateMeasurementError('Encoder preflight did not produce a frame')
}

export function verifyQsvQualityMode(diagnostics: string, expectedQuality: number): void {
  const rateControl = diagnostics.match(/RateControlMethod:\s*(\w+)/)?.[1]
  if (rateControl !== 'ICQ' && rateControl !== 'LA_ICQ') {
    throw new Error(`QSV initialized ${rateControl ?? 'an unknown rate-control mode'} instead of the configured quality mode`)
  }
  const actualQuality = Number(diagnostics.match(/ICQQuality:\s*(\d+)/)?.[1])
  if (actualQuality !== expectedQuality) {
    throw new Error(`QSV initialized quality ${Number.isFinite(actualQuality) ? actualQuality : 'unknown'} instead of ${expectedQuality}`)
  }
}

/** Native FFmpeg adapter shared by CLI and desktop. */
export class FfmpegMeasuredSampleEncoder implements MeasuredSampleEncoder {
  constructor(private readonly runner: MeasurementProcessRunner) {}

  async fingerprint(binary: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    // The service already fingerprints this same FFmpeg binary for scoring.
    // Explicit adapter injection adds this implementation identity to that scope.
    return JSON.stringify(['ffmpeg-measured-sample-v1', await this.runner.run(binary, ['-version'], signal)])
  }

  verify(request: SampleEncoderRequest & { signal: AbortSignal }): Promise<void> {
    return verifyOptimStreamEncoderFrameProduction(this.runner, request.binary, request.template,
      request.inputPath, request.window, request.signal)
  }

  async encode(request: SampleEncoderRequest & { outputPath: string }) {
    request.signal?.throwIfAborted()
    const args = buildMeasuredCandidateArgs(request.template, request.inputPath, request.outputPath, request.window)
    if (request.candidate.encoder.startsWith('qsv')) args.unshift('-v', 'verbose')
    const encodingStartedAt = performance.now()
    let diagnostics: string
    try {
      diagnostics = await this.runner.run(request.binary, args, request.signal)
    } catch (error) {
      const stderr = typeof error === 'object' && error && 'stderr' in error ? String(error.stderr) : getErrorMessage(error)
      const qsvInitializationFailure = request.candidate.encoder.startsWith('qsv') &&
        error instanceof MediaProcessExitError && error.code !== null &&
        /\[QSV @ [^\]\r\n]+\]\s*Error creating a MFX session:\s*-9\b/i.test(stderr)
      if (!hasMediaInfrastructureFailure(stderr) && (qsvInitializationFailure ||
          /(Error (initializing|while opening) (the )?(output stream|encoder|output encoder)|Error setting option|Unrecognized option|Undefined constant or missing)/i.test(stderr))) {
        throw new CandidateMeasurementError(error)
      }
      throw error
    }
    const encodingDurationMs = performance.now() - encodingStartedAt
    if (request.candidate.encoder.startsWith('qsv')) {
      try { verifyQsvQualityMode(diagnostics, request.candidate.quality) }
      catch (error) { throw new CandidateMeasurementError(error) }
    }
    return { args, encodingDurationMs }
  }
}
