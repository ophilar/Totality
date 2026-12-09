import { describe, expect, it } from 'vitest'
import {
  assessOptimizationMetricBasis, resolveOptimizationMetricBasis, OptimizationMetricEligibilityError,
} from '@main/services/OptimizationMetricBasis'

const sdr = { width: 1920, height: 1080, pixelFormat: 'yuv420p', colorTransfer: 'bt709',
  colorPrimaries: 'bt709', colorSpace: 'bt709', colorRange: 'tv' }
const hdr = { ...sdr, width: 3840, height: 2160, pixelFormat: 'yuv420p10le', colorTransfer: 'smpte2084',
  colorPrimaries: 'bt2020', colorSpace: 'bt2020nc' }

describe('optimization metric eligibility', () => {
  it.each([
    [sdr, 'sdr', 'vmaf_v1.0.16_3d0h'],
    [{ ...sdr, pixelFormat: 'yuv420p10le' }, 'sdr', 'vmaf_v1.0.16_3d0h'],
  ] as const)('returns the official model route for %o', (frame, domain, model) => {
    const metricBasis = { domain, model, vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' }
    expect(assessOptimizationMetricBasis(frame)).toEqual({ status: 'supported', metricBasis })
    expect(resolveOptimizationMetricBasis(frame)).toEqual(metricBasis)
  })

  it.each([
    [{ ...hdr, unsupportedHdrMetadata: true }, 'dynamic-hdr', 'dynamic-hdr', 'outside the SDR'],
    [{ ...hdr, colorRange: undefined }, 'hdr10', 'unsupported-hdr10-domain', 'outside the SDR'],
    [{ ...hdr, pixelFormat: 'yuv420p' }, 'hdr10', 'unsupported-hdr10-domain', 'outside the SDR'],
    [{ ...hdr, colorTransfer: 'arib-std-b67' }, 'hlg', 'unsupported-hlg', 'outside the SDR'],
    [{ ...sdr, colorTransfer: undefined, colorPrimaries: undefined }, 'unknown', 'unverified-colorimetry', 'coherent BT.709'],
    [{ ...sdr, colorPrimaries: 'unknown' }, 'sdr', 'unverified-colorimetry', 'coherent BT.709'],
  ] as const)('distinguishes refusals without selecting a substitute model: %o', (frame, domain, code, message) => {
    const assessed = assessOptimizationMetricBasis(frame)
    expect(assessed).toEqual({ status: 'unsupported', reason: { domain, code, message: expect.stringContaining(message) } })
    try {
      resolveOptimizationMetricBasis(frame)
      throw new Error('Unsupported evidence unexpectedly resolved')
    } catch (error) {
      expect(error).toBeInstanceOf(OptimizationMetricEligibilityError)
      if (assessed.status === 'unsupported' && error instanceof OptimizationMetricEligibilityError) {
        expect(error.reason).toEqual(assessed.reason)
        expect(error.message).toEqual(assessed.reason.message)
      }
    }
  })
})

it('accepts tagged sub-1080p SDR as inferred-quality evidence for finalist validation', () => {
  expect(resolveOptimizationMetricBasis({ ...sdr, height: 720 })).toMatchObject({
    domain: 'sdr', model: 'vmaf_v1.0.16_3d0h', qualityContract: 'uncalibrated', colorEvidence: 'embedded',
  })
})

it('accepts metadata-free 8-bit SDR with unknown range as probable SDR only', () => {
  expect(resolveOptimizationMetricBasis({ width: 640, height: 480, pixelFormat: 'yuv420p' })).toMatchObject({
    domain: 'sdr', colorEvidence: 'inferred', rangeEvidence: 'unknown', qualityContract: 'uncalibrated',
  })
})

it('does not treat metadata-free 1080p SDR as perceptually calibrated', () => {
  expect(resolveOptimizationMetricBasis({ width: 1920, height: 1080, pixelFormat: 'yuv420p' })).toMatchObject({
    domain: 'sdr', colorEvidence: 'inferred', rangeEvidence: 'unknown', qualityContract: 'uncalibrated',
  })
})
