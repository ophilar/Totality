import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { PathUtils } from './utils/PathUtils'
import { APP_CONFIG } from '@main/config'
import { candidateEncodingKey, findLongestContinuousLowVmafRun, getImpossibleQualityReason, structuralVmafForRanking, VMAF_LOW_PERCENTILE, type CandidateEncodingParameters, type MeasuredCandidate, type MeasuredCandidateSample, type GrainSourceEvidence, type GrainWindowEvidence, type Av1SynthesisEvidence, type OptimizationQualityProfile } from './MeasuredOptimizationPolicy'
import { getErrorMessage } from './utils/errorUtils'
import { requireFfmpegFilters, parseFfmpegFilterNames, ffmpegVersionEvidence } from './transcoding/FfmpegFilterCapabilities'
import { ensureOptimStreamWindowsAffinity, withOptimStreamCpuBudget, withSingleThreadX265Pool } from './transcoding/FfmpegCpuBudget'
import { isMediaDecodeFailure, MediaProcessExitError, OptimStreamTerminationError, runOptimStreamMediaProcess } from './transcoding/OptimStreamMediaProcess'
export { runOptimStreamMediaProcess, withSingleThreadX265Pool }
export { isMediaDecodeFailure } from './transcoding/OptimStreamMediaProcess'
export { OptimStreamTerminationError, MediaProcessExitError }
import { LEGACY_VMAF_AUDIT, LEGACY_VMAF_MODEL, SDR_VMAF_V1_MODEL, HDR_VMAF_V1_MODEL, VMAF_SCORE_MAXIMUM, resolveOptimizationMetricBasis, assessOptimizationMetricBasis, OptimizationMetricEligibilityError, sameOptimizationMetricContract, type OptimizationMetricBasis } from './OptimizationMetricBasis'
export { resolveOptimizationMetricBasis, type OptimizationMetricBasis } from './OptimizationMetricBasis'

import { CandidateMeasurementError } from './transcoding/CandidateMeasurementError'
import { buildMeasuredCandidateArgs, FfmpegMeasuredSampleEncoder, type MeasuredSampleEncoder } from './transcoding/MeasuredSampleEncoder'
import { FfmpegFrameMetricScorer, type FrameMetricScorer, type VmafScoringOptions } from './transcoding/FrameMetricScorer'
export { buildMeasuredCandidateArgs, verifyOptimStreamEncoderFrameProduction, verifyQsvQualityMode } from './transcoding/MeasuredSampleEncoder'
import { hashOptimStreamSourceIdentity, sameOptimStreamSourceStat } from './transcoding/OptimStreamSourceIdentity.mjs'
import { GRAIN_REMOVAL_FILTER, GRAIN_REMOVAL_FILTER_NAME } from './transcoding/GrainPolicy'
import { detectSourceNoise } from './SourceNoiseDetector'
import { isNativeGrainControl } from './transcoding/OptimizationEncoderPolicy'
import { independentValidationPlan, COMPLETED_OUTPUT_VALIDATION_POSITIONS } from './OptimizationFinalistValidation.mjs'
import { planMeasuredSampleWindows, planTuningWindows, resolveMeasuredSampleWindows, type SampleWindow, type SampleWindowPlanRequest, type TuningWindowPlanner } from './transcoding/MeasuredSamplePlan'
export { planMeasuredSampleWindows, type SampleWindow } from './transcoding/MeasuredSamplePlan'
export { CandidateMeasurementError }

