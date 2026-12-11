import { LEGACY_VMAF_MODEL, SDR_VMAF_V1_MODEL, HDR_VMAF_V1_MODEL, VMAF_SCORE_MAXIMUM } from './OptimizationMetricContract.mjs'
export { LEGACY_VMAF_MODEL, SDR_VMAF_V1_MODEL, HDR_VMAF_V1_MODEL, VMAF_SCORE_MAXIMUM, isOptimizationMetricBasis, sameOptimizationMetricContract } from './OptimizationMetricContract.mjs'

/** Shared numeric contract for aggregate candidate evidence, independent of approval and cache ownership. */
export function hasValidMeasuredCandidateMetrics(candidate: {
  outputBytes?: unknown; sampledDurationSeconds?: unknown; vmafMean?: unknown; vmafP5?: unknown; cambiMean?: unknown
}): boolean {
  const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
  const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
  const vmaf = (value: unknown) => nonnegative(value) && value <= VMAF_SCORE_MAXIMUM
  return positive(candidate.outputBytes) && positive(candidate.sampledDurationSeconds) &&
    vmaf(candidate.vmafMean) && vmaf(candidate.vmafP5) && nonnegative(candidate.cambiMean)
}

export type OptimizationMetricBasis =
  | { model: typeof LEGACY_VMAF_MODEL; domain: 'sdr'; vmafMaximum: 100; qualityContract: 'legacy-audit'; colorEvidence: 'embedded' | 'inferred' | 'ambiguous'; rangeEvidence: 'embedded' | 'measured' | 'unknown' }
  | { model: typeof SDR_VMAF_V1_MODEL; domain: 'sdr'; vmafMaximum: 100; qualityContract: 'uncalibrated' | 'calibrated'; colorEvidence: 'embedded' | 'inferred' | 'ambiguous'; rangeEvidence: 'embedded' | 'measured' | 'unknown' }
  | { model: typeof HDR_VMAF_V1_MODEL; domain: 'hdr10'; vmafMaximum: 100; qualityContract: 'uncalibrated' | 'calibrated'; colorEvidence: 'embedded' | 'inferred' | 'ambiguous'; rangeEvidence: 'embedded' | 'measured' | 'unknown' }

export const LEGACY_VMAF_AUDIT: OptimizationMetricBasis =
  { model: LEGACY_VMAF_MODEL, domain: 'sdr', vmafMaximum: VMAF_SCORE_MAXIMUM, qualityContract: 'legacy-audit', colorEvidence: 'embedded', rangeEvidence: 'embedded' }

interface MetricFrameEvidence {
  width?: number
  height?: number
  pixelFormat?: string
  colorTransfer?: string
  colorPrimaries?: string
  colorSpace?: string
  colorRange?: string
  unsupportedHdrMetadata?: boolean
}

export type OptimizationMetricIneligibility = {
  domain: 'sdr' | 'hdr10' | 'hlg' | 'dynamic-hdr' | 'unknown'
  code: 'dynamic-hdr' | 'missing-frame-evidence' | 'unsupported-hlg' | 'unverified-colorimetry' |
    'unsupported-sdr-domain' | 'unsupported-hdr10-domain'
  message: string
}

export type OptimizationMetricEligibility =
  | { status: 'supported'; metricBasis: OptimizationMetricBasis }
  | { status: 'unsupported'; reason: OptimizationMetricIneligibility }

export class OptimizationMetricEligibilityError extends Error {
  constructor(readonly reason: OptimizationMetricIneligibility) {
    super(reason.message)
    this.name = 'OptimizationMetricEligibilityError'
  }
}

