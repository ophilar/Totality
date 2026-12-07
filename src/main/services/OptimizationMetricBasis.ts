export const LEGACY_VMAF_MODEL = 'vmaf_v0.6.1'
export const SDR_VMAF_V1_MODEL = 'vmaf_v1.0.16_3d0h'
export const HDR_VMAF_V1_MODEL = 'hdr_vmaf_v1.1.8_3d0h'
export const VMAF_SCORE_MAXIMUM = 100 as const

export type OptimizationMetricBasis =
  | { model: typeof LEGACY_VMAF_MODEL; domain: 'sdr'; vmafMaximum: 100; qualityContract: 'legacy-audit' }
  | { model: typeof SDR_VMAF_V1_MODEL; domain: 'sdr'; vmafMaximum: 100; qualityContract: 'uncalibrated' | 'calibrated' }
  | { model: typeof HDR_VMAF_V1_MODEL; domain: 'hdr10'; vmafMaximum: 100; qualityContract: 'uncalibrated' | 'calibrated' }

export const LEGACY_VMAF_AUDIT: OptimizationMetricBasis =
  { model: LEGACY_VMAF_MODEL, domain: 'sdr', vmafMaximum: VMAF_SCORE_MAXIMUM, qualityContract: 'legacy-audit' }

/** Validate the metric identity at persisted and replay evidence boundaries. */
export function isOptimizationMetricBasis(value: unknown): value is OptimizationMetricBasis {
  if (!value || typeof value !== 'object') return false
  const m = value as Partial<OptimizationMetricBasis>
  return m.vmafMaximum === VMAF_SCORE_MAXIMUM && (
    (m.model === LEGACY_VMAF_MODEL && m.domain === 'sdr' && m.qualityContract === 'legacy-audit') ||
    (m.model === SDR_VMAF_V1_MODEL && m.domain === 'sdr' && ['uncalibrated', 'calibrated'].includes(m.qualityContract as string)) ||
    (m.model === HDR_VMAF_V1_MODEL && m.domain === 'hdr10' && ['uncalibrated', 'calibrated'].includes(m.qualityContract as string)))
}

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
  if (unsupportedHdrMetadata) return unsupported('dynamic-hdr', 'Dolby Vision and dynamic HDR are outside the HDR10 VMAF measurement domain')
  if (!width || !height || !pixelFormat || !['tv', 'pc'].includes(colorRange ?? '')) {
    return unsupported('missing-frame-evidence', 'VMAF v1 requires verified geometry, pixel format and color range')
  }
  if (colorTransfer === 'smpte2084') {
    if (colorPrimaries !== 'bt2020' || colorSpace !== 'bt2020nc' || !/^yuv420p(?:10|12|16)le$/.test(pixelFormat)) {
      return unsupported('unsupported-hdr10-domain', 'Native HDR VMAF requires fully tagged 10+ bit PQ/BT.2020 HDR10')
    }
    return { status: 'supported', metricBasis: { model: HDR_VMAF_V1_MODEL, domain: 'hdr10', vmafMaximum: VMAF_SCORE_MAXIMUM, qualityContract: 'uncalibrated' } }
  }
  if (width > 1920 || height !== 1080 || colorTransfer !== 'bt709' || colorPrimaries !== 'bt709' || colorSpace !== 'bt709' || !/^yuv420p(?:10le)?$/.test(pixelFormat)) {
    const code = domain === 'hlg' ? 'unsupported-hlg'
      : [colorTransfer, colorPrimaries, colorSpace].some(tag => !tag || tag === 'unknown' || tag === 'unspecified') ? 'unverified-colorimetry' : 'unsupported-sdr-domain'
    return unsupported(code, 'SDR VMAF v1 requires tagged 1080-line BT.709 8/10-bit 4:2:0 evidence; other domains require separate calibration')
  }
  return { status: 'supported', metricBasis: { model: SDR_VMAF_V1_MODEL, domain: 'sdr', vmafMaximum: VMAF_SCORE_MAXIMUM, qualityContract: 'uncalibrated' } }
}

export function resolveOptimizationMetricBasis(frame: MetricFrameEvidence): OptimizationMetricBasis {
  const result = assessOptimizationMetricBasis(frame)
  if (result.status === 'unsupported') throw new OptimizationMetricEligibilityError(result.reason)
  return result.metricBasis
}
