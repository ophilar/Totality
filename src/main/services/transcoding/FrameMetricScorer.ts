import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import type { MeasurementProcessRunner, SampleWindow } from '../MeasuredOptimizationService'
import { HDR_VMAF_V1_MODEL, type OptimizationMetricBasis } from '../OptimizationMetricBasis'
import { PathUtils } from '../utils/PathUtils'
import { getErrorMessage } from '../utils/errorUtils'
import { OptimStreamTerminationError } from './OptimStreamMediaProcess'

export interface VmafScoringOptions {
  model: OptimizationMetricBasis['model']
  preprocessing?: 'format=yuv420p10le'
  scaling?: string
  threads?: 1
}

export interface FrameMetricRequest {
  binary: string
  distortedPath: string
  referencePath: string
  logPath: string
  expectedFrames: number
  window: SampleWindow
  signal?: AbortSignal
  frameLimit?: number
  distortedStartSeconds?: number
  referenceFilter?: string
  referenceInputArgs: readonly string[]
  metric: VmafScoringOptions
  distortedInputArgs: readonly string[]
  distortedFilter?: string
}

/** Equivalent implementations of the declared VMAF/CAMBI contract only.
 * Other metrics need a separately qualified metric basis, not a score alias.
 * The scorer writes its receipt to the caller-owned logPath; the caller
 * validates frame coverage, values, alignment, quality and publication. */
export interface FrameMetricScorer {
  readonly requiredFilters: readonly string[]
  fingerprint(binary: string, signal?: AbortSignal): Promise<string>
  score(request: FrameMetricRequest): Promise<{ vmafScores: number[]; cambiScores: number[] }>
}

export class FfmpegFrameMetricScorer implements FrameMetricScorer {
  readonly requiredFilters = ['libvmaf'] as const
  constructor(private readonly runner: MeasurementProcessRunner) {}

  fingerprint(binary: string, signal?: AbortSignal): Promise<string> {
    return this.runner.run(binary, ['-hide_banner', '-h', 'filter=libvmaf'], signal)
  }

  async score(request: FrameMetricRequest) {
    const { binary, distortedPath, referencePath, logPath, window, signal, frameLimit,
      distortedStartSeconds, referenceFilter, referenceInputArgs, metric, distortedInputArgs, distortedFilter } = request
    // Native libvmaf is constrained by Windows MAX_PATH even for a relative
    // name in the final cache directory. Score in an exclusively owned short
    // directory when needed, then move the JSON back through Node's filesystem.
    const absoluteLogPath = path.resolve(logPath)
    const metricDirectory = process.platform === 'win32' && absoluteLogPath.length >= 260
      ? await fs.mkdtemp(path.join(tmpdir(), 'ttl-vmaf-'))
      : undefined
    const metricLogPath = metricDirectory ? path.join(metricDirectory, 'score.json') : absoluteLogPath
    const escapedPath = path.basename(metricLogPath).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\''")
    const prefix = `trim=duration=${window.durationSeconds},setpts=PTS-STARTPTS,`
    const limit = frameLimit === undefined ? '' : `trim=end_frame=${frameLimit},`
    const normalize = metric.preprocessing ? `${metric.preprocessing},` : ''
    const scaling = metric.scaling ? `${metric.scaling},` : ''
    const threads = metric.threads ? `:n_threads=${metric.threads}` : ''
    const hdrModel = metric.model === HDR_VMAF_V1_MODEL
    // Native HDR model owns its PQ-aware CAMBI feature; do not add an SDR one.
    const cambiFeature = hdrModel ? '' : ':feature=name=cambi'
    const graph = `[0:v]${prefix}${distortedFilter ? `${distortedFilter},` : ''}${scaling}${normalize}${limit}settb=AVTB,setpts=N[d];[1:v]${prefix}${referenceFilter ? `${referenceFilter},` : ''}${scaling}${normalize}${limit}settb=AVTB,setpts=N[r];[d][r]libvmaf=model=version=${metric.model}${threads}:shortest=1:repeatlast=0${cambiFeature}:log_fmt=json:log_path='${escapedPath}'`
    let terminationUnconfirmed = false
    try {
      if (process.platform === 'win32' && metricLogPath.length >= 260) throw new Error('FFmpeg metric log requires a shorter Windows temporary directory')
      await this.runner.run(binary, [
        '-v', 'error', ...distortedInputArgs,
        ...(distortedStartSeconds === undefined ? [] : ['-ss', String(distortedStartSeconds)]),
        '-i', PathUtils.sanitizeAbsolutePath(distortedPath),
        ...referenceInputArgs,
        '-ss', String(window.startSeconds), '-i', PathUtils.sanitizeAbsolutePath(referencePath),
        '-filter_complex', graph, '-fps_mode', 'passthrough', '-an', '-sn', '-f', 'null', '-',
      ], signal, path.dirname(metricLogPath))
      if (metricDirectory) await fs.copyFile(metricLogPath, absoluteLogPath)
    } catch (error) {
      terminationUnconfirmed = error instanceof OptimStreamTerminationError
      if (terminationUnconfirmed) throw error
      signal?.throwIfAborted()
      if (hdrModel && /source colorimetry|model (?:could not|cannot|can.t) be loaded|could not load.*model|zimg.*(?:disabled|not enabled|not built)/i.test(getErrorMessage(error))) {
        throw new Error('HDR VMAF is unavailable in this FFmpeg/libvmaf build. It needs the native HDR model, zimg, and per-frame colorimetry forwarding; no SDR fallback was used.', { cause: error })
      }
      throw error
    } finally {
      if (metricDirectory && !terminationUnconfirmed) {
        await fs.rm(metricLogPath, { force: true })
        await fs.rmdir(metricDirectory)
      }
    }
    const log = JSON.parse(await fs.readFile(absoluteLogPath, 'utf8')) as { pooled_metrics: Record<string, { mean: number }>; frames: Array<{ metrics: Record<string, number> }> }
    const bandingKeys = hdrModel ? Object.keys(log.pooled_metrics).filter(name => /^cambi(?:_|$)/.test(name)) : ['cambi']
    const [banding] = bandingKeys
    if (bandingKeys.length !== 1 || !Number.isFinite(log.pooled_metrics.vmaf?.mean) || !Number.isFinite(log.pooled_metrics[banding]?.mean)) {
      throw new Error('VMAF/CAMBI measurements are incomplete')
    }
    const vmafScores = log.frames.map(frame => frame.metrics.vmaf)
    const cambiScores = log.frames.map(frame => frame.metrics[banding])
    return { vmafScores, cambiScores }
  }
}
