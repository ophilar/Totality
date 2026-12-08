import { describe, expect, it } from 'vitest'
import { analyzeSourceNoiseFrames, classifySourceNoise } from '@main/services/SourceNoiseEstimation.mjs'

const width = 128, height = 128, size = width * height * 3 / 2, frames = 8
function gaussianGenerator(seed: number) {
  const uniform = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return (seed + 0.5) / 4294967296
  }
  return () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform())
}
function sample(pixel: (position: number, frame: number) => number, depth: 8 | 10 = 8) {
  const bytes = new Uint8Array(size * frames * (depth === 10 ? 2 : 1))
  const view = new DataView(bytes.buffer)
  const scale = 2 ** (depth - 8)
  for (let i = 0; i < size * frames; i++) {
    const value = Math.max(0, Math.min(255 * scale, Math.round(pixel(i % size, Math.floor(i / size)) * scale)))
    if (depth === 8) view.setUint8(i, value)
    else view.setUint16(i * 2, value, true)
  }
  return analyzeSourceNoiseFrames(bytes, width, height, depth === 8 ? 'yuv420p' : 'yuv420p10le')
}
describe('native paired-frame noise estimation', () => {
  it.each([0, 2, 4, 8, 10, 14, 20, 30])('retains flat Gaussian patches at sigma %s', sigma => {
    const random = gaussianGenerator(937)
    const window = () => sample(() => 128 + sigma * random())
    const evidence = classifySourceNoise([window(), window()])
    expect(evidence.planes.y.sigma).not.toBeNull()
    expect(Math.abs(evidence.planes.y.sigma! - sigma)).toBeLessThan(2.5)
    expect(evidence.planes.y.coverage).toBeGreaterThan(0.9)
    expect(evidence.classification).not.toBe('uncertain')
    expect(evidence.confidence).toBe('medium')
  })
  it.each([false, true])('does not mistake structured checkerboards for noise (motion=%s)', motion => {
    const window = () => sample((p, t) => 128 + 10 * ((p % width + (motion ? t : 0)) % 2 === Math.floor(p / width) % 2 ? 1 : -1))
    expect(classifySourceNoise([window(), window()])).toMatchObject({ classification: 'uncertain', residualVariance: null })
  })
  it('preserves sub-eight-bit precision and separately estimates chroma', () => {
    const random = gaussianGenerator(937)
    const window = () => sample(p => 128 + (p < width * height ? 0.5 : 8) * random(), 10)
    const evidence = classifySourceNoise([window(), window()])
    expect(evidence.bitDepth).toBe(10)
    expect(evidence.planes.y.sigma!).toBeGreaterThan(0.2)
    expect(evidence.planes.y.sigma!).toBeLessThan(1)
    expect(evidence.planes.u.sigma!).toBeGreaterThan(6)
    expect(evidence.planes.v.sigma!).toBeGreaterThan(6)
  })
  it('reports correlated noise rather than rejecting all high variance patches', () => {
    const random = gaussianGenerator(937)
    const window = () => {
      const noise = Array.from({ length: frames * width * height / 4 }, () => 10 * random())
      return sample((p, t) => p < width * height
        ? 128 + noise[t * width * height / 4 + Math.floor(p / width / 2) * width / 2 + Math.floor(p % width / 2)] : 128)
    }
    const evidence = classifySourceNoise([window(), window()])
    expect(evidence.planes.y.sigma!).toBeGreaterThan(7)
    expect(evidence.planes.y.spatialCorrelationX!).toBeGreaterThan(0.3)
  })
  it('distinguishes missing evidence from observed zero and rejects malformed frames', () => {
    expect(classifySourceNoise([])).toMatchObject({ classification: 'uncertain', residualVariance: null, temporalCorrelation: null })
    const clean = sample(() => 128)
    expect(classifySourceNoise([clean])).toMatchObject({ classification: 'uncertain', residualVariance: 0 })
    expect(classifySourceNoise([clean, clean])).toMatchObject({ classification: 'low-temporal-noise', residualVariance: 0, temporalCorrelation: null })
    expect(() => analyzeSourceNoiseFrames(new Uint8Array(1), width, height, 'yuv420p')).toThrow('Incomplete')
  })
})
