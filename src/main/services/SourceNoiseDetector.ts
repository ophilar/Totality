import { MediaProcessExitError, OptimStreamTerminationError, runOptimStreamMediaProcess } from './transcoding/OptimStreamMediaProcess'
import { lstat, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GRAIN_REMOVAL_FILTER } from './transcoding/GrainPolicy'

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
  libaom?: { estimator: 'libaom-noise-model'; updateStatuses: number[]; flatBlocks: number[]; status: 'complete' | 'unavailable'; grainTable?: string; reason?: string }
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

/** Upstream example emits a table even if updates fail. Retain the native
 * statuses and accept a table only when every update succeeds. Never infer absence. */
export function parseLibaomNoiseUpdates(output: string, frameCount: number) {
  const updateStatuses = [...output.matchAll(/^Done noise model update, status = (\d+)\s*$/gm)].map(match => Number(match[1]))
  const flatBlocks = [...output.matchAll(/^Num flat blocks (\d+)\s*$/gm)].map(match => Number(match[1]))
  return { updateStatuses, flatBlocks, complete: updateStatuses.length === frameCount &&
    flatBlocks.length === frameCount && updateStatuses.every(status => status === 0 || status === 3) }
}

type LibaomComparison = { executable: string; fps: string }
async function compareLibaomWindow(process: SourceNoiseProcess, ffmpeg: string, model: LibaomComparison,
  original: string, directory: string, width: number, height: number, bitDepth: 8 | 10,
  pixelFormat: string, frameCount: number, signal: AbortSignal): Promise<NonNullable<SourceNoiseWindow['libaom']>> {
  const estimator = 'libaom-noise-model' as const
  const filtered = path.join(directory, 'denoised.yuv')
  const table = path.join(directory, 'grain.tbl')
  const bytes = width * height * 3 / 2 * (bitDepth === 8 ? 1 : 2) * frameCount
  if ((await stat(original)).size !== bytes) throw new Error('Native noise comparison frame size mismatch')
  await process.run(ffmpeg, ['-v', 'error', '-nostdin', '-f', 'rawvideo', '-pixel_format', pixelFormat,
    '-video_size', width + 'x' + height, '-framerate', model.fps, '-i', original,
    '-noauto_conversion_filters', '-vf', GRAIN_REMOVAL_FILTER, '-frames:v', String(frameCount),
    '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', pixelFormat, '-f', 'rawvideo', filtered], signal)
  if ((await stat(filtered)).size !== bytes) throw new Error('Denoised noise comparison frame size mismatch')
  let output: string
  try {
    const { stdout, stderr } = await runOptimStreamMediaProcess(model.executable, [
      '--width=' + width, '--height=' + height, '--fps=' + model.fps, '--bit-depth=' + bitDepth,
      '--i420', '--skip-frames=1', '--input=' + original, '--input-denoised=' + filtered, '--output-grain-table=' + table,
    ], signal, directory)
    output = stdout + '\n' + stderr
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof MediaProcessExitError) || error.code === null ||
        /no space left|disk quota|permission denied|input\/output error|failed to allocate|out of memory/i.test(error.stderr)) throw error
    return { estimator, updateStatuses: [], flatBlocks: [], status: 'unavailable', reason: error.message.slice(-2048) }
  }
  const { complete, ...updates } = parseLibaomNoiseUpdates(output, frameCount)
  if (!complete) return { estimator, ...updates, status: 'unavailable', reason: 'incomplete-upstream-model-updates' }
  const tableStat = await lstat(table).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!tableStat?.isFile() || tableStat.size > 65536) return { estimator, ...updates, status: 'unavailable', reason: 'missing-or-oversized-upstream-table' }
  const grainTable = await readFile(table, 'utf8')
  if (!/^filmgrn1\r?\nE\s/.test(grainTable)) return { estimator, ...updates, status: 'unavailable', reason: 'invalid-upstream-table-header' }
  return { estimator, ...updates, status: 'complete', grainTable }
}

/** Native bit-plane measurement with an optional upstream model comparison
 * on precisely the same original frames. No custom grain estimation. */
