import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { MediaProcessExitError } from './transcoding/OptimStreamMediaProcess'

export type SourceNoiseClassification = 'clean' | 'grain-noise' | 'heavy-grain-noise' | 'uncertain'

export interface SourceNoiseObservation {
  /** Finest-scale diagonal Haar residual power in locally flat 8-bit luma blocks. */
  residualVariance: number
  /** Pearson correlation between paired residuals; zero is a valid observation. */
  temporalCorrelation: number
  /** Fraction of native sampled pixels in accepted flat, stable blocks. */
  flatRegionCoverage: number
}

export interface SourceNoiseEvidence extends SourceNoiseObservation {
  classification: SourceNoiseClassification
  confidence: 'low' | 'medium' | 'high'
  reason?: string
}

export interface SourceNoiseProcess {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

const BLOCK = 8
const CROP = 256
const FRAMES = 8
const FLAT_RANGE = 12
const MAX_MEAN_SHIFT = 4

/** A diagnostic, not an estimator of film-grain provenance or a quality gate. */
export function analyzeSourceNoiseFrames(bytes: Uint8Array, width: number, height: number): SourceNoiseObservation[] {
  const frameSize = width * height
  if (!Number.isSafeInteger(frameSize) || width < BLOCK || height < BLOCK || bytes.length % frameSize !== 0) {
    throw new Error('Invalid raw source noise frames')
  }
  const observations: SourceNoiseObservation[] = []
  const blocks = Math.floor(width / BLOCK) * Math.floor(height / BLOCK)
  for (let offset = frameSize; offset < bytes.length; offset += frameSize) {
    let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0, flat = 0
    for (let y = 0; y + BLOCK <= height; y += BLOCK) for (let x = 0; x + BLOCK <= width; x += BLOCK) {
      const residuals: Array<[number, number]> = []
      let lowX = Infinity, highX = -Infinity, lowY = Infinity, highY = -Infinity, meanX = 0, meanY = 0
      for (let dy = 0; dy < BLOCK; dy += 2) for (let dx = 0; dx < BLOCK; dx += 2) {
        const i = (y + dy) * width + x + dx
        const previous = offset - frameSize + i, current = offset + i
        const a = bytes[previous], b = bytes[previous + 1], c = bytes[previous + width], d = bytes[previous + width + 1]
        const e = bytes[current], f = bytes[current + 1], g = bytes[current + width], h = bytes[current + width + 1]
        const mx = (a + b + c + d) / 4, my = (e + f + g + h) / 4
        lowX = Math.min(lowX, mx); highX = Math.max(highX, mx)
        lowY = Math.min(lowY, my); highY = Math.max(highY, my)
        meanX += mx; meanY += my
        residuals.push([(a - b - c + d) / 2, (e - f - g + h) / 2])
      }
      if (highX - lowX > FLAT_RANGE || highY - lowY > FLAT_RANGE ||
          Math.abs(meanX - meanY) / residuals.length > MAX_MEAN_SHIFT) continue
      flat++
      for (const [a, b] of residuals) {
        n++; sx += a; sy += b; xx += a * a; yy += b * b; xy += a * b
      }
    }
    if (n === 0) continue
    const vx = Math.max(0, xx - sx * sx / n), vy = Math.max(0, yy - sy * sy / n)
    const denominator = Math.sqrt(vx * vy)
    observations.push({
      residualVariance: (vx + vy) / (2 * n),
      temporalCorrelation: denominator > 0 ? Math.max(-1, Math.min(1, (xy - sx * sy / n) / denominator)) : 0,
      flatRegionCoverage: flat / blocks,
    })
  }
  return observations
}

export function classifySourceNoise(observations: readonly SourceNoiseObservation[]): SourceNoiseEvidence {
  if (!observations.length || observations.some(observation =>
    !Number.isFinite(observation.residualVariance) || observation.residualVariance < 0 ||
    !Number.isFinite(observation.temporalCorrelation) || Math.abs(observation.temporalCorrelation) > 1 ||
    !Number.isFinite(observation.flatRegionCoverage) || observation.flatRegionCoverage < 0 || observation.flatRegionCoverage > 1)) {
    return { residualVariance: 0, temporalCorrelation: 0, flatRegionCoverage: 0, classification: 'uncertain', confidence: 'low', reason: 'no-comparable-flat-region-evidence' }
  }
  const mean = (key: keyof SourceNoiseObservation) => observations.reduce((sum, observation) => sum + observation[key], 0) / observations.length
  const residualVariance = mean('residualVariance')
  const temporalCorrelation = mean('temporalCorrelation')
  const flatRegionCoverage = mean('flatRegionCoverage')
  const adequate = flatRegionCoverage >= 0.05 && observations.length >= 2
  const classification: SourceNoiseClassification = !adequate ? 'uncertain' :
    residualVariance >= 180 ? 'heavy-grain-noise' : residualVariance >= 45 ? 'grain-noise' : 'clean'
  const confidence = adequate && flatRegionCoverage >= 0.15 && observations.length >= 3 ? 'high' : adequate ? 'medium' : 'low'
  return { residualVariance, temporalCorrelation, flatRegionCoverage, classification, confidence,
    ...(!adequate ? { reason: 'insufficient-flat-region-coverage' } : {}) }
}

/** Bounded source-only native luma crops. The result never authorizes an encode. */
export async function detectSourceNoise(
  process: SourceNoiseProcess, binary: string, sourcePath: string,
  video: { width?: number; height?: number; durationMs?: number }, signal?: AbortSignal,
): Promise<SourceNoiseEvidence> {
  const width = Math.floor(Math.min(CROP, video.width ?? 0) / BLOCK) * BLOCK
  const height = Math.floor(Math.min(CROP, video.height ?? 0) / BLOCK) * BLOCK
  const unavailable = (reason: string): SourceNoiseEvidence => ({ ...classifySourceNoise([]), reason })
  if (width < BLOCK || height < BLOCK || !Number.isFinite(video.durationMs) || video.durationMs! <= 0) return unavailable('missing-source-geometry')
  const timeout = AbortSignal.timeout(10_000)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-noise-'))
  const observations: SourceNoiseObservation[] = []
  try {
    for (const [index, position] of [0.1, 0.5, 0.9].entries()) {
      lifetime.throwIfAborted()
      const output = path.join(directory, `luma-${index}.raw`)
      await process.run(binary, ['-v', 'error', '-ss', String(video.durationMs! * position / 1000),
        '-i', sourcePath, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf',
        `crop=${width}:${height},extractplanes=y,format=gray`, '-frames:v', String(FRAMES),
        '-pix_fmt', 'gray', '-f', 'rawvideo', '-y', output], lifetime)
      const bytes = await readFile(output)
      if (bytes.length > width * height * FRAMES) throw new Error('Source noise sample exceeded its frame limit')
      observations.push(...analyzeSourceNoiseFrames(bytes, width, height))
    }
    return classifySourceNoise(observations)
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted && (error === timeout.reason || error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) return unavailable('noise-diagnostic-timeout')
    if (error instanceof MediaProcessExitError && error.code !== null &&
        !/no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(error.stderr)) {
      return unavailable('noise-diagnostic-decode-failed: ' + error.message)
    }
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