export interface MeasurementProcessRunner {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

export class ChildProcessMeasurementRunner implements MeasurementProcessRunner {
  async run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string> {
    signal?.throwIfAborted()
    await ensureOptimStreamWindowsAffinity()
    signal?.throwIfAborted()
    const { stdout, stderr } = await runOptimStreamMediaProcess(
      PathUtils.resolveExecutablePath(binary), withOptimStreamCpuBudget(args), signal, cwd,
    )
    return stdout + stderr
  }
}

/** Ephemeral per-file reference cache; never serialize paths into observations.
 * A failed equivalence check is also memoized for this operation. */
export function createMeasurementReferenceCache(root: string) {
  const directories = new Set<string>()
  const entries = new Map<string, Promise<{ file: string; identity: import('node:fs').BigIntStats } | undefined>>()
  type FrameScores = Awaited<ReturnType<FrameMetricScorer['score']>>
  // Scores belong to this operation's exact, verified reference windows, not
  // candidate coordinates. Never use a response fingerprint as content proof.
  const scores = new Map<string, FrameScores>()
  return {
    async get(key: string, prepare: (file: string) => Promise<boolean>): Promise<string | undefined> {
      let entry = entries.get(key)
      if (!entry) {
        entry = (async () => {
          const directory = await fs.mkdtemp(path.join(root, '.reference-'))
          directories.add(directory)
          const file = path.join(directory, 'reference.mkv')
          if (!await prepare(file)) return undefined
          return { file, identity: await fs.lstat(file, { bigint: true }) }
        })()
        entries.set(key, entry)
      }
      const result = await entry
      if (!result) return undefined
      if (!sameOptimStreamSourceStat(result.identity, await fs.lstat(result.file, { bigint: true }))) {
        throw new Error('Verified reference clip changed during measurement')
      }
      return result.file
    },
    async score(referenceKey: string, artifactSha256: string, kind: 'primary' | 'structural',
      measure: () => Promise<FrameScores>): Promise<{ scores: FrameScores; reused: boolean }> {
      const key = JSON.stringify([referenceKey, artifactSha256, kind])
      const existing = scores.get(key)
      if (existing) return { scores: structuredClone(existing), reused: true }
      const measured = await measure()
      scores.set(key, structuredClone(measured))
      return { scores: measured, reused: false }
    },
    async dispose() {
      for (const directory of directories) await fs.rm(directory, { recursive: true, force: true })
      directories.clear()
      entries.clear()
      scores.clear()
    },
  }
}

export interface MeasuredSampleRequest {
  referenceClips?: ReturnType<typeof createMeasurementReferenceCache>
  metricMode?: 'automatic' | 'legacy-audit'
  /** Extra model evidence only. Never changes quality selection or cached approval. */
  includeSdrV1Diagnostic?: boolean
  /** Retain compact primary score summaries for later matched finalist diagnostics. */
  captureQualityWindows?: boolean
  sourceSha256?: string
  inputPath: string
  outputDirectory: string
  durationMs: number
  outputExtension?: string
  referenceFilter?: string
  referenceInputArgs?: string[]
  sourcePreparation?: MeasurementSourcePreparation
  onSourcePrepared?: (preparation: MeasurementSourcePreparation) => Promise<void>
  qualityProfile?: OptimizationQualityProfile
  signal?: AbortSignal
  onProgress?: (phase: string) => Promise<void> | void
  validateSample?: (filePath: string) => Promise<string[]>
  /** Fresh standalone samples: combine bounded inspection with strict full-stream decode. */
  onSampleSoftwareDecode?: (receipt: { sampleIndex: number; status: 'passed' | 'failed'; wallMs: number }) => void
  previouslyMeasuredSamples?: MeasuredCandidateSample[]
  onSampleMeasured?: (sample: MeasuredCandidateSample) => Promise<void>
  /** Read-only diagnostics, including censored/savings-pruned runs. */
  onSampleScored?: (sample: MeasuredCandidateSample) => void
  allowSdrBitDepthChange?: boolean
  onCandidateMeasured?: (candidates: MeasuredCandidate[], complete: boolean) => Promise<void>
  /** Calibration consumes statistics only; samples may be released after each candidate. */
  retainSamples?: boolean
  candidates: Array<MeasuredCandidate & { ffmpegArgs: string[] }>
  sampleDurationSeconds?: number
  samplePositions?: readonly number[]
  /** Explicit resolved tuning windows; independent audits use the standard plan. */
  sampleWindows?: readonly SampleWindow[]
  /** CLI sampled-projection pruning only; must not populate scored caches. */
  maximumSampleOutputBytesPerSecond?: number
}
export interface SampledSavingsRejection extends CandidateEncodingParameters {
  reason: 'sampled-projection-proven-no-savings'
  prefixOutputBytes: number
  plannedSampleDurationSeconds: number
  maximumSampleOutputBytesPerSecond: number
  encodedWindows: number
  scoredWindows: number
}

export interface MeasuredSampleResult {
  metricBasis: OptimizationMetricBasis
  sdrV1Diagnostics?: Array<{ candidateKey: string; sampleIndex: number; frames: number; model: typeof SDR_VMAF_V1_MODEL_VERSION; vmafMean: number; vmafP5: number; cambiMean: number; acceptanceEvaluated: false }>
  candidates: MeasuredCandidate[]
  vmafAvailable: boolean
  cambiAvailable: boolean
  sampledSavingsRejections?: SampledSavingsRejection[]
}

/** Exact lower bound for an unchanged sampled projection, not a full-file prediction. */
export function isSampledSavingsImpossible(prefixOutputBytes: number, plannedSampleDurationSeconds: number, maxBytesPerSecond?: number): boolean {
  return Number.isSafeInteger(prefixOutputBytes) && prefixOutputBytes >= 0 &&
    Number.isFinite(plannedSampleDurationSeconds) && plannedSampleDurationSeconds > 0 &&
    maxBytesPerSecond !== undefined && Number.isFinite(maxBytesPerSecond) && maxBytesPerSecond > 0 &&
    prefixOutputBytes / plannedSampleDurationSeconds > maxBytesPerSecond
}

export function findReusableMeasuredSample(
  samples: MeasuredCandidateSample[],
  candidate: Pick<MeasuredCandidate, 'encoder' | 'gpuId' | 'preset' | 'quality' | 'measuredRateControlMode' | 'measuredBitDepth' | 'measuredEncoderControl'>,
  sampleIndex: number,
  expectedFrames?: number,
): MeasuredCandidateSample | undefined {
  return samples.find(saved => !saved.screeningOnly && candidateEncodingKey(saved) === candidateEncodingKey(candidate) && saved.sampleIndex === sampleIndex &&
    (expectedFrames === undefined || (saved.vmafScores.length === expectedFrames && saved.cambiScores.length === expectedFrames)))
}

/** A fixed-width, filesystem-safe identity for samples and their metric logs. */
export function measuredSampleStem(candidate: Pick<MeasuredCandidate, 'encoder' | 'gpuId' | 'preset' | 'quality' | 'measuredRateControlMode' | 'measuredBitDepth' | 'measuredEncoderControl'>, sampleIndex: number): string {
  return `${createHash('sha256').update(candidateEncodingKey(candidate)).digest('hex')}-${sampleIndex}`
}

export interface OutputQualityVerificationRequest {
  samplePositions?: readonly number[]
  approvedFinalist?: NonNullable<MeasuredCandidate['finalistValidation']>
  sourcePath: string
  outputPath: string
  outputDirectory: string
  durationMs: number
  qualityProfile: OptimizationQualityProfile
  referenceFilter?: string
  referenceInputArgs?: string[]
  signal?: AbortSignal
  onProgress?: (phase: string) => Promise<void> | void
}

export function summarizeFrameScores(vmafScores: readonly number[], cambiScores: readonly number[]) {
  if (!vmafScores.length || vmafScores.length !== cambiScores.length ||
      vmafScores.some(score => !Number.isFinite(score) || score < 0 || score > VMAF_MAXIMUM) ||
      cambiScores.some(score => !Number.isFinite(score) || score < 0)) {
    throw new Error('Measured frame scores are incomplete or outside the model range')
  }
  return { vmafMean: vmafScores.reduce((sum, score) => sum + score, 0) / vmafScores.length,
    vmafP5: [...vmafScores].sort((a, b) => a - b)[Math.floor(vmafScores.length * VMAF_LOW_PERCENTILE)],
    cambiMean: cambiScores.reduce((sum, score) => sum + score, 0) / cambiScores.length }
}

type QualityScores = Pick<MeasuredCandidate, 'vmafMean' | 'vmafP5' | 'cambiMean'>

function qualityScoreDelta(actual: QualityScores, approved: QualityScores): QualityScores {
  return {
    vmafMean: actual.vmafMean - approved.vmafMean,
    vmafP5: actual.vmafP5 - approved.vmafP5,
    cambiMean: actual.cambiMean - approved.cambiMean,
  }
}

/** A comparable full encode lost quality on the same audit frames.
 * Contract, timing, infrastructure and cancellation failures are not this evidence. */
export class FullOutputQualityRegressionError extends Error {}

export interface OutputQualityVerificationResult {
  vmafModel: OptimizationMetricBasis['model']
  vmafMaximum: typeof VMAF_MAXIMUM
  vmafMean: number
  vmafP5: number
  cambiMean: number
  sampleCount: number
  frameCount: number
  matchedFinalist?: { vmafMean: number; vmafP5: number; cambiMean: number; sampleCount: number; frameCount: number }
  comparison?: 'no-observed-regression-on-matched-finalist-windows'
}

export const VMAF_MODEL_VERSION = LEGACY_VMAF_MODEL
export const SDR_VMAF_V1_MODEL_VERSION = SDR_VMAF_V1_MODEL
export const VMAF_MAXIMUM = VMAF_SCORE_MAXIMUM
export const HDR_VMAF_MODEL_VERSION = HDR_VMAF_V1_MODEL

function planDisjointAssessmentWindows(durationMs: number, positions: readonly number[], sampleDurationSeconds: number) {
  const plan = independentValidationPlan({ planMeasuredSampleWindows }, durationMs, positions, sampleDurationSeconds, [])
  // Never double-count overlapping windows. A full short clip fits the same aggregate sample budget.
  if (!plan.independent && durationMs / 1000 > sampleDurationSeconds * positions.length) {
    throw new Error('Completed-output assessment windows overlap; select disjoint positions')
  }
  return { windows: plan.independent ? plan.windows : [{ startSeconds: 0, durationSeconds: durationMs / 1000 }],
    windowCoverage: plan.independent ? 'disjoint-samples' as const : 'full-short-clip' as const }
}

/** Native showinfo evidence only: an absent printed record does not establish
 * absence of grain parameters on a build that does not print that side data. */
function signalledAv1GrainFrames(output: string) {
  return output.split(/\r?\n/).filter(line =>
    /showinfo/i.test(line) && /side data\s*-\s*film grain parameters:\s*type av1\b/i.test(line)).length
}

export function inspectGrainShowinfo(output: string, frameLines: readonly string[]): { frameChecksums: string[]; observedAv1GrainSideDataRecords: number } {
  const frameChecksums = frameLines.map(line => line.match(/\bchecksum:([0-9a-f]{8})\b/i)?.[1]?.toUpperCase() ?? '')
  if (frameChecksums.some(checksum => !checksum)) throw new Error('Grain diagnostic requires native decoded-frame checksums')
  const observedAv1GrainSideDataRecords = signalledAv1GrainFrames(output)
  if (observedAv1GrainSideDataRecords > frameLines.length) throw new Error('Grain diagnostic returned ambiguous frame side data')
  return { frameChecksums, observedAv1GrainSideDataRecords }
}

const AV1_DISPLAYED_ARGS = ['-c:v', 'libdav1d', '-export_side_data', '-film_grain']
const AV1_BASE_ARGS = ['-c:v', 'libdav1d', '-export_side_data', '+film_grain']

/** Identical timing is required before comparing native decoded-frame checksums.
 * A count of zero side-data records does not prove absence of film grain. */
export function compareAv1DecodedGrain(
  displayed: SampleTimingEvidence & { grainObservation?: ReturnType<typeof inspectGrainShowinfo> },
  base: SampleTimingEvidence & { grainObservation?: ReturnType<typeof inspectGrainShowinfo> },
) {
  verifySampleFrameAlignment(displayed, base)
  if (!displayed.grainObservation || !base.grainObservation ||
      displayed.grainObservation.frameChecksums.length !== displayed.frames ||
      base.grainObservation.frameChecksums.length !== base.frames) {
    throw new Error('Grain diagnostic requires complete decoded-frame evidence')
  }
  return {
    observedAv1GrainSideDataRecords: base.grainObservation.observedAv1GrainSideDataRecords,
    differingDecodedFrameChecksums: displayed.grainObservation.frameChecksums.filter((checksum, index) => checksum !== base.grainObservation!.frameChecksums[index]).length,
    frames: base.frames,
  }
}

/** FFmpeg-native pixel residual energy, not a perceptual grain metric. */
export function parseNativeResidualMse(output: string, expectedFrames: number, bitDepth: 8 | 10) {
  const planes = ['y', 'u', 'v'] as const
  const peakSquared = (2 ** bitDepth - 1) ** 2
  const frames: Partial<Record<typeof planes[number], number>>[] = []
  for (const line of output.split(/\r?\n/)) {
    const header = /^frame:\s*(\d+)\s+pts:/.exec(line)
    if (header) {
      if (Number(header[1]) !== frames.length) throw new Error('Residual metric frame sequence is invalid')
      frames.push({})
      continue
    }
    const match = /^lavfi\.psnr\.mse\.([yuv])=(.+)$/.exec(line.trim())
    if (!match) continue
    const frame = frames.at(-1)
    const plane = match[1] as typeof planes[number]
    const value = Number(match[2])
    if (!frame || frame[plane] !== undefined || !match[2].trim() || !Number.isFinite(value) || value < 0 || value > peakSquared) {
      throw new Error('Residual metric contains invalid native MSE')
    }
    frame[plane] = value
  }
  if (frames.length !== expectedFrames || expectedFrames <= 0 ||
      frames.some(frame => planes.some(plane => frame[plane] === undefined))) {
    throw new Error('Residual metric requires complete native frame and plane evidence')
  }
  const rms = (plane: typeof planes[number]) =>
    Math.sqrt(frames.reduce((sum, frame) => sum + frame[plane]!, 0) / expectedFrames / peakSquared)
  return { frames: expectedFrames, bitDepth, normalizedRms: { y: rms('y'), u: rms('u'), v: rms('v') } }
}

export interface SampleTimingEvidence {
  frames: number
  timestamps: number[]
  timestampPrecisionSeconds: number
  width?: number
  height?: number
  pixelFormat?: string
  colorRange?: string
  colorSpace?: string
  colorTransfer?: string
  colorPrimaries?: string
  unsupportedHdrMetadata?: boolean
  signalledGrainFrames?: number
}

export interface MeasurementSourcePreparation {
  /** Exact source, executable, reference transform and sampling-plan identity. */
  identity?: string
  metricBasis?: OptimizationMetricBasis
  samples: Array<{
    source: SampleTimingEvidence & { durationSeconds: number }
    reference: SampleTimingEvidence & { durationSeconds: number }
    sourceSelfVmaf: number
    sourceCambiMean: number
    grainSource?: GrainSourceEvidence
  }>
}

export function matchesMeasurementSourcePreparation(
  preparation: MeasurementSourcePreparation | undefined, identity: string | undefined, windowCount: number, legacyAudit: boolean,
): preparation is MeasurementSourcePreparation & { metricBasis: OptimizationMetricBasis } {
  return Boolean(identity && preparation?.identity === identity && preparation.samples.length === windowCount &&
    preparation.metricBasis && (preparation.metricBasis.qualityContract === 'legacy-audit') === legacyAudit)
}

function normalizeSamplePixelFormat(pixelFormat: string | undefined): string | undefined {
  if (!pixelFormat) return undefined
  const planar = pixelFormat.match(/^(yuvj?(?:420|422|444)p)(\d*)(?:le|be)?$/)
  if (planar) return `${planar[1]}${planar[2] || '8'}`
  const semiplanar = pixelFormat.match(/^p(0?10|0?12|0?16)(?:le|be)$/)
  if (semiplanar) return `yuv420p${Number(semiplanar[1])}`
  if (pixelFormat === 'nv12') return 'yuv420p8'
  return pixelFormat
}

/** The shipped floors apply only to the legacy SDR metric, not known HDR. */
export function assertLegacySdrQualityBasis(...videos: SampleTimingEvidence[]): void {
  if (videos.some(video => ['smpte2084', 'arib-std-b67'].includes(video.colorTransfer ?? ''))) {
    throw new Error('HDR video requires separately calibrated HDR quality gates; legacy SDR VMAF cannot qualify it')
  }
}

function assertSdrV1Domain(video: SampleTimingEvidence): void {
  if (!video.width || video.width > 1920 || video.height !== 1080 || video.colorTransfer !== 'bt709') {
    throw new Error('SDR VMAF v1 requires tagged 1080-line BT.709 evidence; other viewing domains need separate calibration')
  }
}

function scorerForBasis(basis: OptimizationMetricBasis) {
  return { model: basis.model, ...(basis.model === SDR_VMAF_V1_MODEL ? { preprocessing: 'format=yuv420p10le' as const } : {}) }
}

function fullWindowScorer(basis: OptimizationMetricBasis, reference: SampleTimingEvidence) {
  const needsUpscale = basis.domain === 'sdr' && basis.colorEvidence === 'inferred' && (reference.height ?? 1080) < 1080
  return { ...scorerForBasis(basis), ...(needsUpscale ? { scaling: 'scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black' } : {}) }
}

export function verifySampleFrameAlignment(source: SampleTimingEvidence, output: SampleTimingEvidence, allowBitDepthChange = false,
  requireExactColorTags = false): void {
  if (output.frames !== source.frames) throw new Error(`Encoded sample frame count differs from its source (${output.frames} != ${source.frames})`)
  for (const evidence of [source, output]) {
    if (!Number.isInteger(evidence.frames) || evidence.frames < 2 ||
        !Number.isFinite(evidence.timestampPrecisionSeconds) || evidence.timestampPrecisionSeconds <= 0 ||
        evidence.timestamps.length !== evidence.frames ||
        Array.from(evidence.timestamps).some((timestamp, index) =>
          !Number.isFinite(timestamp) || (index > 0 && timestamp <= evidence.timestamps[index - 1]))) {
      throw new Error('Sample alignment requires complete monotonic frame timestamp evidence')
    }
  }
  const timestampTolerance = source.timestampPrecisionSeconds + output.timestampPrecisionSeconds
  const mismatchedTimestamp = output.timestamps.findIndex((timestamp, frame) => Math.abs(timestamp - source.timestamps[frame]) > timestampTolerance)
  if (mismatchedTimestamp !== -1) throw new Error(`Encoded sample frame timing differs from its source (frame ${mismatchedTimestamp}, ${output.timestamps[mismatchedTimestamp]} != ${source.timestamps[mismatchedTimestamp]}; tolerance ${timestampTolerance}s)`)
  for (const property of ['width', 'height', 'pixelFormat', 'colorRange', 'colorSpace', 'colorTransfer', 'colorPrimaries'] as const) {
    const expected = property === 'pixelFormat' ? normalizeSamplePixelFormat(source[property]) : source[property]
    const actual = property === 'pixelFormat' ? normalizeSamplePixelFormat(output[property]) : output[property]
    const approved420DepthChange = property === 'pixelFormat' && allowBitDepthChange &&
      [expected, actual].every(format => format === 'yuv420p8' || format === 'yuv420p10')
    const requireEquality = expected !== undefined || requireExactColorTags && property.startsWith('color')
    if (!approved420DepthChange && requireEquality && expected !== actual) throw new Error(`Encoded sample ${property} differs from its transformed reference (${actual ?? 'unknown'} != ${expected})`)
  }
}

/** One decoded-output gate for scored samples and completed-file assessment.
 * The established reference remains the scoring authority. Standalone source
 * classification is unchanged. Metadata-free 8-bit yuv420p may acquire
 * the conventional limited-range tag, without claiming source range evidence. */
export function verifyReferenceBoundScoredOutput(reference: SampleTimingEvidence, output: SampleTimingEvidence,
  basis: OptimizationMetricBasis, allowSdrBitDepthChange = false): void {
  const legacyAudit = basis.qualityContract === 'legacy-audit'
  // FFmpeg interprets unspecified ordinary yuv420p as limited range in the
  // SDR scoring conversion. An encoder may explicitly signal that default.
  // Restrict this equivalence to the existing inferred SDR source domain;
  // never replace an explicit range or rewrite the source evidence.
  const implicitLimitedRange = !legacyAudit && basis.domain === 'sdr' &&
    basis.colorEvidence === 'inferred' && basis.rangeEvidence === 'unknown' &&
    reference.pixelFormat === 'yuv420p' &&
    (reference.colorRange === undefined || reference.colorRange === 'unknown' || reference.colorRange === 'unspecified') &&
    output.colorRange === 'tv'
  const alignmentReference = implicitLimitedRange ? { ...reference, colorRange: 'tv' } : reference
  verifySampleFrameAlignment(alignmentReference, output, allowSdrBitDepthChange, !legacyAudit)
  if (legacyAudit) {
    assertLegacySdrQualityBasis(output)
    return
  }
  const eligibility = assessOptimizationMetricBasis(output)
  if (eligibility.status === 'supported') {
    if (!sameOptimizationMetricContract(basis, eligibility.metricBasis))
      throw new Error('Encoded sample differs from its reference scoring contract')
    return
  }
  // Alignment established equivalent decoded color tags, geometry and depth.
  // Keep the original inferred source metric basis, including unknown range.
  if (allowSdrBitDepthChange && eligibility.reason.code === 'unverified-colorimetry' &&
      basis.domain === 'sdr' && basis.colorEvidence === 'inferred' &&
      (basis.rangeEvidence === 'embedded' || implicitLimitedRange) &&
      reference.pixelFormat === 'yuv420p' && output.pixelFormat === 'yuv420p10le' &&
      (alignmentReference.colorRange === 'tv' || alignmentReference.colorRange === 'pc')) return
  throw new OptimizationMetricEligibilityError(eligibility.reason)
}

/** Pool source diagnostics in the same frame domain as measured candidate scores.
 * A screening prefix does not shorten the separately measured source control.
 */
export function poolSourceControlMetrics(windows: readonly {
  frames: number
  sourceSelfVmaf: number
  sourceCambiMean: number
}[]): Pick<MeasuredCandidate, 'sourceSelfVmaf' | 'sourceCambiMean'> {
  let frames = 0, vmafSum = 0, cambiSum = 0
  for (const window of windows) {
    frames += window.frames
    vmafSum += window.frames * window.sourceSelfVmaf
    cambiSum += window.frames * window.sourceCambiMean
  }
  return frames === 0 ? {} : { sourceSelfVmaf: vmafSum / frames, sourceCambiMean: cambiSum / frames }
}


function sampleTimingSummary(sample: SampleTimingEvidence): object {
  return {
    frames: sample.frames,
    timestampPrecisionSeconds: sample.timestampPrecisionSeconds,
    firstTimestamps: sample.timestamps.slice(0, 5),
    lastTimestamps: sample.timestamps.slice(-5),
    width: sample.width,
    height: sample.height,
    pixelFormat: sample.pixelFormat,
    colorRange: sample.colorRange,
    colorSpace: sample.colorSpace,
    colorTransfer: sample.colorTransfer,
    colorPrimaries: sample.colorPrimaries,
  }
}

/** Shared online handoff; callers own the candidate policy, measurement and durable effects. */
export async function runMeasuredSearchRounds<T>(options: {
  signal?: AbortSignal
  nextRound: () => readonly T[] | Promise<readonly T[]>
  measureRound: (candidates: readonly T[]) => Promise<void>
  onExhausted?: () => Promise<void>
}): Promise<void> {
  for (;;) {
    options.signal?.throwIfAborted()
    const candidates = await options.nextRound()
    options.signal?.throwIfAborted()
    if (!candidates.length) {
      await options.onExhausted?.()
      options.signal?.throwIfAborted()
      return
    }
    await options.measureRound(candidates)
  }
}


interface MeasurementEnvironment {
  getFFmpegPath: () => string | Promise<string>
  log?: Record<'debug' | 'info' | 'error', (source: string, message: unknown, ...details: unknown[]) => void>
}

export class MeasuredOptimizationService {
  private static readonly PROBE_CACHE_TTL_MS = 10 * 60 * 1000
  private static readonly MAX_PROBED_BINARIES = 8
  private static readonly MAX_SOURCE_PREPARATIONS = 16
  private readonly filterListings = new Map<string, { value: Promise<string>; expiresAt: number }>()
  private readonly measurementFingerprints = new Map<string, { value: Promise<{ fingerprint: string; ffmpegVersion: string }>; expiresAt: number }>()
  private readonly sourcePreparations = new Map<string, MeasurementSourcePreparation>()

