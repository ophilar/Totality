export const SOURCE_NOISE_VERSION: 2
export type NoisePlane = 'y' | 'u' | 'v'
export type NativeNoisePixelFormat = 'yuv420p' | 'yuv420p10le'
export type SourceNoiseClassification = 'low-temporal-noise' | 'noise-like' | 'strong-noise-like' | 'uncertain'
interface Patch {
  sigma: number
  level: number
  horizontal: number | null
  vertical: number | null
  temporal: number | null
}
export interface NoiseWindow {
  framePairs: number
  bitDepth: 8 | 10
  observations: Record<NoisePlane, { examined: number; patches: Patch[] }>
}
export interface NoisePlaneEvidence {
  /** Robust temporal difference sigma / sqrt(2); not total noise when temporally correlated. */
  sigma: number | null
  sigmaP10: number | null
  sigmaP90: number | null
  temporalCorrelation: number | null
  spatialCorrelationX: number | null
  spatialCorrelationY: number | null
  acceptedPatches: number
  examinedPatches: number
  coverage: number
  supportingWindows: number
  intensityBins: Array<{ minimum: number; maximum: number; sigma: number | null; patches: number }>
}
export interface SourceNoiseEvidence {
  version: typeof SOURCE_NOISE_VERSION
  units: '8-bit-equivalent-code-values'
  bitDepth: 8 | 10 | null
  classification: SourceNoiseClassification
  /** Heuristic sample support only. */
  confidence: 'low' | 'medium'
  residualVariance: number | null
  temporalCorrelation: number | null
  flatRegionCoverage: number
  windows: number
  framePairs: number
  planes: Record<NoisePlane, NoisePlaneEvidence>
  reason?: string
}
export function analyzeSourceNoiseFrames(bytes: Uint8Array, width: number, height: number, pixelFormat: NativeNoisePixelFormat, tiles?: number): NoiseWindow
export function classifySourceNoise(windows: readonly NoiseWindow[], reason?: string): SourceNoiseEvidence
