import type { OptimizationMetricBasis } from './OptimizationMetricBasis'

export const LEGACY_VMAF_MODEL: 'vmaf_v0.6.1'
export const SDR_VMAF_V1_MODEL: 'vmaf_v1.0.16_3d0h'
export const HDR_VMAF_V1_MODEL: 'hdr_vmaf_v1.1.8_3d0h'
export const VMAF_SCORE_MAXIMUM: 100
export function isOptimizationMetricBasis(value: unknown): value is OptimizationMetricBasis
export function sameOptimizationMetricContract(expected: unknown, observed: unknown): boolean