  private readonly sampleEncoder: MeasuredSampleEncoder
  private readonly frameMetricScorer: FrameMetricScorer

  constructor(
    private readonly environment: MeasurementEnvironment,
    private readonly processRunner: MeasurementProcessRunner = new ChildProcessMeasurementRunner(),
    private readonly experiment: { skipPreliminaryScoring?: boolean; sampleEncoder?: MeasuredSampleEncoder; frameMetricScorer?: FrameMetricScorer; tuningWindowPlanner?: TuningWindowPlanner } = {},
  ) {
    this.sampleEncoder = experiment.sampleEncoder ?? new FfmpegMeasuredSampleEncoder(processRunner)
    this.frameMetricScorer = experiment.frameMetricScorer ?? new FfmpegFrameMetricScorer(processRunner)
  }

  /** Resolve once per run; pass the same windows to admission, scoring and identity. */
  planTuningWindows(request: SampleWindowPlanRequest) {
    return planTuningWindows(request, this.experiment.tuningWindowPlanner)
  }

  /** Admission and actual sample production use the same adapter. */
  async verifyEncoderFrameProduction(candidate: CandidateEncodingParameters, template: string[],
    inputPath: string, window: SampleWindow, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const binary = await this.environment.getFFmpegPath()
    return this.sampleEncoder.verify({ binary, candidate, template, inputPath, window, signal })
  }

  private rememberProbe<T>(
    cache: Map<string, { value: Promise<T>; expiresAt: number }>,
    binary: string,
    value: Promise<T>,
  ): Promise<T> {
    cache.delete(binary)
    cache.set(binary, { value, expiresAt: Date.now() + MeasuredOptimizationService.PROBE_CACHE_TTL_MS })
    while (cache.size > MeasuredOptimizationService.MAX_PROBED_BINARIES) cache.delete(cache.keys().next().value!)
    return value
  }

  private metadataSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(10_000)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  private getFilterListing(binary: string, signal?: AbortSignal): Promise<string> {
    const cached = this.filterListings.get(binary)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const listing = this.processRunner.run(binary, ['-hide_banner', '-filters'], this.metadataSignal(signal)).catch(error => {
      if (this.filterListings.get(binary)?.value === listing) this.filterListings.delete(binary)
      throw error
    })
    return this.rememberProbe(this.filterListings, binary, listing)
  }

  async getMeasurementFingerprint(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    return this.fingerprintBinary(await this.environment.getFFmpegPath(), signal)
  }

  async getMeasurementToolEvidence(signal?: AbortSignal) {
    signal?.throwIfAborted()
    return this.measurementToolEvidence(await this.environment.getFFmpegPath(), signal)
  }

  private async fingerprintBinary(binary: string, signal?: AbortSignal): Promise<string> {
    return (await this.measurementToolEvidence(binary, signal)).fingerprint
  }

  private measurementToolEvidence(binary: string, signal?: AbortSignal) {
    const required = process.env.TOTALITY_FFMPEG_REQUIRED_VERSION
    const key = JSON.stringify([binary, required])
    const cached = this.measurementFingerprints.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.value

    const budget = this.metadataSignal(signal)
    const fingerprint = (async () => {
      const version = await this.processRunner.run(binary, ['-version'], budget)
      const ffmpegVersion = ffmpegVersionEvidence(version, required)
      const filterHelp = await this.frameMetricScorer.fingerprint(binary, budget)
      if (this.experiment.frameMetricScorer && !filterHelp.trim()) throw new Error('Experimental frame scorer requires an executable/configuration fingerprint')
      const encoderFingerprint = this.experiment.sampleEncoder ? await this.sampleEncoder.fingerprint(binary, budget) : undefined
      if (this.experiment.sampleEncoder && !encoderFingerprint?.trim()) throw new Error('Experimental sample encoder requires an executable/configuration fingerprint')
      return { ffmpegVersion, fingerprint: createHash('sha256').update(JSON.stringify({ version, filterHelp, models: [SDR_VMAF_V1_MODEL, HDR_VMAF_V1_MODEL, LEGACY_VMAF_MODEL], maximum: VMAF_MAXIMUM, colorDomain: 'automatic-vmaf-v1',
        ...(encoderFingerprint === undefined ? {} : { encoderFingerprint }),
        ...(this.experiment.frameMetricScorer ? { experimentalFrameScorer: true } : {}) })).digest('hex') }
    })().catch(error => {
      if (this.measurementFingerprints.get(key)?.value === fingerprint) this.measurementFingerprints.delete(key)
      throw error
    })
    return this.rememberProbe(this.measurementFingerprints, key, fingerprint)
  }

  private async inspectWindow(
    binary: string,
    filePath: string,
    window: SampleWindow,
    signal?: AbortSignal,
    videoFilter?: string,
    inputArgs: string[] = [],
    grainDiagnostic = false,
    strictFullDecode = false,
  ): Promise<SampleTimingEvidence & { durationSeconds: number; grainObservation?: { frameChecksums: string[]; observedAv1GrainSideDataRecords: number } }> {
    const filter = `trim=duration=${window.durationSeconds},setpts=PTS-STARTPTS,${videoFilter ? `${videoFilter},` : ''}showinfo`
    if (strictFullDecode && (window.startSeconds !== 0 || videoFilter || inputArgs.length || grainDiagnostic)) {
      throw new Error('Strict sample inspection requires an unfiltered encoded sample from its beginning')
    }
    // The untrimmed branch forces decoding through EOF, even when the
    // inspection branch has finished its bounded window.
    const output = await this.processRunner.run(binary, strictFullDecode ? [
      '-hide_banner', '-nostats', '-v', 'info', '-xerror', '-threads', '1', '-i', PathUtils.sanitizeAbsolutePath(filePath),
      '-filter_complex', `[0:v:0]split=2[full][window];[window]${filter}[inspect]`,
      '-map', '[inspect]', '-fps_mode', 'passthrough', '-an', '-sn', '-dn', '-f', 'null', '-',
      '-map', '[full]', '-fps_mode', 'passthrough', '-an', '-sn', '-dn', '-f', 'null', '-',
    ] : [
      '-hide_banner', '-nostats', '-v', 'info', ...inputArgs,
      '-ss', String(window.startSeconds), '-i', PathUtils.sanitizeAbsolutePath(filePath),
      '-map', '0:v:0', '-vf', filter, '-fps_mode', 'passthrough',
      '-t', String(window.durationSeconds), '-an', '-sn', '-dn', '-f', 'null', '-',
    ], signal)
    return this.parseWindowInspection(output, filePath, grainDiagnostic)
  }

  private parseWindowInspection(output: string, filePath: string, grainDiagnostic = false):
    SampleTimingEvidence & { durationSeconds: number; grainObservation?: { frameChecksums: string[]; observedAv1GrainSideDataRecords: number } } {
    const lines = output.split(/\r?\n/).filter(line => /showinfo/.test(line) && /n:\s*\d+\s+pts:/.test(line))
    const timestamps = lines.map(line => Number(line.match(/\bpts_time:\s*([^\s]+)/)?.[1]))
    if (timestamps.length < 2 || timestamps.some((timestamp, index) => !Number.isFinite(timestamp) || index > 0 && timestamp <= timestamps[index - 1])) {
      throw new Error(`Direct-source sample has incomplete or non-monotonic frame timestamps: ${filePath}`)
    }
    const [timeBaseNumerator, timeBaseDenominator] = output.match(/config in time_base:\s*(\d+)\/(\d+)/)!.slice(1).map(Number)
    const first = lines[0]
    const colorLines = output.split(/\r?\n/).filter(line => /showinfo/.test(line) && /color_range:/.test(line))
    const tag = (line: string, name: string) => line.match(new RegExp('\\b' + name + ':\\s*([^\\s]+)'))?.[1]
    const unstable = (observations: string[], names: string[]) =>
      observations.some(line => names.some(name => tag(line, name) !== tag(observations[0], name)))
    if (unstable(lines, ['fmt', 's'])) throw new Error('Sample decoded geometry or pixel format changes within one measurement window: ' + filePath)
    if (unstable(colorLines, ['color_range', 'color_space', 'color_primaries', 'color_trc'])) {
      throw new Error('Sample decoded colorimetry changes within one measurement window: ' + filePath)
    }
    const colourGrainRecords = signalledAv1GrainFrames(output)
    const color = colorLines[0] ?? ''
    const size = first.match(/\bs:\s*(\d+)x(\d+)/)
    const lastDuration = Number(lines[lines.length - 1].match(/\bduration_time:\s*([^\s]+)/)?.[1])
    const frameDuration = Number.isFinite(lastDuration) && lastDuration > 0
      ? lastDuration
      : timestamps[timestamps.length - 1] - timestamps[timestamps.length - 2]
    const metadata = (key: string): string | undefined => {
      const value = (first + ' ' + color).match(new RegExp(`\\b${key}:\\s*([^\\s]+)`))?.[1]
      return value && value !== 'unknown' ? value : undefined
    }
    return {
      frames: timestamps.length,
      durationSeconds: timestamps[timestamps.length - 1] - timestamps[0] + frameDuration,
      timestamps: timestamps.map(value => value - timestamps[0]),
      timestampPrecisionSeconds: timeBaseNumerator / timeBaseDenominator,
      width: size ? Number(size[1]) : undefined,
      height: size ? Number(size[2]) : undefined,
      pixelFormat: metadata('fmt'),
      colorRange: metadata('color_range'),
      colorSpace: metadata('color_space'),
      colorPrimaries: metadata('color_primaries'),
      colorTransfer: metadata('color_trc'),
      unsupportedHdrMetadata: /side data[^\r\n]*(?:dolby vision|dovi|hdr10\+|smpte.?2094)/i.test(output),
      ...(colourGrainRecords > 0 && colourGrainRecords <= lines.length ? { signalledGrainFrames: colourGrainRecords } : {}),
      ...(grainDiagnostic ? { grainObservation: inspectGrainShowinfo(output, lines) } : {}),
    }
  }

