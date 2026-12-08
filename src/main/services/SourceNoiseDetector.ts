import { MediaProcessExitError } from './transcoding/OptimStreamMediaProcess'

export interface SourceNoiseProcess {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

export interface SourceNoiseFrame {
  frame: number
  /** Native FFmpeg noise scores by bit plane, ordered least to most significant. */
  y: number[]
  u: number[]
  v: number[]
}

export interface SourceNoiseWindow {
  startMs: number
  frames: SourceNoiseFrame[]
}

export interface SourceNoiseEvidence {
  version: 3
  estimator: 'ffmpeg-bitplanenoise'
  status: 'complete' | 'partial' | 'unavailable'
  bitDepth: 8 | 10 | null
  windows: SourceNoiseWindow[]
  reason?: string
  failure?: { startMs: number; exitCode?: number | null; detail?: string }
}

const FRAMES = 4
const POSITIONS = [0.1, 0.5, 0.9] as const
const PLANES = ['y', 'u', 'v'] as const

/** Decode FFmpeg's own measurements; never infer a value for missing metadata. */
export function parseSourceNoiseMetadata(output: string, bitDepth: 8 | 10): SourceNoiseFrame[] | undefined {
  const frames: SourceNoiseFrame[] = []
  let current: SourceNoiseFrame | undefined
  const complete = (frame: SourceNoiseFrame) => PLANES.every(plane =>
    frame[plane].length === bitDepth && Array.from({ length: bitDepth }, (_, i) => frame[plane][i])
      .every(value => Number.isFinite(value) && value >= 0 && value <= 1))
  for (const line of output.split(/\r?\n/)) {
    const header = /^frame:\s*(\d+)\s+pts:/.exec(line)
    if (header) {
      if (current) {
        if (!complete(current)) return undefined
        frames.push(current)
      }
      const frame = Number(header[1])
      if (frame !== frames.length || frame >= FRAMES) return undefined
      current = { frame, y: [], u: [], v: [] }
      continue
    }
    if (!line.startsWith('lavfi.bitplanenoise.')) continue
    const match = /^lavfi\.bitplanenoise\.([012])\.(\d+)=(\d+(?:\.\d+)?)$/.exec(line.trimEnd())
    if (!current || !match) return undefined
    const plane = PLANES[Number(match[1])]
    const index = Number(match[2]) - 1
    const value = Number(match[3])
    if (index < 0 || index >= bitDepth || current[plane][index] !== undefined || value < 0 || value > 1) return undefined
    current[plane][index] = value
  }
  if (current) {
    if (!complete(current)) return undefined
    frames.push(current)
  }
  return frames.length ? frames : undefined
}

/** Source-only diagnostic using the installed FFmpeg filter, without custom
 * estimation, resampling, pixel conversion, denoising, or temporary media.
 * A bit-plane score is not a film-grain model or a noise standard deviation.
 */
export async function detectSourceNoise(
  process: SourceNoiseProcess, binary: string, sourcePath: string,
  video: { width?: number; height?: number; durationMs?: number; pixelFormat?: string; index?: number }, signal?: AbortSignal,
): Promise<SourceNoiseEvidence> {
  signal?.throwIfAborted()
  const { pixelFormat, index, durationMs, width, height } = video
  const bitDepth = pixelFormat === 'yuv420p' ? 8 : pixelFormat === 'yuv420p10le' ? 10 : null
  const windows: SourceNoiseWindow[] = []
  let activeStartMs = 0
  const evidence = (reason?: string, failure?: SourceNoiseEvidence['failure']): SourceNoiseEvidence => ({
    version: 3, estimator: 'ffmpeg-bitplanenoise', bitDepth, windows,
    status: !reason && windows.length === POSITIONS.length && windows.every(window => window.frames.length === FRAMES) ? 'complete' : windows.length ? 'partial' : 'unavailable',
    ...(reason ? { reason } : {}),
    ...(failure ? { failure } : {}),
  })
  if (!bitDepth) return evidence('unsupported-native-pixel-format')
  if (!Number.isSafeInteger(index) || index! < 0 || !Number.isFinite(durationMs) || durationMs! <= 0 ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width! < 4 || height! < 4) {
    return evidence('missing-source-geometry')
  }
  const filters = [
    `format=pix_fmts=${pixelFormat}`,
    ...Array.from({ length: bitDepth }, (_, i) => `bitplanenoise=bitplane=${i + 1}:filter=0`),
    'metadata=print:file=-:direct=1',
  ].join(',')
  const timeout = AbortSignal.timeout(10_000)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    for (const position of POSITIONS) {
      lifetime.throwIfAborted()
      const startMs = activeStartMs = durationMs! * position
      const output = await process.run(binary, [
        '-v', 'error', '-nostdin', '-ss', String(startMs / 1000), '-noautorotate',
        '-protocol_whitelist', 'file', '-i', sourcePath, '-noauto_conversion_filters',
        '-map', `0:${index}`, '-an', '-sn', '-dn', '-vf', filters,
        '-frames:v', String(FRAMES), '-fps_mode', 'passthrough', '-f', 'null', '-',
      ], lifetime)
      lifetime.throwIfAborted()
      const frames = parseSourceNoiseMetadata(output, bitDepth)
      if (!frames) return evidence('incomplete-native-noise-metadata', { startMs, detail: 'Native frame/plane records missing or invalid' })
      windows.push({ startMs, frames })
    }
    return evidence(windows.every(window => window.frames.length === FRAMES) ? undefined : 'short-native-noise-window')
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted && (error === timeout.reason || error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
      return evidence('noise-diagnostic-timeout', { startMs: activeStartMs })
    }
    if (error instanceof MediaProcessExitError && error.code !== null &&
        !/no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(error.stderr)) {
      return evidence(/no such filter.*bitplanenoise|filter not found/i.test(error.stderr)
        ? 'ffmpeg-bitplanenoise-unavailable' : 'noise-diagnostic-decode-failed', {
          startMs: activeStartMs, exitCode: error.code, detail: error.stderr.trim().slice(-2048),
        })
    }
    throw error
  }
}
