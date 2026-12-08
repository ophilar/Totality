// Robust paired-frame noise diagnostics, inspired by weak-texture patch selection
// (Liu et al., IEEE TIP 2013) and robust MAD estimation. Not an AV1 grain model.
export const SOURCE_NOISE_VERSION = 2
const PLANES = ['y', 'u', 'v']
const BLOCK = 16
const MAD_NORMAL = 0.6744897501960817
const SQRT2 = Math.SQRT2

function quantile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const i = (sorted.length - 1) * p
  return sorted[Math.floor(i)] + (sorted[Math.ceil(i)] - sorted[Math.floor(i)]) * (i % 1)
}

function correlation(n, sx, sy, xx, yy, xy) {
  const vx = Math.max(0, xx - sx * sx / n), vy = Math.max(0, yy - sy * sy / n)
  const denominator = Math.sqrt(vx * vy)
  return denominator > 1e-9 ? Math.max(-1, Math.min(1, (xy - sx * sy / n) / denominator)) : null
}

function lagCorrelation(values, dx, dy) {
  let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0
  for (let y = 0; y < BLOCK - dy; y++) for (let x = 0; x < BLOCK - dx; x++) {
    const a = values[y * BLOCK + x], b = values[(y + dy) * BLOCK + x + dx]
    n++; sx += a; sy += b; xx += a * a; yy += b * b; xy += a * b
  }
  return correlation(n, sx, sy, xx, yy, xy)
}

function inspectPatch(previous, current, stride, offset, plane, scale) {
  const d = new Float64Array(BLOCK * BLOCK)
  const n = d.length
  let sx = 0, sy = 0, xx = 0, yy = 0, xy = 0, sum = 0, sumSquares = 0
  for (let y = 0; y < BLOCK; y++) for (let x = 0; x < BLOCK; x++) {
    const i = offset + y * stride + x
    const a = previous[i] / scale, b = current[i] / scale
    const v = (b - a) / SQRT2
    sx += a; sy += b; xx += a * a; yy += b * b; xy += a * b
    d[y * BLOCK + x] = v
    sum += v; sumSquares += v * v
  }
  const mean = sum / n, variance = Math.max(0, sumSquares / n - mean * mean)
  const rms = Math.sqrt(variance)
  const center = quantile(d, 0.5)
  const madSigma = quantile(d.map(value => Math.abs(value - center)), 0.5) / MAD_NORMAL
  // Quantization can collapse MAD at very small noise levels; use RMS only there.
  const sigma = rms < 1 ? rms : madSigma
  const level = (sx + sy) / (2 * n)
  const spatialPower = Math.max(0, (xx + yy - (sx * sx + sy * sy) / n) / (2 * n))
  if (plane === 'y' && spatialPower < 0.25 && [0, 16, 235, 255].some(edge => Math.abs(level - edge) < 0.5)) return null
  // Screen moving/structured patches relative to their estimated noise, not a
  // fixed flatness threshold that eliminates noisy samples.
  if (rms > Math.max(1, 2.5 * sigma) ||
      Math.abs(mean) > Math.max(0.75, 0.65 * sigma) ||
      spatialPower > Math.max(2, 4 * variance)) return null
  let lowPower = 0
  for (let y = 0; y < BLOCK; y += 4) for (let x = 0; x < BLOCK; x += 4) {
    let cell = 0
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) cell += d[(y + dy) * BLOCK + x + dx]
    lowPower += (cell / 16 - mean) ** 2
  }
  if (Math.sqrt(lowPower / 16) > Math.max(0.75, 0.8 * sigma)) return null
  const horizontal = lagCorrelation(d, 1, 0), vertical = lagCorrelation(d, 0, 1)
  const lag2x = lagCorrelation(d, 2, 0), lag2y = lagCorrelation(d, 0, 2)
  // Near-perfect periodic patterns are not evidence of stochastic grain.
  if (sigma > 1 && [horizontal, vertical, lag2x, lag2y].some(r => r !== null && Math.abs(r) > 0.9)) return null
  return { sigma, level, horizontal, vertical, temporal: correlation(n, sx, sy, xx, yy, xy) }
}