  /** A lossless clip is a scoring input only. Verify the native pixel sequence
   * independently of its container and require matching decoded timing/tags. */
  async prepareVerifiedReferenceClip(binary: string, source: string, file: string, window: SampleWindow,
    expected: SampleTimingEvidence, signal?: AbortSignal,
    onProgress?: MeasuredSampleRequest['onProgress']): Promise<boolean> {
    const reject = async (reason: string) => {
      this.environment.log?.info('[MeasuredOptimization]', 'Reference clip equivalence unavailable; scoring original source', reason)
      await onProgress?.('Reference clip equivalence unavailable; scoring original source: ' + reason)
      return false
    }
    const pixelFormat = expected.pixelFormat
    if (pixelFormat !== 'yuv420p' && pixelFormat !== 'yuv420p10le') return reject('unsupported native pixel format')
    const trim = 'trim=duration=' + window.durationSeconds + ',setpts=PTS-STARTPTS'
    await this.processRunner.run(binary, buildMeasuredCandidateArgs([
      '-n', '-v', 'error', '-noauto_conversion_filters', '-i', '<input>', '-map', '0:v:0',
      '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-threads', '1', '-pix_fmt', pixelFormat, '<output>',
    ], source, file, window), signal)
    // The rawvideo framehash output and native showinfo observations can
    // come from one decode of the prepared clip. No pixel conversion is
    // permitted, and the original source hashes remain independent.
    const hashes = async (input: string, startSeconds: number, inspect: boolean) => {
      const output = await this.processRunner.run(binary, [
        ...(inspect ? ['-hide_banner', '-nostats', '-v', 'info', '-xerror'] : ['-v', 'error']),
        '-ss', String(startSeconds), '-i', PathUtils.sanitizeAbsolutePath(input),
        '-noauto_conversion_filters', '-map', '0:v:0', '-vf', trim + (inspect ? ',showinfo' : ''), '-fps_mode', 'passthrough',
        '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', pixelFormat, '-an', '-sn', '-dn',
        '-f', 'framehash', '-hash', 'sha256', '-',
      ], signal)
      const rows = output.split(/\r?\n/).filter(line => inspect ? /^\s*0,/.test(line) : line.trim() && !line.startsWith('#'))
      const digests = rows.map(line => /^\s*0,\s*-?\d+,\s*-?\d+,\s*\d+,\s*\d+,\s*([0-9a-f]{64})\s*$/i.exec(line)?.[1])
      return { output, digests: digests.length === expected.frames && digests.every(Boolean) ? digests : undefined }
    }
    let preparedEvidence: Awaited<ReturnType<typeof hashes>>
    try {
      preparedEvidence = await hashes(file, 0, true)
    } catch (error) {
      if (!isMediaDecodeFailure(error)) throw error
      return reject('prepared reference failed strict software decode')
    }
    try {
      const actual = this.parseWindowInspection(preparedEvidence.output, file)
      // Reuse the same narrow inferred-SDR range equivalence as candidate
      // scoring. The lossless reference must additionally retain native depth.
      verifyReferenceBoundScoredOutput(expected, actual, resolveOptimizationMetricBasis(expected))
      if (actual.pixelFormat !== pixelFormat) throw new Error('Reference clip changed native pixel format')
    } catch (error) {
      return reject(getErrorMessage(error))
    }
    const { digests: original } = await hashes(source, window.startSeconds, false)
    const { digests: prepared } = preparedEvidence
    if (!original || !prepared) return reject('incomplete native frame SHA-256 evidence')
    if (!original.every((digest, index) => digest === prepared[index])) return reject('native frame SHA-256 mismatch')
    this.environment.log?.info('[MeasuredOptimization]', 'Verified reference clip native frame hashes', { frames: expected.frames, window })
    await onProgress?.('Verified reference clip native frame hashes')
    return true
  }

  private async measureFrameMetrics(
    binary: string,
    distortedPath: string,
    referencePath: string,
    logPath: string,
    expectedFrames: number,
    window: SampleWindow,
    signal?: AbortSignal,
    frameLimit?: number,
    distortedStartSeconds?: number,
    referenceFilter?: string,
    referenceInputArgs: string[] = [],
    metric: VmafScoringOptions = { model: VMAF_MODEL_VERSION },
    distortedInputArgs: readonly string[] = [],
    distortedFilter?: string,
  ): Promise<{ vmafScores: number[]; cambiScores: number[] }> {
    const { vmafScores, cambiScores } = await this.frameMetricScorer.score({
      binary, distortedPath, referencePath, logPath, expectedFrames, window, signal, frameLimit,
      distortedStartSeconds, referenceFilter, referenceInputArgs, metric, distortedInputArgs, distortedFilter,
    })
    return this.validateFrameScores({ vmafScores, cambiScores }, expectedFrames)
  }

  private validateFrameScores({ vmafScores, cambiScores }: Awaited<ReturnType<FrameMetricScorer['score']>>, expectedFrames: number) {
    if (vmafScores.length !== expectedFrames) throw new Error(`VMAF scored ${vmafScores.length} of ${expectedFrames} source frames`)
    if (cambiScores.length !== expectedFrames ||
        vmafScores.some(score => !Number.isFinite(score) || score < 0 || score > VMAF_MAXIMUM) ||
        cambiScores.some(score => !Number.isFinite(score) || score < 0)) {
      throw new Error('Measured frame scores are incomplete or outside the model range')
    }
    return { vmafScores, cambiScores }
  }

  /** Calibration only: the two models never share acceptance thresholds. */
  async compareSdrVmafModels(binary: string, reference: string, distorted: string, directory: string, start: number, signal?: AbortSignal) {
    const window = { startSeconds: start, durationSeconds: 1 }
    const source = await this.inspectWindow(binary, reference, window, signal)
    const sample = await this.inspectWindow(binary, distorted, window, signal)
    verifySampleFrameAlignment(source, sample)
    for (const video of [source, sample]) assertSdrV1Domain(video)
    const scores = []
    const modelV1 = SDR_VMAF_V1_MODEL_VERSION
    for (const model of [VMAF_MODEL_VERSION, modelV1] as const) {
      const logPath = path.join(directory, model + '.json')
      const { vmafScores, cambiScores } = await this.measureFrameMetrics(
        binary, distorted, reference, logPath, source.frames, window, signal, undefined, start, undefined, [],
        { model, ...(model === modelV1 ? { preprocessing: 'format=yuv420p10le' as const } : {}), threads: 1 },
      )
      scores.push({ model, ...summarizeFrameScores(vmafScores, cambiScores) })
    }
    return { frames: source.frames, width: source.width, height: source.height, startSeconds: start, durationSeconds: window.durationSeconds, scores, acceptanceEvaluated: false }
  }

  private async measureNativeResidual(
    binary: string, file: string, window: SampleWindow, timing: SampleTimingEvidence,
    leftArgs: string[], rightArgs: string[], rightFilter?: string, signal?: AbortSignal,
  ) {
    const bitDepth = timing.pixelFormat === 'yuv420p' ? 8 : timing.pixelFormat === 'yuv420p10le' ? 10 : undefined
    if (!bitDepth) throw new Error('Residual measurement requires native 8/10-bit 4:2:0')
    const prefix = `trim=duration=${window.durationSeconds},settb=AVTB,setpts=N,`
    const graph = `[0:v]${prefix}format=pix_fmts=${timing.pixelFormat}[a];[1:v]${prefix}${rightFilter ? rightFilter + ',' : ''}format=pix_fmts=${timing.pixelFormat}[b];[a][b]psnr=shortest=1:repeatlast=0,metadata=print:file=-:direct=1`
    const input = (args: string[]) => [...args, '-ss', String(window.startSeconds), '-noautorotate', '-i', PathUtils.sanitizeAbsolutePath(file)]
    const output = await this.processRunner.run(binary, [
      '-v', 'error', ...input(leftArgs), ...input(rightArgs), '-noauto_conversion_filters',
      '-filter_complex', graph, '-fps_mode', 'passthrough', '-an', '-sn', '-f', 'null', '-',
    ], signal)
    signal?.throwIfAborted()
    return parseNativeResidualMse(output, timing.frames, bitDepth)
  }

  private async inspectNativeAv1Synthesis(binary: string, file: string, window: SampleWindow,
    output: SampleTimingEvidence, signal?: AbortSignal): Promise<Av1SynthesisEvidence> {
    try {
      const displayed = await this.inspectWindow(binary, file, window, signal, undefined, AV1_DISPLAYED_ARGS, true)
      verifySampleFrameAlignment(output, displayed)
      const base = await this.inspectWindow(binary, file, window, signal, undefined, AV1_BASE_ARGS, true)
      return { status: 'measured', ...compareAv1DecodedGrain(displayed, base) }
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof MediaProcessExitError && error.code !== null &&
          /(?:unknown decoder|decoder not found).*libdav1d|libdav1d.*(?:decoder not found|not available)/i.test(error.stderr)) {
        return { status: 'unavailable', reason: 'decoder-unavailable' }
      }
      throw error
    }
  }

  /** Multi-scene grain diagnostics share the completed-output disjoint window planner.
   * Per-scene P5 is retained rather than incorrectly averaging percentiles. */
  async assessGrainWindows(binary: string, reference: string, distorted: string, directory: string,
    durationMs: number, signal?: AbortSignal, av1 = true,
    positions: readonly number[] = APP_CONFIG.transcoding.samplePositions) {
    const { windows, windowCoverage } = planDisjointAssessmentWindows(durationMs, positions, APP_CONFIG.transcoding.searchSampleDurationSeconds)
    const scenes: Array<Awaited<ReturnType<MeasuredOptimizationService['compareGrainVmaf']>>> = []
    for (const window of windows) {
      signal?.throwIfAborted()
      scenes.push(await this.compareGrainVmaf(binary, reference, distorted, directory,
        window.startSeconds, signal, av1, window.durationSeconds))
    }
    const frames = scenes.reduce((sum, scene) => sum + scene.frames, 0)
    const scores = scenes[0].scores.map(({ comparison }) => {
      const rows = scenes.map(scene => {
        const score = scene.scores.find(row => row.comparison === comparison)
        if (!score) throw new Error('Grain diagnostic comparison changed across windows')
        return { ...score, frames: scene.frames }
      })
      return { comparison, vmafMean: rows.reduce((sum, row) => sum + row.vmafMean * row.frames, 0) / frames,
        worstWindowVmafP5: Math.min(...rows.map(row => row.vmafP5)),
        cambiMean: rows.reduce((sum, row) => sum + row.cambiMean * row.frames, 0) / frames }
    })
    return { evidenceKind: 'multi-scene-grain-vmaf-diagnostic' as const, model: SDR_VMAF_V1_MODEL,
      structuralFilter: GRAIN_REMOVAL_FILTER, windows: scenes, windowCoverage, sampleCount: scenes.length, frames,
      scores, acceptanceEvaluated: false as const, matchedGrain: false as const, grainSimilarityEvaluated: false as const }
  }