export async function detectSourceNoise(
  process: SourceNoiseProcess, binary: string, sourcePath: string,
  video: { width?: number; height?: number; durationMs?: number; pixelFormat?: string; index?: number }, signal?: AbortSignal,
  libaom?: LibaomComparison,
  plan?: { startsMs: readonly number[]; primaryVideo?: boolean },
): Promise<SourceNoiseEvidence> {
  signal?.throwIfAborted()
  const { pixelFormat, index, durationMs, width, height } = video
  const bitDepth = pixelFormat === 'yuv420p' ? 8 : pixelFormat === 'yuv420p10le' ? 10 : null
  const windows: SourceNoiseWindow[] = []
  const starts = plan?.startsMs ?? POSITIONS.map(position => durationMs! * position)
  let activeStartMs = 0
  const evidence = (reason?: string, failure?: SourceNoiseEvidence['failure']): SourceNoiseEvidence => ({
    version: 3, estimator: 'ffmpeg-bitplanenoise', bitDepth, windows,
    status: !reason && windows.length === starts.length && windows.every(window => window.frames.length === FRAMES) ? 'complete' : windows.length ? 'partial' : 'unavailable',
    ...(reason ? { reason } : {}),
    ...(failure ? { failure } : {}),
  })
  if (!bitDepth) return evidence('unsupported-native-pixel-format')
  if ((!plan?.primaryVideo && (!Number.isSafeInteger(index) || index! < 0)) || !Number.isFinite(durationMs) || durationMs! <= 0 ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width! < 4 || height! < 4) {
    return evidence('missing-source-geometry')
  }
  if (!starts.length || starts.some(start => !Number.isFinite(start) || start < 0 || start >= durationMs!)) {
    throw new Error('Invalid source noise sampling plan')
  }
  const filters = [
    `trim=end_frame=${FRAMES}`,
    `format=pix_fmts=${pixelFormat}`,
    ...Array.from({ length: bitDepth }, (_, i) => `bitplanenoise=bitplane=${i + 1}:filter=0`),
    'metadata=print:file=-:direct=1',
  ].join(',')
  if (libaom && (!path.isAbsolute(libaom.executable) || !/^[1-9]\d*\/[1-9]\d*$/.test(libaom.fps) ||
      !(await lstat(libaom.executable)).isFile() || width! % 2 || height! % 2)) {
    throw new Error('Libaom comparison requires an absolute local executable, rational frame rate and even native geometry')
  }
  const timeout = AbortSignal.timeout(libaom ? 120_000 : 10_000)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    for (const startMs of starts) {
      lifetime.throwIfAborted()
      activeStartMs = startMs
      const directory = libaom ? await mkdtemp(path.join(tmpdir(), 'optimstream-grain-model-')) : undefined
      let terminationUnconfirmed = false
      try {
        const original = directory && path.join(directory, 'original.yuv')
        const output = await process.run(binary, [
          '-v', 'error', '-nostdin', '-ss', String(startMs / 1000), '-noautorotate',
          '-protocol_whitelist', 'file', '-i', sourcePath, '-noauto_conversion_filters',
          '-map', plan?.primaryVideo ? '0:v:0' : `0:${index}`, '-an', '-sn', '-dn', '-vf', filters,
          '-frames:v', String(FRAMES), '-fps_mode', 'passthrough',
          ...(original ? ['-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', pixelFormat!, '-f', 'rawvideo', original] : ['-f', 'null', '-']),
        ], lifetime)
        lifetime.throwIfAborted()
        const frames = parseSourceNoiseMetadata(output, bitDepth)
        if (!frames) return evidence('incomplete-native-noise-metadata', { startMs, detail: 'Native frame/plane records missing or invalid' })
        const window: SourceNoiseWindow = { startMs, frames }
        windows.push(window)
        if (libaom && original && directory) window.libaom = await compareLibaomWindow(
          process, binary, libaom, original, directory, width!, height!, bitDepth, pixelFormat!, frames.length, lifetime)
      } catch (error) {
        terminationUnconfirmed = error instanceof OptimStreamTerminationError
        throw error
      } finally {
        if (directory && !terminationUnconfirmed) await rm(directory, { recursive: true, force: true })
      }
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