/** Input is native planar 4:2:0 (8 or 10-bit little endian), with horizontally packed independent tiles. */
export function analyzeSourceNoiseFrames(bytes, width, height, pixelFormat, tiles = 1) {
  const bitDepth = pixelFormat === 'yuv420p' ? 8 : pixelFormat === 'yuv420p10le' ? 10 : 0
  if (!bitDepth || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      !Number.isSafeInteger(tiles) || tiles < 1 || width < 32 * tiles || height < 32 ||
      width % (32 * tiles) !== 0 || height % 32 !== 0) throw new Error('Invalid native source noise geometry')
  const pixels = width * height
  const samples = pixels * 3 / 2, bytesPerSample = bitDepth === 8 ? 1 : 2
  const frameBytes = samples * bytesPerSample
  if (!Number.isSafeInteger(frameBytes) || bytes.byteLength % frameBytes !== 0) throw new Error('Incomplete native source noise frame')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = bytes.byteLength / frameBytes
  const observations = Object.fromEntries(PLANES.map(plane => [plane, { examined: 0, patches: [] }]))
  const scale = 2 ** (bitDepth - 8)
  let previous
  for (let frame = 0; frame < count; frame++) {
    const current = new Uint16Array(samples)
    const base = frame * frameBytes
    for (let i = 0; i < samples; i++) current[i] = bytesPerSample === 1 ? view.getUint8(base + i) : view.getUint16(base + i * 2, true)
    if (previous) {
      for (const plane of PLANES) {
        const luma = plane === 'y', stride = luma ? width : width / 2, rows = luma ? height : height / 2
        const start = luma ? 0 : plane === 'u' ? pixels : pixels * 5 / 4
        const tileWidth = stride / tiles
        for (let tile = 0; tile < tiles; tile++) for (let y = 0; y + BLOCK <= rows; y += BLOCK) for (let x = 0; x + BLOCK <= tileWidth; x += BLOCK) {
          const record = observations[plane]
          record.examined++
          const patch = inspectPatch(previous, current, stride, start + y * stride + tile * tileWidth + x, plane, scale)
          if (patch) record.patches.push(patch)
        }
      }
    }
    previous = current
  }
  return { framePairs: Math.max(0, count - 1), bitDepth, observations }
}

function summarizePlane(windows, plane) {
  const patches = windows.flatMap(window => window.observations[plane].patches)
  const examined = windows.reduce((sum, window) => sum + window.observations[plane].examined, 0)
  const coverage = examined ? patches.length / examined : 0
  const sigmaValues = patches.map(patch => patch.sigma)
  const metric = key => quantile(patches.map(patch => patch[key]).filter(value => value !== null), 0.5)
  const sigma = quantile(sigmaValues, 0.5)
  return {
    sigma, sigmaP10: quantile(sigmaValues, 0.1), sigmaP90: quantile(sigmaValues, 0.9),
    temporalCorrelation: metric('temporal'), spatialCorrelationX: metric('horizontal'), spatialCorrelationY: metric('vertical'),
    acceptedPatches: patches.length, examinedPatches: examined, coverage,
    supportingWindows: windows.filter(window => window.observations[plane].patches.length > 0).length,
    intensityBins: Array.from({ length: 4 }, (_, i) => {
      const values = patches.filter(patch => Math.min(3, Math.floor(patch.level / 64)) === i).map(patch => patch.sigma)
      return { minimum: i * 64, maximum: (i + 1) * 64, sigma: quantile(values, 0.5), patches: values.length }
    }),
  }
}

/** Confidence denotes sample support, not calibrated probability or film-grain provenance. */
export function classifySourceNoise(windows, reason) {
  const planes = Object.fromEntries(PLANES.map(plane => [plane, summarizePlane(windows, plane)]))
  const y = planes.y
  const adequate = y.sigma !== null && y.acceptedPatches >= 16 && y.coverage >= 0.05 && y.supportingWindows >= 2
  const classification = !adequate ? 'uncertain' : y.sigma >= Math.sqrt(180) ? 'strong-noise-like' :
    y.sigma >= Math.sqrt(45) ? 'noise-like' : 'low-temporal-noise'
  return {
    version: SOURCE_NOISE_VERSION, units: '8-bit-equivalent-code-values', bitDepth: windows[0]?.bitDepth ?? null,
    classification, confidence: adequate && y.coverage >= 0.2 ? 'medium' : 'low',
    residualVariance: y.sigma === null ? null : y.sigma ** 2,
    temporalCorrelation: y.temporalCorrelation, flatRegionCoverage: y.coverage,
    windows: windows.length, framePairs: windows.reduce((sum, window) => sum + window.framePairs, 0),
    planes,
    ...(!adequate || reason ? { reason: reason ?? 'insufficient-stable-patch-support' } : {}),
  }
}