  /** Research-only grain assessment. Symmetric denoising measures structure;
   * native residuals are separate evidence. Neither certifies perceptual grain fidelity. */
  async compareGrainVmaf(binary: string, reference: string, distorted: string, directory: string, start: number, signal?: AbortSignal, av1 = true, durationSeconds = APP_CONFIG.transcoding.searchSampleDurationSeconds) {
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('Grain assessment requires a finite non-negative start and positive duration')
    signal?.throwIfAborted()
    requireFfmpegFilters(await this.getFilterListing(binary, signal), [...this.frameMetricScorer.requiredFilters, GRAIN_REMOVAL_FILTER_NAME, 'psnr', 'metadata'])
    const window = { startSeconds: start, durationSeconds }
    const original = await this.inspectWindow(binary, reference, window, signal)
    const denoised = await this.inspectWindow(binary, reference, window, signal, GRAIN_REMOVAL_FILTER)
    const displayedArgs = av1 ? AV1_DISPLAYED_ARGS : []
    const baseArgs = AV1_BASE_ARGS
    const displayed = await this.inspectWindow(binary, distorted, window, signal, undefined, displayedArgs, av1)
    const base = av1 ? await this.inspectWindow(binary, distorted, window, signal, undefined, baseArgs, true) : undefined
    const filtered = await this.inspectWindow(binary, distorted, window, signal, GRAIN_REMOVAL_FILTER, displayedArgs)
    const metricBasis = resolveOptimizationMetricBasis(original)
    for (const video of [denoised, displayed, filtered, ...(base ? [base] : [])]) {
      if (resolveOptimizationMetricBasis(video).model !== metricBasis.model) throw new Error('Grain assessment requires one SDR VMAF v1 scoring domain')
    }
    const scorer = { ...fullWindowScorer(metricBasis, original), threads: 1 as const }
    verifySampleFrameAlignment(original, denoised)
    verifySampleFrameAlignment(original, displayed, true)
    verifySampleFrameAlignment(displayed, filtered)
    verifySampleFrameAlignment(denoised, filtered, true)
    const grainEvidence = base ? compareAv1DecodedGrain(displayed, base) : undefined
    const comparisons = [
      { kind: 'displayed-vs-original', inputArgs: displayedArgs, referenceFilter: undefined, distortedFilter: undefined },
      { kind: 'displayed-vs-denoised-reference', inputArgs: displayedArgs, referenceFilter: GRAIN_REMOVAL_FILTER, distortedFilter: undefined },
      ...(base ? [{ kind: 'grain-disabled-vs-denoised-reference', inputArgs: baseArgs, referenceFilter: GRAIN_REMOVAL_FILTER, distortedFilter: undefined }] : []),
      { kind: 'denoised-vs-denoised', inputArgs: displayedArgs, referenceFilter: GRAIN_REMOVAL_FILTER, distortedFilter: GRAIN_REMOVAL_FILTER },
    ]
    const scores = []
    for (const comparison of comparisons) {
      signal?.throwIfAborted()
      const logPath = path.join(directory, 'grain-' + comparison.kind + '.json')
      try {
        const { vmafScores, cambiScores } = await this.measureFrameMetrics(binary, distorted, reference, logPath,
          original.frames, window, signal, undefined, start, comparison.referenceFilter, [],
          scorer, comparison.inputArgs, comparison.distortedFilter)
        scores.push({ comparison: comparison.kind, ...summarizeFrameScores(vmafScores, cambiScores) })
      } finally {
        await fs.rm(logPath, { force: true })
      }
    }
    const residualEnergy = {
      estimator: 'ffmpeg-psnr-native-plane-mse' as const,
      sourceRemoved: await this.measureNativeResidual(binary, reference, window, original, [], [], GRAIN_REMOVAL_FILTER, signal),
      ...(base ? {
        synthesized: await this.measureNativeResidual(binary, distorted, window, displayed, displayedArgs, baseArgs, undefined, signal),
        baseRemoved: await this.measureNativeResidual(binary, distorted, window, base, baseArgs, baseArgs, GRAIN_REMOVAL_FILTER, signal),
      } : {}),
      displayedRemoved: await this.measureNativeResidual(binary, distorted, window, displayed, displayedArgs, displayedArgs, GRAIN_REMOVAL_FILTER, signal),
    }
    return { evidenceKind: av1 ? 'av1-grain-vmaf-diagnostic' : 'grain-vmaf-diagnostic', model: SDR_VMAF_V1_MODEL, metricBasis, scorer,
      ...(av1 ? { decoder: 'libdav1d' } : {}), residualEnergy,
      referenceFilter: GRAIN_REMOVAL_FILTER, structuralFilter: GRAIN_REMOVAL_FILTER,
      frames: original.frames, startSeconds: start, durationSeconds: window.durationSeconds,
      width: original.width, height: original.height, scores, grainEvidence, acceptanceEvaluated: false as const,
      matchedGrain: false as const, grainSimilarityEvaluated: false as const }
  }

  /** HDR10 diagnostic only. Upstream model owns PQ/BT.2020/ICtCp 16-bit conversion; no SDR fallback. */
  async measureHdrVmaf(binary: string, reference: string, distorted: string, directory: string, start: number, signal?: AbortSignal, removeGrain = false) {
    if (!Number.isFinite(start) || start < 0) throw new Error('HDR VMAF requires a non-negative finite sample start')
    const window = { startSeconds: start, durationSeconds: 1 }
    const source = await this.inspectWindow(binary, reference, window, signal)
    const sample = await this.inspectWindow(binary, distorted, window, signal)
    const referenceFilter = removeGrain ? GRAIN_REMOVAL_FILTER : undefined
    if (removeGrain) {
      if (source.pixelFormat !== 'yuv420p10le' || sample.pixelFormat !== 'yuv420p10le') {
        throw new Error('HDR grain reduction diagnostic requires native 10-bit 4:2:0')
      }
      requireFfmpegFilters(await this.getFilterListing(binary, signal), [GRAIN_REMOVAL_FILTER_NAME])
    }
    const transformed = removeGrain
      ? await this.inspectWindow(binary, reference, window, signal, referenceFilter)
      : source
    for (const video of [source, sample, transformed]) {
      try {
        if (video.colorTransfer !== 'smpte2084' || video.colorPrimaries !== 'bt2020' || video.colorSpace !== 'bt2020nc' ||
            !/^yuv420p(?:10|12|16)le$/.test(video.pixelFormat ?? '') || !['tv', 'pc'].includes(video.colorRange ?? '')) throw new Error('Non-HDR domain')
      } catch (error) {
        throw new Error('HDR VMAF requires fully tagged HDR10 PQ/BT.2020 inputs with explicit range and at least 10-bit 4:2:0', { cause: error })
      }
    }
    verifySampleFrameAlignment(source, sample)
    if (removeGrain) verifySampleFrameAlignment(source, transformed)
    const logPath = path.join(directory, HDR_VMAF_MODEL_VERSION + '.json')
    try {
      const { vmafScores, cambiScores } = await this.measureFrameMetrics(
        binary, distorted, reference, logPath, source.frames, window, signal, undefined, start, referenceFilter, [],
        { model: HDR_VMAF_MODEL_VERSION, threads: 1 },
      )
      return {
        model: HDR_VMAF_MODEL_VERSION, vmafMaximum: VMAF_MAXIMUM, preprocessing: 'native-pq-bt2020-ictcp-16bit' as const,
        ...(referenceFilter ? { referenceFilter, grainPolicy: 'remove' as const } : {}),
        width: source.width, height: source.height, frames: source.frames, startSeconds: start, durationSeconds: window.durationSeconds,
        ...summarizeFrameScores(vmafScores, cambiScores), acceptanceEvaluated: false as const,
      }
    } finally {
      await fs.rm(logPath, { force: true })
    }
  }

  /** Read-only, independently selected completed-output measurements. A score is
   * evidence, not a calibrated publication contract or proof of grain fidelity. */
  async assessOutputQuality(request: OutputQualityVerificationRequest, sampleDurationSeconds = APP_CONFIG.transcoding.sampleDurationSeconds, structural = false) {
    if (structural && (request.referenceFilter || request.referenceInputArgs?.length)) throw new Error('Structural verification requires an untransformed source')
    request.signal?.throwIfAborted()
    const binary = await this.environment.getFFmpegPath()
    requireFfmpegFilters(await this.getFilterListing(binary, request.signal), [
      ...this.frameMetricScorer.requiredFilters, ...(structural || request.referenceFilter?.includes(GRAIN_REMOVAL_FILTER_NAME) ? [GRAIN_REMOVAL_FILTER_NAME] : []),
      ...(request.referenceFilter?.includes('libplacebo') ? ['libplacebo'] : []),
    ])
    const positions = request.samplePositions ?? APP_CONFIG.transcoding.samplePositions
    const { windows, windowCoverage } = planDisjointAssessmentWindows(request.durationMs, positions, sampleDurationSeconds)
    const vmaf: number[] = [], cambi: number[] = []
    const evidence = []
    const structuralWindows: Array<{ frames: number } & QualityScores> = []
    let basis: OptimizationMetricBasis | undefined
    // A private child directory avoids deleting or overwriting caller-owned logs.
    await fs.mkdir(request.outputDirectory, { recursive: true })
    const directory = await fs.mkdtemp(path.join(request.outputDirectory, 'output-assessment-'))
    let terminationUnconfirmed = false
    try {
      for (const [index, window] of windows.entries()) {
        request.signal?.throwIfAborted()
        await request.onProgress?.(`Assessing completed output window ${index + 1} of ${windows.length}`)
        const reference = await this.inspectWindow(binary, request.sourcePath, window, request.signal, request.referenceFilter, request.referenceInputArgs)
        const output = await this.inspectWindow(binary, request.outputPath, window, request.signal)
        const current = resolveOptimizationMetricBasis(reference)
        const allowSdrBitDepthChange = current.domain === 'sdr' && (!request.referenceFilter || request.referenceFilter === GRAIN_REMOVAL_FILTER)
        verifyReferenceBoundScoredOutput(reference, output, current, allowSdrBitDepthChange)
        if (basis && JSON.stringify(basis) !== JSON.stringify(current)) {
          throw new Error('Final output windows do not share one reference metric basis')
        }
        basis = current
        const scores = await this.measureFrameMetrics(binary, request.outputPath, request.sourcePath, path.join(directory, `window-${index}.json`),
          reference.frames, window, request.signal, undefined, window.startSeconds, request.referenceFilter, request.referenceInputArgs,
          fullWindowScorer(current, reference))
        if (scores.vmafScores.length !== reference.frames || scores.cambiScores.length !== reference.frames) {
          throw new Error('Completed-output assessment requires one score per aligned frame')
        }
        vmaf.push(...scores.vmafScores)
        cambi.push(...scores.cambiScores)
        evidence.push({ ...window, frames: reference.frames, ...summarizeFrameScores(scores.vmafScores, scores.cambiScores) })
        if (structural) {
          const filtered = await this.measureFrameMetrics(binary, request.outputPath, request.sourcePath, path.join(directory, `structural-${index}.json`),
            reference.frames, window, request.signal, undefined, window.startSeconds, GRAIN_REMOVAL_FILTER, [],
            fullWindowScorer(current, reference), [], GRAIN_REMOVAL_FILTER)
          structuralWindows.push({ frames: reference.frames, ...summarizeFrameScores(filtered.vmafScores, filtered.cambiScores) })
        }
      }
      return { evidenceKind: 'completed-output-assessment' as const, metricBasis: basis!, referenceFilter: request.referenceFilter,
        ...summarizeFrameScores(vmaf, cambi), sampleCount: evidence.length, frameCount: vmaf.length, windows: evidence,
        ...(structural ? { structuralWindows } : {}),
        measurementFingerprint: await this.getMeasurementFingerprint(request.signal), acceptanceEvaluated: false as const,
        publicationQualified: false as const, windowCoverage }
    } catch (error) {
      terminationUnconfirmed = error instanceof OptimStreamTerminationError
      throw error
    } finally { if (!terminationUnconfirmed) await fs.rm(directory, { recursive: true, force: true }) }
  }

