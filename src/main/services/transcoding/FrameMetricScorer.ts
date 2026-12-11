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
    return (await this.scoreMany([request]))[0]
  }

  /** Shared decode experiment. Split native decoded frames before each
   * branch's existing trim, filter, scaling and metric chain. Keep separate
   * libvmaf instances and receipts; never pool primary and structural scores. */
  async scoreMany(requests: readonly FrameMetricRequest[]) {
    if (!requests.length) throw new Error('At least one metric request is required')
    const { binary, distortedPath, referencePath, window, signal, distortedStartSeconds,
      referenceInputArgs, distortedInputArgs } = requests[0]
    const inputScope = (request: FrameMetricRequest) => JSON.stringify([
      request.binary, request.distortedPath, request.referencePath, request.window,
      request.distortedStartSeconds, request.referenceInputArgs, request.distortedInputArgs,
    ])
    const scope = inputScope(requests[0])
    const absoluteLogPaths = requests.map(request => path.resolve(request.logPath))
    if (requests.some(request => inputScope(request) !== scope || request.signal !== signal) ||
        new Set(absoluteLogPaths).size !== requests.length ||
        absoluteLogPaths.some(file => path.dirname(file) !== path.dirname(absoluteLogPaths[0]))) {
      throw new Error('Shared frame scoring requires identical input scope, lifetime and distinct logs in one directory')
    }
    // Preserve the Windows short-path rule for every receipt.
    const metricDirectory = process.platform === 'win32' && absoluteLogPaths.some(file => file.length >= 260)
      ? await fs.mkdtemp(path.join(tmpdir(), 'ttl-vmaf-')) : undefined
    const metricLogPaths = absoluteLogPaths.map((file, i) => metricDirectory ? path.join(metricDirectory, requests.length === 1 ? 'score.json' : 'score-' + i + '.json') : file)
    const shared = requests.length > 1
    const labels = (prefix: string) => requests.map((_, i) => '[' + prefix + i + ']').join('')
    const splits = shared ? ['[0:v]split=' + requests.length + labels('di'), '[1:v]split=' + requests.length + labels('ri')] : []
    const graphs = requests.map(({ frameLimit, referenceFilter, distortedFilter, metric }, i) => {
      const escapedPath = path.basename(metricLogPaths[i]).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\''")
      const prefix = 'trim=duration=' + window.durationSeconds + ',setpts=PTS-STARTPTS,'
      const limit = frameLimit === undefined ? '' : 'trim=end_frame=' + frameLimit + ','
      const normalize = metric.preprocessing ? metric.preprocessing + ',' : ''
      const scaling = metric.scaling ? metric.scaling + ',' : ''
      const threads = metric.threads ? ':n_threads=' + metric.threads : ''
      const cambiFeature = metric.model === HDR_VMAF_V1_MODEL ? '' : ':feature=name=cambi'
      const branch = (input: string, filter: string | undefined, output: string) =>
        input + prefix + (filter ? filter + ',' : '') + scaling + normalize + limit + 'settb=AVTB,setpts=N[' + output + ']'
      const d = shared ? 'd' + i : 'd', r = shared ? 'r' + i : 'r'
      return [branch(shared ? '[di' + i + ']' : '[0:v]', distortedFilter, d),
        branch(shared ? '[ri' + i + ']' : '[1:v]', referenceFilter, r),
        '[' + d + '][' + r + ']libvmaf=model=version=' + metric.model + threads + ':shortest=1:repeatlast=0' +
          cambiFeature + ":log_fmt=json:log_path='" + escapedPath + "'" + (shared ? '[score' + i + ']' : '')].join(';')
    })
    const graph = [...splits, ...graphs].join(';')
    const maps = shared ? requests.flatMap((_, i) => ['-map', '[score' + i + ']']) : []
    let terminationUnconfirmed = false
    try {
      if (process.platform === 'win32' && metricLogPaths.some(file => file.length >= 260)) throw new Error('FFmpeg metric log requires a shorter Windows temporary directory')
      await this.runner.run(binary, [
        '-v', 'error', ...distortedInputArgs,
        ...(distortedStartSeconds === undefined ? [] : ['-ss', String(distortedStartSeconds)]),
        '-i', PathUtils.sanitizeAbsolutePath(distortedPath),
        ...referenceInputArgs,
        '-ss', String(window.startSeconds), '-i', PathUtils.sanitizeAbsolutePath(referencePath),
        '-filter_complex', graph, ...maps, '-fps_mode', 'passthrough', '-an', '-sn', '-f', 'null', '-',
      ], signal, path.dirname(metricLogPaths[0]))
      if (metricDirectory) for (const [i, file] of metricLogPaths.entries()) await fs.copyFile(file, absoluteLogPaths[i])
    } catch (error) {
      terminationUnconfirmed = error instanceof OptimStreamTerminationError
      if (terminationUnconfirmed) throw error
      signal?.throwIfAborted()
      if (requests.some(request => request.metric.model === HDR_VMAF_V1_MODEL) && /source colorimetry|model (?:could not|cannot|can.t) be loaded|could not load.*model|zimg.*(?:disabled|not enabled|not built)/i.test(getErrorMessage(error))) {
        throw new Error('HDR VMAF is unavailable in this FFmpeg/libvmaf build. It needs the native HDR model, zimg, and per-frame colorimetry forwarding; no SDR fallback was used.', { cause: error })
      }
      throw error
    } finally {
      if (metricDirectory && !terminationUnconfirmed) {
        for (const file of metricLogPaths) await fs.rm(file, { force: true })
        await fs.rmdir(metricDirectory)
      }
    }
    return Promise.all(requests.map(async ({ metric }, i) => {
      const log = JSON.parse(await fs.readFile(absoluteLogPaths[i], 'utf8')) as { pooled_metrics: Record<string, { mean: number }>; frames: Array<{ metrics: Record<string, number> }> }
      const bandingKeys = metric.model === HDR_VMAF_V1_MODEL ? Object.keys(log.pooled_metrics).filter(name => /^cambi(?:_|$)/.test(name)) : ['cambi']
      const [banding] = bandingKeys
      if (bandingKeys.length !== 1 || !Number.isFinite(log.pooled_metrics.vmaf?.mean) || !Number.isFinite(log.pooled_metrics[banding]?.mean)) {
        throw new Error('VMAF/CAMBI measurements are incomplete')
      }
      return { vmafScores: log.frames.map(frame => frame.metrics.vmaf), cambiScores: log.frames.map(frame => frame.metrics[banding]) }
    }))
  }
}