export function assessOptimizationMetricBasis(frame: MetricFrameEvidence): OptimizationMetricEligibility {
  const { width, height, pixelFormat, colorTransfer, colorPrimaries, colorSpace, colorRange, unsupportedHdrMetadata } = frame
  const domain = unsupportedHdrMetadata ? 'dynamic-hdr' : colorTransfer === 'smpte2084' ? 'hdr10'
    : colorTransfer === 'arib-std-b67' ? 'hlg' : colorTransfer === 'bt709' ? 'sdr' : 'unknown'
  const unsupported = (code: OptimizationMetricIneligibility['code'], message: string): OptimizationMetricEligibility =>
    ({ status: 'unsupported', reason: { domain, code, message } })
  if (unsupportedHdrMetadata) return unsupported('dynamic-hdr', 'Dolby Vision, HDR10+ and dynamic HDR are outside the SDR VMAF measurement domain')
  const hasSdrTag = [colorTransfer, colorPrimaries, colorSpace].includes('bt709')
  const hasHdrTag = [colorTransfer, colorPrimaries, colorSpace].some(tag => ['smpte2084', 'arib-std-b67', 'bt2020', 'bt2020nc'].includes(tag ?? ''))
  if (hasSdrTag && hasHdrTag) return unsupported('unverified-colorimetry', 'Contradictory SDR and HDR color metadata is blocked')
  if (colorTransfer === 'smpte2084' || colorTransfer === 'arib-std-b67' || colorPrimaries === 'bt2020' || colorSpace === 'bt2020nc') {
    return unsupported(colorTransfer === 'arib-std-b67' ? 'unsupported-hlg' : 'unsupported-hdr10-domain', 'HDR video is outside the SDR optimization measurement domain')
  }
  if (!width || !height || !pixelFormat || (!['tv', 'pc'].includes(colorRange ?? '') && !(pixelFormat === 'yuv420p' &&
      [colorTransfer, colorPrimaries, colorSpace].every(tag => !tag || tag === 'unknown' || tag === 'unspecified')))) {
    return unsupported('missing-frame-evidence', 'VMAF v1 requires verified geometry, pixel format and color range')
  }
  const explicitSdr = colorTransfer === 'bt709' && colorPrimaries === 'bt709' && colorSpace === 'bt709'
  const metadataFree = [colorTransfer, colorPrimaries, colorSpace].every(tag => !tag || tag === 'unknown' || tag === 'unspecified') && pixelFormat === 'yuv420p'
  if ((!explicitSdr && !metadataFree) || !/^yuv420p(?:10le)?$/.test(pixelFormat)) {
    return unsupported('unverified-colorimetry', 'SDR classification requires coherent BT.709 metadata or metadata-free 8/10-bit 4:2:0 evidence')
  }
  const colorEvidence = explicitSdr ? 'embedded' : 'inferred'
  const rangeEvidence = colorRange === 'tv' || colorRange === 'pc' ? 'embedded' : 'unknown'
  return { status: 'supported', metricBasis: { model: SDR_VMAF_V1_MODEL, domain: 'sdr', vmafMaximum: VMAF_SCORE_MAXIMUM,
    // Model eligibility and geometry do not establish a subjective acceptance floor.
    qualityContract: 'uncalibrated', colorEvidence, rangeEvidence } }
}

export function resolveOptimizationMetricBasis(frame: MetricFrameEvidence): OptimizationMetricBasis {
  const result = assessOptimizationMetricBasis(frame)
  if (result.status === 'unsupported') throw new OptimizationMetricEligibilityError(result.reason)
  return result.metricBasis
}

/** An encoded output is not an independent source. For a verified SDR
 * 8-to-10-bit conversion, retain the reference's inferred scoring domain only
 * when every decoded color tag (including absent tags) and the known range
 * are unchanged. Standalone untagged 10-bit sources remain unsupported. */
export function resolveReferenceBoundOutputMetricBasis(reference: MetricFrameEvidence, output: MetricFrameEvidence,
  allowSdrBitDepthChange: boolean): OptimizationMetricBasis {
  const eligibility = assessOptimizationMetricBasis(output)
  if (eligibility.status === 'supported') return eligibility.metricBasis
  if (allowSdrBitDepthChange && eligibility.reason.code === 'unverified-colorimetry' &&
      reference.pixelFormat === 'yuv420p' && output.pixelFormat === 'yuv420p10le' &&
      reference.width === output.width && reference.height === output.height &&
      (reference.colorRange === 'tv' || reference.colorRange === 'pc') &&
      (['colorRange', 'colorSpace', 'colorPrimaries', 'colorTransfer'] as const)
        .every(tag => reference[tag] === output[tag])) {
    const basis = resolveOptimizationMetricBasis(reference)
    if (basis.domain === 'sdr' && basis.colorEvidence === 'inferred' && basis.rangeEvidence === 'embedded') return basis
  }
  throw new OptimizationMetricEligibilityError(eligibility.reason)
}