  async verifyOutputQuality(request: OutputQualityVerificationRequest): Promise<OutputQualityVerificationResult> {
    request.signal?.throwIfAborted()
    const approved = request.approvedFinalist
    if (!approved?.plan.independent || !approved.plan.windows.length ||
        approved.measurement.incompleteMeasurement || approved.measurement.qualityRejectedReason ||
        approved.measurement.playbackBlockers?.length ||
        !approved.measurement.metricBasis || approved.measurement.metricBasis.model !== SDR_VMAF_V1_MODEL ||
        ![approved.measurement.vmafMean, approved.measurement.vmafP5].every(v => Number.isFinite(v) && v >= 0 && v <= 100) ||
        !Number.isFinite(approved.measurement.cambiMean) || approved.measurement.cambiMean < 0) {
      throw new Error('Missing complete independent approved native finalist; refusing output activation')
    }
    const duration = approved.plan.windows[0].durationSeconds
    const expected = planMeasuredSampleWindows(request.durationMs, approved.plan.positions, duration)
    if (JSON.stringify(expected) !== JSON.stringify(approved.plan.windows) ||
        !independentValidationPlan({ planMeasuredSampleWindows }, request.durationMs, approved.plan.positions, duration, []).independent) {
      throw new Error('Approved finalist window plan is inconsistent')
    }
    const approvedStructural = structuralVmafForRanking(approved.measurement)
    const matchedRequest = { ...request, samplePositions: approved.plan.positions }
    const matched = approvedStructural
      ? await this.assessOutputQuality(matchedRequest, duration, true)
      : await this.assessOutputQuality(matchedRequest, duration)
    const delta = qualityScoreDelta(matched, approved.measurement)
    const failures = [
      ...(!sameOptimizationMetricContract(approved.measurement.metricBasis, matched.metricBasis) ? ['scoring contract mismatch'] : []),
      ...(delta.vmafMean < 0 ? ['VMAF mean'] : []),
      ...(delta.vmafP5 < 0 ? ['VMAF P5'] : []),
      ...(delta.cambiMean > 0 ? ['CAMBI mean'] : []),
    ]
    if (failures.length) {
      const diagnostics = matched.windows.map(output => {
        const reference = approved.measurement.qualityWindows?.find(window =>
          window.startSeconds === output.startSeconds && window.durationSeconds === output.durationSeconds)
        return {
          output,
          ...(reference ? { approved: reference } : {}),
          ...(reference?.frames === output.frames ? { delta: qualityScoreDelta(output, reference) } : {}),
        }
      })
      this.environment.log?.error('[MeasuredOptimization]', 'Matched finalist quality rejected', {
        failures, delta, windows: diagnostics,
        approvedMetricBasis: approved.measurement.metricBasis, outputMetricBasis: matched.metricBasis,
      })
      const detail = `VMAF mean ${delta.vmafMean.toPrecision(4)}, VMAF P5 ${delta.vmafP5.toPrecision(4)}, CAMBI mean ${delta.cambiMean.toPrecision(4)}`
      const message = `Completed output regresses against approved finalist on matched scenes (${failures.join(', ')}; output minus finalist: ${detail}); refusing output activation`
      if (!sameOptimizationMetricContract(approved.measurement.metricBasis, matched.metricBasis)) throw new Error(message)
      throw new FullOutputQualityRegressionError(message)
    }
    if (approvedStructural) {
      const windows = matched.structuralWindows
      const original = approved.measurement.grainDiagnostics!
      if (!windows || windows.length !== original.length || windows.length !== approved.plan.windows.length) {
        throw new Error('Missing matched structural quality evidence')
      }
      const structural = structuralVmafForRanking({ ...approved.measurement,
        grainDiagnostics: original.map((window, index) => ({ ...window, structural: windows[index] })),
      })
      if (!structural || structural.plan !== approvedStructural.plan) throw new Error('Matched structural quality evidence differs from the approved frame plan')
      if (structural.worstSceneP5 < approvedStructural.worstSceneP5 || structural.mean < approvedStructural.mean) {
        this.environment.log?.error('[MeasuredOptimization]', 'Matched finalist structural quality rejected', { approved: approvedStructural, output: structural })
        throw new FullOutputQualityRegressionError('Completed output regresses against approved finalist on matched symmetric denoised VMAF; refusing output activation')
      }
    }
    const positions = request.samplePositions ?? COMPLETED_OUTPUT_VALIDATION_POSITIONS
    const plan = independentValidationPlan({ planMeasuredSampleWindows }, request.durationMs, positions,
      APP_CONFIG.transcoding.sampleDurationSeconds, approved.plan.windows.map((window,i)=>({ ...window, label: 'finalist-'+i })))
    if (!plan.independent) throw new Error('Additional output verification windows overlap approved finalist')
    const extra = await this.assessOutputQuality({ ...request, samplePositions: positions })
    if (!sameOptimizationMetricContract(approved.measurement.metricBasis, extra.metricBasis))
      throw new Error('Additional output verification changed metric basis')
    return { vmafModel: extra.metricBasis.model, vmafMaximum: VMAF_MAXIMUM,
      vmafMean: extra.vmafMean, vmafP5: extra.vmafP5, cambiMean: extra.cambiMean,
      sampleCount: extra.sampleCount, frameCount: extra.frameCount,
      matchedFinalist: { vmafMean: matched.vmafMean, vmafP5: matched.vmafP5, cambiMean: matched.cambiMean,
        sampleCount: matched.sampleCount, frameCount: matched.frameCount },
      comparison: 'no-observed-regression-on-matched-finalist-windows' }
  }

