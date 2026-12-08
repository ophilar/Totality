import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { MediaProcessExitError } from './transcoding/OptimStreamMediaProcess'
import { analyzeSourceNoiseFrames, classifySourceNoise, type NoiseWindow, type SourceNoiseEvidence } from './SourceNoiseEstimation.mjs'
export type { SourceNoiseEvidence, SourceNoiseClassification } from './SourceNoiseEstimation.mjs'

export interface SourceNoiseProcess {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

const CROP = 128
const FRAMES = 8
const POSITIONS = [0.1, 0.5, 0.9] as const

/** Native 4:2:0 crops at three spatial positions per temporal window.
 * No resampling, denoising, tone mapping, or conversion to eight-bit.
 * Diagnostics do not authorize an encode or change search/quality policy.
 */
export async function detectSourceNoise(
  process: SourceNoiseProcess, binary: string, sourcePath: string,
  video: { width?: number; height?: number; durationMs?: number; pixelFormat?: string; index?: number }, signal?: AbortSignal,
): Promise<SourceNoiseEvidence> {
  signal?.throwIfAborted()
  const unavailable = (reason: string) => classifySourceNoise([], reason)
  const { pixelFormat, index, durationMs } = video
  if (pixelFormat !== 'yuv420p' && pixelFormat !== 'yuv420p10le') return unavailable('unsupported-native-pixel-format')
  if (!Number.isSafeInteger(index) || index! < 0 || !Number.isFinite(durationMs) || durationMs! <= 0 ||
      !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height)) return unavailable('missing-source-geometry')
  const width = Math.floor(Math.min(CROP, video.width!) / 32) * 32
  const height = Math.floor(Math.min(CROP, video.height!) / 32) * 32
  if (width < 32 || height < 32) return unavailable('insufficient-source-geometry')

  const timeout = AbortSignal.timeout(10_000)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-noise-'))
  const windows: NoiseWindow[] = []
  try {
    for (const [windowIndex, position] of POSITIONS.entries()) {
      lifetime.throwIfAborted()
      const output = path.join(directory, `native-${windowIndex}.raw`)
      // Rotate a 3 x 3 spatial grid across temporal windows. Deduplicate
      // identical crops for small frames so they do not inflate support.
      const offsets = new Map<string, [number, number]>()
      for (let tile = 0; tile < 3; tile++) {
        const x = Math.floor((video.width! - width) * tile / 4) * 2
        const y = Math.floor((video.height! - height) * ((tile + windowIndex) % 3) / 4) * 2
        offsets.set(`${x}:${y}`, [x, y])
      }
      const coordinates = [...offsets.values()]
      const tiles = coordinates.length
      const filters = coordinates.map(([x, y], i) => `[t${i}]crop=${width}:${height}:${x}:${y}[c${i}]`)
      const graph = tiles === 1
        ? `[0:${index}]crop=${width}:${height}:${coordinates[0][0]}:${coordinates[0][1]}[sample]`
        : `[0:${index}]split=${tiles}${coordinates.map((_, i) => `[t${i}]`).join('')};${filters.join(';')};${coordinates.map((_, i) => `[c${i}]`).join('')}hstack=inputs=${tiles}[sample]`
      await process.run(binary, [
        '-v', 'error', '-nostdin', '-ss', String(durationMs! * position / 1000), '-noautorotate',
        '-protocol_whitelist', 'file', '-i', sourcePath,
        '-filter_complex', graph, '-map', '[sample]', '-an', '-sn', '-dn',
        '-frames:v', String(FRAMES), '-fps_mode', 'passthrough', '-pix_fmt', '+' + pixelFormat, '-c:v', 'rawvideo', '-f', 'rawvideo', '-y', output,
      ], lifetime)
      const maxBytes = width * tiles * height * 3 / 2 * (pixelFormat === 'yuv420p' ? 1 : 2) * FRAMES
      if ((await stat(output)).size > maxBytes) throw new Error('Source noise sample exceeded its frame limit')
      const bytes = await readFile(output)
      lifetime.throwIfAborted()
      windows.push(analyzeSourceNoiseFrames(bytes, width * tiles, height, pixelFormat, tiles))
      await rm(output)
    }
    signal?.throwIfAborted()
    return classifySourceNoise(windows)
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted && (error === timeout.reason || error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
      return classifySourceNoise(windows, 'noise-diagnostic-timeout')
    }
    if (error instanceof MediaProcessExitError && error.code !== null &&
        !/no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(error.stderr)) {
      return classifySourceNoise(windows, 'noise-diagnostic-decode-failed')
    }
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
