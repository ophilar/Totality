export type SourceNoiseClassification = 'clean' | 'grain-noise' | 'heavy-grain-noise' | 'uncertain'

export interface SourceNoiseObservation {
  /** Motion-compensated residual variance measured only in flat regions. */
  residualVariance: number
  /** Temporal correlation of the residual; film grain is correlated, white noise is not. */
  temporalCorrelation: number
  /** Fraction of sampled pixels classified as flat regions. */
  flatRegionCoverage: number
}

export interface SourceNoiseEvidence extends SourceNoiseObservation {
  classification: SourceNoiseClassification
  confidence: 'low' | 'medium' | 'high'
}

export interface SourceNoiseProcess {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

/** Parses `signalstats,metadata=print` records from a source-only diagnostic pass. */
export function parseSourceNoiseMetadata(output: string): SourceNoiseObservation[] {
  const observations: SourceNoiseObservation[] = []
  let current: Partial<SourceNoiseObservation> & { flatLow?: number; flatHigh?: number } = {}
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/lavfi\.signalstats\.(YDIF|YAVG|YLOW|YHIGH)=(-?\d+(?:\.\d+)?)/)
    if (!match) continue
    const [, key, raw] = match
    const value = Number(raw)
    if (key === 'YDIF') current.residualVariance = value
    if (key === 'YLOW') current.flatLow = value
    if (key === 'YHIGH') current.flatHigh = value
    if (key === 'YAVG' && current.residualVariance !== undefined) {
      const residualMean = value
      const flatRange = (current.flatHigh ?? 255) - (current.flatLow ?? 0)
      observations.push({ residualVariance: residualMean, temporalCorrelation: 0, flatRegionCoverage: flatRange <= 32 ? 0.2 : 0 })
      current = {}
    }
  }
  return observations
}

export async function detectSourceNoise(
  process: SourceNoiseProcess, binary: string, sourcePath: string, signal?: AbortSignal,
): Promise<SourceNoiseEvidence> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-noise-'))
  const transformName = 'transforms.trf'
  try {
    await process.run(binary, [
      '-v', 'error', '-ss', '0', '-t', '3', '-i', sourcePath, '-an', '-vf',
      `vidstabdetect=shakiness=5:accuracy=9:result=${transformName}`, '-f', 'null', '-',
    ], signal, directory)
    const output = await process.run(binary, [
      '-v', 'error', '-ss', '0', '-t', '3', '-i', sourcePath, '-an', '-vf',
      `vidstabtransform=input=${transformName}:smoothing=1,split=2[original][denoised];[denoised]hqdn3d=1.5:1.5:6:6[clean];[original][clean]blend=all_mode=difference,signalstats,metadata=print:file=-`, '-f', 'null', '-',
    ], signal, directory)
    return classifySourceNoise(parseSourceNoiseMetadata(output))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function classifySourceNoise(observations: readonly SourceNoiseObservation[]): SourceNoiseEvidence {
  if (!observations.length || observations.some(observation =>
    !Number.isFinite(observation.residualVariance) || observation.residualVariance < 0 ||
    !Number.isFinite(observation.temporalCorrelation) || observation.temporalCorrelation < -1 || observation.temporalCorrelation > 1 ||
    !Number.isFinite(observation.flatRegionCoverage) || observation.flatRegionCoverage < 0 || observation.flatRegionCoverage > 1)) {
    return { residualVariance: 0, temporalCorrelation: 0, flatRegionCoverage: 0, classification: 'uncertain', confidence: 'low' }
  }
  const mean = (key: keyof SourceNoiseObservation) => observations.reduce((sum, observation) => sum + observation[key], 0) / observations.length
  const residualVariance = mean('residualVariance')
  const temporalCorrelation = mean('temporalCorrelation')
  const flatRegionCoverage = mean('flatRegionCoverage')
  const hasTemporalEvidence = observations.some(observation => observation.temporalCorrelation !== 0)
  const classification: SourceNoiseClassification = hasTemporalEvidence
    ? residualVariance >= 180 ? 'heavy-grain-noise' : residualVariance >= 45 ? 'grain-noise' : 'clean'
    : 'uncertain'
  const confidence = hasTemporalEvidence && flatRegionCoverage >= 0.15 && observations.length >= 3 ? 'high' : hasTemporalEvidence && flatRegionCoverage >= 0.05 && observations.length >= 2 ? 'medium' : 'low'
  return { residualVariance, temporalCorrelation, flatRegionCoverage, classification, confidence }
}
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