  async measure(request: MeasuredSampleRequest): Promise<MeasuredSampleResult> {
    request.signal?.throwIfAborted()
    const binary = await this.environment.getFFmpegPath()
    const legacyAudit = request.metricMode === 'legacy-audit'
    let metricBasis: OptimizationMetricBasis | undefined
    const establishReferenceBasis = (source: SampleTimingEvidence, reference: SampleTimingEvidence) => {
      if (legacyAudit) { assertLegacySdrQualityBasis(source, reference); metricBasis = LEGACY_VMAF_AUDIT; return }
      const native = resolveOptimizationMetricBasis(source)
      const observed = resolveOptimizationMetricBasis(reference)
      if (native.model !== observed.model || (metricBasis && JSON.stringify(metricBasis) !== JSON.stringify(observed))) {
        throw new Error('Optimization windows must share one reference scoring basis')
      }
      metricBasis = observed
    }
    if (!request.candidates.length) throw new Error('At least one measured encoder candidate is required')
    if (request.onSampleSoftwareDecode && (request.retainSamples !== false || request.previouslyMeasuredSamples?.length || request.onSampleMeasured || request.onCandidateMeasured)) {
      throw new Error('Combined strict sample inspection requires fresh ephemeral samples')
    }
    if (request.maximumSampleOutputBytesPerSecond !== undefined &&
        (request.retainSamples !== false || request.onSampleMeasured || request.onCandidateMeasured || request.previouslyMeasuredSamples?.length)) {
      throw new Error('Unscored savings-proof observations cannot populate a scored sample cache')
    }
    const filterListing = await this.getFilterListing(binary, request.signal)
    const availableFilters = new Set(parseFfmpegFilterNames(filterListing))
    const grainFiltersAvailable = [GRAIN_REMOVAL_FILTER_NAME, 'psnr', 'metadata'].every(name => availableFilters.has(name))
    const requiredFilters = [...this.frameMetricScorer.requiredFilters, ...(request.referenceFilter?.includes('libplacebo') ? ['libplacebo'] : []), ...(request.referenceFilter?.includes(GRAIN_REMOVAL_FILTER_NAME) ? [GRAIN_REMOVAL_FILTER_NAME] : [])]
    requireFfmpegFilters(filterListing, requiredFilters)
    request.signal?.throwIfAborted()
    const samplePositions = request.samplePositions ?? APP_CONFIG.transcoding.samplePositions
    const windowSeconds = request.sampleDurationSeconds ?? APP_CONFIG.transcoding.sampleDurationSeconds
    const standardWindows = planMeasuredSampleWindows(request.durationMs, samplePositions, windowSeconds)
    const windows = request.sampleWindows === undefined ? standardWindows :
      resolveMeasuredSampleWindows(request.durationMs, samplePositions, windowSeconds, request.sampleWindows)
    const alternativeWindows = windows.some((window, index) => window.startSeconds !== standardWindows[index].startSeconds)
    const length = windows[0].durationSeconds
    const starts = windows.map(window => window.startSeconds)
    await fs.mkdir(request.outputDirectory, { recursive: true })
    const sourcePreparationKey = request.sourceSha256 && createHash('sha256').update(JSON.stringify({
      sourceSha256: request.sourceSha256,
      measurement: await this.fingerprintBinary(binary, request.signal),
      metricMode: request.metricMode ?? 'automatic',
      grainDiagnosticVersion: 3,
      durationMs: request.durationMs,
      referenceFilter: request.referenceFilter,
      referenceInputArgs: request.referenceInputArgs,
      samplePositions,
      sampleDurationSeconds: windowSeconds,
      ...(alternativeWindows ? { windows } : {}),
    })).digest('hex')
    const sourceSamples: Awaited<ReturnType<MeasuredOptimizationService['inspectWindow']>>[] = []
    const referenceSamples: Awaited<ReturnType<MeasuredOptimizationService['inspectWindow']>>[] = []
    const sdrV1Diagnostics: NonNullable<MeasuredSampleResult['sdrV1Diagnostics']> = []
    const sourceSelfVmafs: number[] = []
    const sourceCambiMeans: number[] = []
    const grainSources: GrainSourceEvidence[] = []
    const ownedPaths = new Set<string>()
    const retainedPaths = new Set<string>()
    let failure: unknown
    let result: MeasuredSampleResult | undefined
    let cleanupFailure: Error | undefined
    try {
      const preparationStartedAt = performance.now()
      const providedSourcePreparation = matchesMeasurementSourcePreparation(request.sourcePreparation, sourcePreparationKey, windows.length, legacyAudit)
      const cachedSourcePreparation = providedSourcePreparation
        ? request.sourcePreparation
        : sourcePreparationKey ? this.sourcePreparations.get(sourcePreparationKey) : undefined
      const compatiblePreparation = matchesMeasurementSourcePreparation(cachedSourcePreparation, sourcePreparationKey, windows.length, legacyAudit)
        ? cachedSourcePreparation : undefined
      const reusedSources = Boolean(compatiblePreparation)
      if (compatiblePreparation) {
        for (const sample of compatiblePreparation.samples) {
          establishReferenceBasis(sample.source, sample.reference)
          if (legacyAudit && request.includeSdrV1Diagnostic) assertSdrV1Domain(sample.reference)
          sourceSamples.push(sample.source)
          referenceSamples.push(sample.reference)
          sourceSelfVmafs.push(sample.sourceSelfVmaf)
          sourceCambiMeans.push(sample.sourceCambiMean)
          if (!sample.grainSource) throw new Error('Cached source preparation is missing grain evidence')
          grainSources.push(sample.grainSource)
        }
      } else for (const [index, start] of starts.entries()) {
        const window = { startSeconds: start, durationSeconds: length }
        await request.onProgress?.(`Inspecting source frames ${index + 1} of ${starts.length}`)
        const source = await this.inspectWindow(binary, request.inputPath, window, request.signal)
        const reference = request.referenceFilter
          ? await this.inspectWindow(binary, request.inputPath, window, request.signal, request.referenceFilter, request.referenceInputArgs)
          : source
        establishReferenceBasis(source, reference)
        if (legacyAudit && request.includeSdrV1Diagnostic) assertSdrV1Domain(reference)
        if (reference.frames !== source.frames) throw new Error('Reference transform changed the source frame count')
        sourceSamples.push(source)
        referenceSamples.push(reference)
        // Automatically collect a source-only residual once per exact sample plan.
        // Without a validated classifier, structural evidence is collected for
        // every eligible preserve-mode candidate rather than guessing at grain.
        const grainSource: GrainSourceEvidence = legacyAudit || metricBasis?.domain !== 'sdr' ||
            !['yuv420p', 'yuv420p10le'].includes(source.pixelFormat ?? '')
          ? { status: 'unavailable', reason: 'unsupported-metric' }
          : request.referenceFilter || request.referenceInputArgs?.length
            ? { status: 'unavailable', reason: 'unsupported-reference-transform' }
            : !grainFiltersAvailable ? { status: 'unavailable', reason: 'unsupported-filter' }
              : { status: 'measured', sourceRemoved: await this.measureNativeResidual(binary, request.inputPath, window, source, [], [], GRAIN_REMOVAL_FILTER, request.signal) }
        // Use the same first-video stream and seek as the measured window.
        // The independent native probe is source evidence, never a removal
        // threshold; cache it with the existing preparation and observations.
        if (!legacyAudit && metricBasis?.domain === 'sdr' && !request.referenceFilter && !request.referenceInputArgs?.length) {
          grainSource.nativeNoise = await detectSourceNoise(this.processRunner, binary, request.inputPath, {
            width: source.width, height: source.height, pixelFormat: source.pixelFormat, durationMs: request.durationMs,
          }, request.signal, undefined, { startsMs: [window.startSeconds * 1000], primaryVideo: true })
        }
        if (source.signalledGrainFrames) grainSource.signalledFrames = source.signalledGrainFrames
        grainSources.push(grainSource)
        const sourceControlLogPath = path.join(request.outputDirectory, `source-${index}-self-control.json`)
        ownedPaths.add(sourceControlLogPath)
        // Explicit reduction measures the intended reference against itself,
        // rather than mixing an original-grain CAMBI baseline with a denoised target.
        const controlFilter = request.referenceFilter === GRAIN_REMOVAL_FILTER ? request.referenceFilter : undefined
        const controlInputArgs = controlFilter ? request.referenceInputArgs ?? [] : []
        const control = await this.measureFrameMetrics(binary, request.inputPath, request.inputPath, sourceControlLogPath,
          reference.frames, window, request.signal, undefined, start, controlFilter, controlInputArgs,
          fullWindowScorer(metricBasis!, controlFilter ? reference : source), controlInputArgs, controlFilter)
        sourceSelfVmafs.push(control.vmafScores.reduce((sum, score) => sum + score, 0) / control.vmafScores.length)
        sourceCambiMeans.push(control.cambiScores.reduce((sum, score) => sum + score, 0) / control.cambiScores.length)
        this.environment.log?.debug('[MeasuredOptimization]', 'Source sample control', { sampleIndex: index, window, source: sampleTimingSummary(source), reference: sampleTimingSummary(reference), selfVmaf: sourceSelfVmafs[index], cambiMean: sourceCambiMeans[index] })
        await fs.unlink(sourceControlLogPath)
      }
      const scoringReferences: Array<string | undefined> = []
      if (request.referenceClips && sourcePreparationKey && !legacyAudit && !request.referenceFilter &&
          !request.referenceInputArgs?.length && metricBasis?.domain === 'sdr') {
        for (const [index, window] of windows.entries()) {
          const startedAt = performance.now()
          let prepared = false
          const clip = await request.referenceClips.get(sourcePreparationKey + ':' + index, file => {
            prepared = true
            return this.prepareVerifiedReferenceClip(binary, request.inputPath, file, window, sourceSamples[index], request.signal, request.onProgress)
          })
          scoringReferences[index] = clip
          this.environment.log?.debug('[MeasuredOptimization]', 'Reference clip timing', {
            sampleIndex: index, window, prepared, verified: Boolean(clip), wallMs: Math.round(performance.now() - startedAt),
          })
        }
      }
      if (request.sourcePreparation) {
        request.sourcePreparation.identity = sourcePreparationKey
        request.sourcePreparation.metricBasis = metricBasis
        request.sourcePreparation.samples = sourceSamples.map((source, index) => ({
          source,
          reference: referenceSamples[index],
          sourceSelfVmaf: sourceSelfVmafs[index],
          sourceCambiMean: sourceCambiMeans[index],
          grainSource: grainSources[index],
        }))
        if (sourcePreparationKey) {
          this.sourcePreparations.delete(sourcePreparationKey)
          this.sourcePreparations.set(sourcePreparationKey, structuredClone(request.sourcePreparation))
          if (this.sourcePreparations.size > MeasuredOptimizationService.MAX_SOURCE_PREPARATIONS) {
            this.sourcePreparations.delete(this.sourcePreparations.keys().next().value!)
          }
        }
        if (!providedSourcePreparation) await request.onSourcePrepared?.(request.sourcePreparation)
      }
      this.environment.log?.info('[MeasuredOptimization]', `stage=source-preparation directory=${request.outputDirectory} reused=${reusedSources} samples=${sourceSamples.length} durationMs=${Math.round(performance.now() - preparationStartedAt)}`)
      const measured: MeasuredCandidate[] = []
      const sampledSavingsRejections: SampledSavingsRejection[] = []
      const plannedSampleDurationSeconds = sourceSamples.length === windows.length &&
        sourceSamples.every(sample => Number.isFinite(sample.durationSeconds) && sample.durationSeconds > 0)
        ? sourceSamples.reduce((total, sample) => total + sample.durationSeconds, 0) : Number.NaN
      const measuredSamples = (providedSourcePreparation ? request.previouslyMeasuredSamples ?? [] : []).filter(sample => metricBasis && sameOptimizationMetricContract(metricBasis, sample.metricBasis) &&
        sample.metricBasis?.colorEvidence === metricBasis.colorEvidence && sample.metricBasis?.rangeEvidence === metricBasis.rangeEvidence)
      for (const candidate of request.candidates) {
        const candidateSamples: MeasuredCandidateSample[] = []
        const playbackBlockers = new Set<string>()
        let qualityRejectedReason: string | undefined
        let savingsRejected = false
        let observedSampleBytes = 0
        for (const index of starts.keys()) {
          request.signal?.throwIfAborted()
          const stem = measuredSampleStem(candidate, index)
          const outputPath = path.join(request.outputDirectory, `${stem}${request.outputExtension ?? '.mkv'}`)
          let decodeReceipt: { sampleIndex: number; status: 'passed' | 'failed'; wallMs: number; blocker?: string; identity: import('node:fs').BigIntStats } | undefined
          let sample = request.onSampleSoftwareDecode ? undefined : findReusableMeasuredSample(measuredSamples, candidate, index, referenceSamples[index].frames)
          if (sample && !sample.grainDiagnostic) sample = undefined
          if (!sample) {
            await request.onProgress?.(`Encoding sample ${index + 1} of ${starts.length} with ${candidate.encoder} (${candidate.quality})`)
            ownedPaths.add(outputPath)
            const { args, encodingDurationMs } = await this.sampleEncoder.encode({
              binary, candidate, template: candidate.ffmpegArgs, inputPath: request.inputPath, outputPath,
              window: { startSeconds: starts[index], durationSeconds: length }, signal: request.signal,
            })
            this.environment.log?.info('[MeasuredOptimization]', `stage=encoding encoder=${candidate.encoder} preset=${candidate.preset} quality=${candidate.quality} sample=${index} durationMs=${Math.round(encodingDurationMs)}`)
            const inspectionStartedAt = performance.now()
            const sampleWindow = { startSeconds: 0, durationSeconds: length }
            let outputSample: Awaited<ReturnType<MeasuredOptimizationService['inspectWindow']>>
            if (request.onSampleSoftwareDecode) {
              const identity = await fs.lstat(outputPath, { bigint: true })
              const started = performance.now()
              try {
                outputSample = await this.inspectWindow(binary, outputPath, sampleWindow, request.signal, undefined, [], false, true)
                decodeReceipt = { sampleIndex: index, status: 'passed', wallMs: performance.now() - started, identity }
              } catch (error) {
                if (!isMediaDecodeFailure(error)) throw error
                decodeReceipt = { sampleIndex: index, status: 'failed', wallMs: performance.now() - started, identity,
                  blocker: 'Sample failed software decode: ' + error.stderr.trim() }
                // Preserve the old bounded scoring/rejection evidence when a
                // decode failure occurs outside the scored window.
                outputSample = await this.inspectWindow(binary, outputPath, sampleWindow, request.signal)
              }
            } else outputSample = await this.inspectWindow(binary, outputPath, sampleWindow, request.signal)
            this.environment.log?.debug('[MeasuredOptimization]', 'Sample inspection timing', {
              encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
              sampleIndex: index, wallMs: Math.round(performance.now() - inspectionStartedAt),
              reference: sampleTimingSummary(referenceSamples[index]), output: sampleTimingSummary(outputSample),
            })
            try {
              const allowSdrBitDepthChange = request.allowSdrBitDepthChange === true && metricBasis?.domain === 'sdr' && candidate.measuredBitDepth !== undefined
              if (candidate.measuredBitDepth !== undefined && !normalizeSamplePixelFormat(outputSample.pixelFormat)?.endsWith(String(candidate.measuredBitDepth))) {
                throw new Error('Encoded sample did not prove the requested native bit depth')
              }
              verifyReferenceBoundScoredOutput(referenceSamples[index], outputSample, metricBasis!, allowSdrBitDepthChange)
            } catch (error) {
              this.environment.log?.error('[MeasuredOptimization]', 'Encoded candidate sample alignment failed', {
                encoder: candidate.encoder, preset: candidate.preset, quality: candidate.quality,
                sampleIndex: index, startSeconds: starts[index], durationSeconds: length,
                reference: sampleTimingSummary(referenceSamples[index]), output: sampleTimingSummary(outputSample),
                ffmpegArgs: args, reason: getErrorMessage(error),
              })
              throw new CandidateMeasurementError(error)
            }
            const outputBytes = (await fs.stat(outputPath)).size
            const maxBytesPerSecond = request.maximumSampleOutputBytesPerSecond
            if (maxBytesPerSecond !== undefined && isSampledSavingsImpossible(observedSampleBytes + outputBytes, plannedSampleDurationSeconds, maxBytesPerSecond)) {
              const { encoder, gpuId, preset, quality, measuredRateControlMode, measuredBitDepth, measuredEncoderControl } = candidate
              const rejection: SampledSavingsRejection = {
                encoder, gpuId, preset, quality, measuredRateControlMode, measuredBitDepth, measuredEncoderControl,
                reason: 'sampled-projection-proven-no-savings',
                prefixOutputBytes: observedSampleBytes + outputBytes, plannedSampleDurationSeconds,
                maximumSampleOutputBytesPerSecond: maxBytesPerSecond,
                encodedWindows: index + 1, scoredWindows: candidateSamples.length,
              }
              sampledSavingsRejections.push(rejection)
              this.environment.log?.info('[MeasuredOptimization]', 'Exact sampled-savings bound reached before scoring', { ...rejection })
              savingsRejected = true
              break
            }
            const logPath = path.join(request.outputDirectory, `${stem}.json`)
            ownedPaths.add(logPath)
            const totalFrames = referenceSamples.reduce((sum, sample) => sum + sample.frames, 0)
            const screeningFrames = Math.min(referenceSamples[index].frames, Math.floor(totalFrames * VMAF_LOW_PERCENTILE) + 1)
            let screeningOnly = false
            let metrics: { vmafScores: number[]; cambiScores: number[] } | undefined
            // Only the legacy audit has a qualified preliminary rejection rule.
            // Native low-resolution scores cannot reject an upscaled scoring contract.
            if (!this.experiment.skipPreliminaryScoring && request.qualityProfile &&
                legacyAudit && screeningFrames < referenceSamples[index].frames) {
              await request.onProgress?.(`Screening sample ${index + 1} of ${starts.length} for impossible quality`)
              const screeningLogPath = path.join(request.outputDirectory, `${stem}.screening.json`)
              ownedPaths.add(screeningLogPath)
              const screeningStartedAt = performance.now()
              const screening = await this.measureFrameMetrics(binary, outputPath, request.inputPath, screeningLogPath, screeningFrames, { startSeconds: starts[index], durationSeconds: length }, request.signal, screeningFrames, undefined, request.referenceFilter, request.referenceInputArgs, scorerForBasis(metricBasis!))
              const reason = getImpossibleQualityReason(request.qualityProfile, [...candidateSamples.flatMap(sample => sample.vmafScores), ...screening.vmafScores], [...candidateSamples.flatMap(sample => sample.cambiScores), ...screening.cambiScores], totalFrames)
              this.environment.log?.info('[MeasuredOptimization]', `stage=preliminary-scoring encoder=${candidate.encoder} quality=${candidate.quality} sample=${index} frames=${screeningFrames} durationMs=${Math.round(performance.now() - screeningStartedAt)} rejected=${Boolean(reason)}`)
              await fs.unlink(screeningLogPath)
              if (reason) {
                metrics = screening
                screeningOnly = true
                qualityRejectedReason = reason
              }
            }
            if (!screeningOnly) await request.onProgress?.(`Scoring sample ${index + 1} of ${starts.length} with VMAF and CAMBI: ${candidate.encoder} ${candidate.preset} q${candidate.quality}`)
            this.environment.log?.debug('[MeasuredOptimization]', 'Sample scoring started', {
              encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset,
              quality: candidate.quality, sampleIndex: index, sampleCount: starts.length, screeningOnly,
            })
            const scoringStartedAt = performance.now()
            const validationFilter = request.referenceFilter
            const scoringReference = scoringReferences[index] ?? request.inputPath
            const scoringWindow = { startSeconds: scoringReferences[index] ? 0 : starts[index], durationSeconds: length }
            // Only the standard scorer and a verified lossless reference may
            // share full-window scores. Each coordinate still encodes, proves
            // alignment and requested depth, and undergoes playback validation.
            const scoreCache = !screeningOnly && !legacyAudit && !this.experiment.frameMetricScorer &&
              scoringReferences[index] && sourcePreparationKey ? request.referenceClips : undefined
            const hashStartedAt = performance.now()
            const artifactStat = scoreCache ? await fs.lstat(outputPath, { bigint: true }) : undefined
            const artifactIdentity = artifactStat ? await hashOptimStreamSourceIdentity(outputPath, artifactStat, request.signal) : undefined
            if (artifactIdentity) this.environment.log?.debug('[MeasuredOptimization]', 'Sample score identity', {
              encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
              sampleIndex: index, sha256: artifactIdentity.sha256, wallMs: Math.round(performance.now() - hashStartedAt),
            })
            const verifyArtifact = async () => {
              request.signal?.throwIfAborted()
              if (artifactStat && !sameOptimStreamSourceStat(artifactStat, await fs.lstat(outputPath, { bigint: true })))
                throw new Error('Encoded sample changed during scoring')
            }
            const scoreWindow = async (kind: 'primary' | 'structural', metricLogPath: string,
              measure: () => ReturnType<FrameMetricScorer['score']>) => {
              const fresh = async () => {
                const scores = await measure()
                await verifyArtifact()
                await fs.unlink(metricLogPath)
                return scores
              }
              if (!scoreCache || !artifactIdentity) return fresh()
              const receipt = await scoreCache.score(sourcePreparationKey + ':' + index, artifactIdentity.sha256, kind, fresh)
              await verifyArtifact()
              this.environment.log?.debug('[MeasuredOptimization]', 'Sample score reuse', {
                encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
                sampleIndex: index, kind, reused: receipt.reused,
              })
              return receipt.scores
            }
            const grainSource = grainSources[index]
            const grainLog = path.join(request.outputDirectory, stem + '.structural.json')
            let pairedStructural: Awaited<ReturnType<FrameMetricScorer['score']>> | undefined
            const { vmafScores, cambiScores } = metrics ?? await scoreWindow('primary', logPath, async () => {
              const expectedFrames = referenceSamples[index].frames
              const metric = fullWindowScorer(metricBasis!, referenceSamples[index])
              // Windows FFmpeg smoke test matched every primary
              // and structural VMAF/CAMBI value against separate invocations.
              if (!legacyAudit && !screeningOnly && grainSource.status === 'measured' &&
                  !validationFilter && !request.referenceInputArgs?.length &&
                  !this.experiment.frameMetricScorer && this.frameMetricScorer instanceof FfmpegFrameMetricScorer) {
                ownedPaths.add(grainLog)
                const primaryRequest = { binary, distortedPath: outputPath, referencePath: scoringReference,
                  logPath, expectedFrames, window: scoringWindow, signal: request.signal, distortedStartSeconds: 0,
                  referenceInputArgs: [], distortedInputArgs: [], metric }
                const started = performance.now()
                const [primary, structural] = await this.frameMetricScorer.scoreMany([primaryRequest, {
                  ...primaryRequest, logPath: grainLog, referenceFilter: GRAIN_REMOVAL_FILTER, distortedFilter: GRAIN_REMOVAL_FILTER,
                }])
                pairedStructural = this.validateFrameScores(structural, expectedFrames)
                this.environment.log?.debug('[MeasuredOptimization]', 'Combined primary and structural scoring timing', {
                  encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
                  sampleIndex: index, wallMs: Math.round(performance.now() - started),
                })
                return this.validateFrameScores(primary, expectedFrames)
              }
              return this.measureFrameMetrics(binary, outputPath, scoringReference, logPath, expectedFrames, scoringWindow,
                request.signal, undefined, 0, validationFilter, request.referenceInputArgs, metric)
            })
            this.environment.log?.debug('[MeasuredOptimization]', 'Primary scoring timing', {
              encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
              sampleIndex: index, screeningOnly, combined: pairedStructural !== undefined, referenceClip: Boolean(scoringReferences[index]),
              wallMs: Math.round(performance.now() - scoringStartedAt),
            })
            let grainDiagnostic: GrainWindowEvidence | undefined
            if (grainSource.status === 'unavailable') {
              grainDiagnostic = { sampleIndex: index, source: grainSource, acceptanceEvaluated: false }
            } else if (!screeningOnly) {
              ownedPaths.add(grainLog)
              const structuralStartedAt = performance.now()
              const structural = await scoreWindow('structural', grainLog, async () =>
                pairedStructural ?? await this.measureFrameMetrics(binary, outputPath, scoringReference, grainLog,
                  referenceSamples[index].frames, scoringWindow,
                  request.signal, undefined, 0, GRAIN_REMOVAL_FILTER, [],
                  fullWindowScorer(metricBasis!, referenceSamples[index]), [], GRAIN_REMOVAL_FILTER))
              this.environment.log?.debug('[MeasuredOptimization]', 'Structural scoring timing', {
                encoder: candidate.encoder, gpuId: candidate.gpuId, preset: candidate.preset, quality: candidate.quality,
                sampleIndex: index, combined: pairedStructural !== undefined, wallMs: Math.round(performance.now() - structuralStartedAt),
              })
              const synthesis = candidate.measuredEncoderControl && isNativeGrainControl(candidate.measuredEncoderControl)
                ? await this.inspectNativeAv1Synthesis(binary, outputPath, { startSeconds: 0, durationSeconds: length }, outputSample, request.signal)
                : undefined
              grainDiagnostic = { sampleIndex: index, source: grainSource,
                structural: { frames: structural.vmafScores.length, ...summarizeFrameScores(structural.vmafScores, structural.cambiScores) },
                ...(synthesis ? { synthesis } : {}),
                acceptanceEvaluated: false }
            }
            this.environment.log?.debug('[MeasuredOptimization]', 'Candidate sample evidence', { encoder: candidate.encoder, preset: candidate.preset, quality: candidate.quality, sampleIndex: index, sourcePath: request.inputPath, samplePath: outputPath, startSeconds: starts[index], durationSeconds: length, reference: sampleTimingSummary(referenceSamples[index]), output: sampleTimingSummary(outputSample), sourceSelfVmaf: sourceSelfVmafs[index], scoredFrames: vmafScores.length, vmafFirst: vmafScores.slice(0, 5), vmafLast: vmafScores.slice(-5), referenceFilter: request.referenceFilter, referenceInputArgs: request.referenceInputArgs, ffmpegArgs: args })
            this.environment.log?.info('[MeasuredOptimization]', 'Candidate quality window evidence', {
              encoder: candidate.encoder,
              gpuId: candidate.gpuId,
              preset: candidate.preset,
              quality: candidate.quality,
              sampleIndex: index,
              screeningOnly,
              longestContinuousLowVmafRun: legacyAudit && request.qualityProfile
                ? findLongestContinuousLowVmafRun(request.qualityProfile, vmafScores, referenceSamples[index].timestamps.slice(0, vmafScores.length))
                : undefined,
            })
            this.environment.log?.info('[MeasuredOptimization]', `stage=scoring encoder=${candidate.encoder} preset=${candidate.preset} quality=${candidate.quality} sample=${index} durationMs=${Math.round(performance.now() - scoringStartedAt)}`)
              sample = {
              metricBasis,
              ...(grainDiagnostic ? { grainDiagnostic } : {}),
                encoder: candidate.encoder,
                gpuId: candidate.gpuId,
              preset: candidate.preset,
              quality: candidate.quality,
              sampleIndex: index,
              outputBytes,
              sampledDurationSeconds: sourceSamples[index].durationSeconds,
              encodingDurationMs,
              vmafScores,
              cambiScores,
              sourceSelfVmaf: sourceSelfVmafs[index],
              sourceCambiMean: sourceCambiMeans[index],
              samplePath: outputPath,
              ...(candidate.measuredRateControlMode ? { measuredRateControlMode: candidate.measuredRateControlMode } : {}),
              ...(candidate.measuredBitDepth === undefined ? {} : { measuredBitDepth: candidate.measuredBitDepth }),
              ...(candidate.measuredEncoderControl ? { measuredEncoderControl: candidate.measuredEncoderControl } : {}),
              screeningOnly,
            }
            measuredSamples.push(sample)
            request.onSampleScored?.(structuredClone(sample))
            await request.onSampleMeasured?.(structuredClone(sample))
            if (request.onSampleMeasured && request.retainSamples !== false) retainedPaths.add(outputPath)
          }
          observedSampleBytes += sample.outputBytes
          candidateSamples.push(sample)
          qualityRejectedReason = legacyAudit && request.qualityProfile ? getImpossibleQualityReason(request.qualityProfile, candidateSamples.flatMap(sample => sample.vmafScores), candidateSamples.flatMap(sample => sample.cambiScores), referenceSamples.reduce((sum, sample) => sum + sample.frames, 0)) : undefined
          if (!qualityRejectedReason) {
            const validationStartedAt = performance.now()
            if (decodeReceipt) {
              request.signal?.throwIfAborted()
              if (!sameOptimStreamSourceStat(decodeReceipt.identity, await fs.lstat(sample.samplePath, { bigint: true })))
                throw new Error('Encoded sample changed after strict software decode')
              const { sampleIndex, status, wallMs, blocker } = decodeReceipt
              request.onSampleSoftwareDecode?.({ sampleIndex, status, wallMs })
              if (blocker) playbackBlockers.add(blocker)
            }
            for (const blocker of await request.validateSample?.(sample.samplePath) ?? []) playbackBlockers.add(blocker)
            this.environment.log?.info('[MeasuredOptimization]', `stage=playback-validation encoder=${candidate.encoder} preset=${candidate.preset} quality=${candidate.quality} sample=${index} durationMs=${Math.round(performance.now() - validationStartedAt)}`)
          }
          if (playbackBlockers.size || qualityRejectedReason) {
            this.environment.log?.info('[MeasuredOptimization]', `stage=candidate-rejected encoder=${candidate.encoder} preset=${candidate.preset} quality=${candidate.quality} measuredSamples=${candidateSamples.length}/${starts.length} reason=${qualityRejectedReason ?? [...playbackBlockers].join('; ')}`)
            break
          }
        }
        if (savingsRejected) continue
        if (legacyAudit && request.includeSdrV1Diagnostic) {
          for (const sample of candidateSamples) {
            if (sample.screeningOnly) continue
            const index = sample.sampleIndex
            const logPath = path.join(request.outputDirectory, measuredSampleStem(candidate, index) + '.sdr-v1.json')
            ownedPaths.add(logPath)
            const { vmafScores, cambiScores } = await this.measureFrameMetrics(
              binary, sample.samplePath, request.inputPath, logPath, referenceSamples[index].frames,
              { startSeconds: starts[index], durationSeconds: length }, request.signal, undefined, undefined,
              request.referenceFilter, request.referenceInputArgs,
              { model: SDR_VMAF_V1_MODEL_VERSION, preprocessing: 'format=yuv420p10le', threads: 1 },
            )
            sdrV1Diagnostics.push({ candidateKey: candidateEncodingKey(candidate), sampleIndex: index, frames: vmafScores.length,
              model: SDR_VMAF_V1_MODEL_VERSION, ...summarizeFrameScores(vmafScores, cambiScores), acceptanceEvaluated: false })
            await fs.unlink(logPath)
          }
        }
        const scores = candidateSamples.flatMap(sample => sample.vmafScores)
        const banding = candidateSamples.flatMap(sample => sample.cambiScores)
        const pooledScores = summarizeFrameScores(scores, banding)
        const sampleResponseFingerprint = createHash('sha256').update(JSON.stringify(candidateSamples.map(sample => [
          metricBasis?.model, sample.sampleIndex, sample.sampledDurationSeconds, sample.outputBytes, sample.screeningOnly ?? false,
          sample.vmafScores, sample.cambiScores,
        ]))).digest('hex')
        const grainDiagnostics = candidateSamples.flatMap(sample => sample.grainDiagnostic ? [sample.grainDiagnostic] : [])
        const qualityWindows = request.captureQualityWindows ? candidateSamples.filter(sample => !sample.screeningOnly).map(sample => ({
          startSeconds: starts[sample.sampleIndex], durationSeconds: length, frames: sample.vmafScores.length,
          ...summarizeFrameScores(sample.vmafScores, sample.cambiScores),
        })) : undefined
        measured.push({ metricBasis, grainDiagnostics, ...(qualityWindows ? { qualityWindows } : {}), ...(candidate.measuredEncoderControl ? { measuredEncoderControl: candidate.measuredEncoderControl } : {}), ...(candidate.measuredBitDepth === undefined ? {} : { measuredBitDepth: candidate.measuredBitDepth }), ...(candidate.measuredRateControlMode ? { measuredRateControlMode: candidate.measuredRateControlMode } : {}), sampleResponseFingerprint, incompleteMeasurement: candidateSamples.reduce((sum, sample) => sum + sample.vmafScores.length, 0) < referenceSamples.reduce((sum, sample) => sum + sample.frames, 0), qualityRejectedReason, encoder: candidate.encoder, gpuId: candidate.gpuId, quality: candidate.quality, preset: candidate.preset, outputBytes: candidateSamples.reduce((sum, sample) => sum + sample.outputBytes, 0), sampledDurationSeconds: candidateSamples.reduce((sum, sample) => sum + sample.sampledDurationSeconds, 0), encodingDurationMs: candidateSamples.reduce((sum, sample) => sum + sample.encodingDurationMs, 0), ...pooledScores, ...poolSourceControlMetrics(candidateSamples.map(sample => ({ frames: sourceSamples[sample.sampleIndex].frames, sourceSelfVmaf: sample.sourceSelfVmaf, sourceCambiMean: sample.sourceCambiMean }))), samplePaths: request.retainSamples === false ? undefined : candidateSamples.map(sample => sample.samplePath), playbackBlockers: [...playbackBlockers] })
        await request.onCandidateMeasured?.(structuredClone(measured), measured.length === request.candidates.length)
        if (request.retainSamples === false) {
          for (const sample of candidateSamples) {
            await fs.rm(sample.samplePath, { force: true })
            retainedPaths.delete(sample.samplePath)
            ownedPaths.delete(sample.samplePath)
          }
        } else if (request.onCandidateMeasured) for (const sample of candidateSamples) retainedPaths.add(sample.samplePath)
      }
      if (!request.onCandidateMeasured) for (const candidate of measured) for (const samplePath of candidate.samplePaths ?? []) retainedPaths.add(samplePath)
      result = { metricBasis: metricBasis!, candidates: measured, vmafAvailable: true, cambiAvailable: true,
        ...(legacyAudit && request.includeSdrV1Diagnostic ? { sdrV1Diagnostics } : {}),
        ...(sampledSavingsRejections.length ? { sampledSavingsRejections } : {}) }
    } catch (error) {
      failure = error
    } finally {
      const cleanup = failure instanceof OptimStreamTerminationError ? [] : await Promise.allSettled([...ownedPaths].filter(filePath => !retainedPaths.has(filePath)).map(filePath => fs.rm(filePath, { force: true })))
      const errors = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
      if (errors.length) cleanupFailure = new Error(`Measured optimization artifact cleanup failed: ${errors.map(getErrorMessage).join('; ')}`)
    }
    if (failure !== undefined && cleanupFailure) throw new Error(`Measured optimization failed: ${getErrorMessage(failure)}; ${cleanupFailure.message}`)
    if (failure !== undefined) throw failure
    if (cleanupFailure) throw cleanupFailure
    if (!result) throw new Error('Measured optimization completed without a result')
    return result
  }
}
