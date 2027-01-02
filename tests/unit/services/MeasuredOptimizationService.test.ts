import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { GRAIN_REMOVAL_FILTER } from '@main/services/transcoding/GrainPolicy'
import { resolve } from 'node:path'
import { FfmpegMeasuredSampleEncoder } from '@main/services/transcoding/MeasuredSampleEncoder'
import { FfmpegFrameMetricScorer } from '@main/services/transcoding/FrameMetricScorer'
import { SDR_VMAF_V1_MODEL } from '@main/services/OptimizationMetricBasis'
import { EqualGapTuningWindowPlanner, planMeasuredSampleWindows, planTuningWindows, resolveMeasuredSampleWindows } from '@main/services/transcoding/MeasuredSamplePlan'
import { ChildProcessMeasurementRunner, createMeasurementReferenceCache, matchesMeasurementSourcePreparation, inspectGrainShowinfo, compareAv1DecodedGrain, FullOutputQualityRegressionError, MeasuredOptimizationService, assertLegacySdrQualityBasis, isSampledSavingsImpossible, buildMeasuredCandidateArgs, findReusableMeasuredSample, measuredSampleStem, poolSourceControlMetrics, runMeasuredSearchRounds, resolveOptimizationMetricBasis, verifyOptimStreamEncoderFrameProduction, verifyQsvQualityMode, verifySampleFrameAlignment, verifyReferenceBoundScoredOutput, type SampleTimingEvidence } from '@main/services/MeasuredOptimizationService'

it('keeps caller-controlled metric log names out of the FFmpeg filter expression', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-safe-metric-log-'))
  try {
    const requestedLog = resolve(directory, "user's metric.json")
    let graph = ''
    const scorer = new FfmpegFrameMetricScorer({
      async run(_binary, args, _signal, cwd) {
        graph = args[args.indexOf('-filter_complex') + 1]
        await writeFile(resolve(cwd!, 'score.json'), JSON.stringify({
          pooled_metrics: { vmaf: { mean: 98 }, cambi: { mean: 1 } },
          frames: [{ metrics: { vmaf: 98, cambi: 1 } }],
        }))
        return ''
      },
    } as ConstructorParameters<typeof FfmpegFrameMetricScorer>[0])
    await scorer.score({
      binary: 'ffmpeg', distortedPath: resolve(directory, 'distorted.mkv'),
      referencePath: resolve(directory, 'reference.mkv'), logPath: requestedLog,
      expectedFrames: 1, window: { startSeconds: 0, durationSeconds: 1 },
      referenceInputArgs: [], distortedInputArgs: [], metric: { model: SDR_VMAF_V1_MODEL },
    })
    expect(graph).toContain("log_path='score.json'")
    expect(graph).not.toContain("user's metric.json")
    expect(JSON.parse(await readFile(requestedLog, 'utf8')).frames).toHaveLength(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('runs real sample encoding and admission through the injectable encoder boundary', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-encoder-adapter-'))
  try {
    const source = resolve(directory, 'source.mkv'), output = resolve(directory, 'sample.mkv')
    const runner = new ChildProcessMeasurementRunner()
    await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=12',
      '-t', '2', '-c:v', 'ffv1', '-threads', '1', source])
    const adapter = new FfmpegMeasuredSampleEncoder(runner)
    const environment = { getFFmpegPath: () => 'ffmpeg' }
    const standard = new MeasuredOptimizationService(environment, runner)
    const experimental = new MeasuredOptimizationService(environment, runner, { sampleEncoder: adapter })
    const candidate = { encoder: 'x265', preset: 'ultrafast', quality: 24 }
    const template = ['-v', 'error', '-i', '<input>', '-map', '0:v:0', '-c:v', 'libx265',
      '-preset', candidate.preset, '-crf', String(candidate.quality), '-threads', '1', '<output>']
    const window = { startSeconds: 0.25, durationSeconds: 1 }
    const signal = new AbortController().signal
    await experimental.verifyEncoderFrameProduction(candidate, template, source, window, signal)
    const encoded = await adapter.encode({ binary: 'ffmpeg', candidate, template, inputPath: source, outputPath: output, window, signal })
    expect(encoded.encodingDurationMs).toBeGreaterThan(0)
    expect((await stat(output)).size).toBeGreaterThan(0)
    await runner.run('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-map', '0:v:0', '-f', 'null', '-'])
    const fingerprint = await experimental.getMeasurementFingerprint(signal)
    expect(fingerprint).not.toBe(await standard.getMeasurementFingerprint(signal))
    expect(await experimental.getMeasurementFingerprint(signal)).toBe(fingerprint)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('keeps the metric contract and independent fingerprint when injecting a real frame scorer', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-frame-scorer-'))
  try {
    const source = resolve(directory, 'source.mkv')
    const runner = new ChildProcessMeasurementRunner()
    await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x1080:rate=4,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'ffv1', '-threads', '1', source])
    const environment = { getFFmpegPath: () => 'ffmpeg' }
    const standard = new MeasuredOptimizationService(environment, runner)
    const experimental = new MeasuredOptimizationService(environment, runner, { frameMetricScorer: new FfmpegFrameMetricScorer(runner) })
    const baseline = await standard.compareSdrVmafModels('ffmpeg', source, source, directory, 0)
    const replacement = await experimental.compareSdrVmafModels('ffmpeg', source, source, directory, 0)
    expect(replacement).toEqual(baseline)
    expect(replacement.frames).toBe(4)
    expect(replacement.acceptanceEvaluated).toBe(false)
    expect(await experimental.getMeasurementFingerprint()).not.toBe(await standard.getMeasurementFingerprint())
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('matches independent primary and structural frame scores when decoding both inputs once', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-shared-score-'))
  try {
    const runner = new ChildProcessMeasurementRunner()
    const source = resolve(directory, 'source.mkv'), distorted = resolve(directory, 'distorted.mkv')
    await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x1080:rate=4,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'ffv1', '-threads', '1', source])
    await runner.run('ffmpeg', ['-v', 'error', '-i', source, '-c:v', 'libx264', '-crf', '32', '-threads', '1', distorted])
    const scorer = new FfmpegFrameMetricScorer(runner)
    const { SDR_VMAF_V1_MODEL } = await import('@main/services/OptimizationMetricBasis')
    const primary = { binary: 'ffmpeg', distortedPath: distorted, referencePath: source,
      logPath: resolve(directory, 'primary.json'), expectedFrames: 4, window: { startSeconds: 0, durationSeconds: 1 },
      distortedStartSeconds: 0, distortedInputArgs: [], referenceInputArgs: [],
      metric: { model: SDR_VMAF_V1_MODEL, preprocessing: 'format=yuv420p10le' as const, threads: 1 as const } }
    const structural = { ...primary, logPath: resolve(directory, 'structural.json'),
      distortedFilter: GRAIN_REMOVAL_FILTER, referenceFilter: GRAIN_REMOVAL_FILTER }
    const separate = [await scorer.score(primary), await scorer.score(structural)]
    const together = await scorer.scoreMany([
      { ...primary, logPath: resolve(directory, 'shared-primary.json') },
      { ...structural, logPath: resolve(directory, 'shared-structural.json') },
    ])
    expect(together).toEqual(separate)
    expect(together.every(scores => scores.vmafScores.length === 4 && scores.cambiScores.length === 4)).toBe(true)
    await expect(scorer.scoreMany([primary, { ...structural, window: { startSeconds: .5, durationSeconds: 1 } }]))
      .rejects.toThrow('identical input scope')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 60_000)

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('reuses a native lossless reference with verified frame hashes and conventional range signaling', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-reference-reuse-'))
  const cache = createMeasurementReferenceCache(directory)
  try {
    const source = resolve(directory, 'source.nut')
    const runner = new ChildProcessMeasurementRunner()
    await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=24',
      '-t', '2', '-c:v', 'ffv1', '-threads', '1', '-pix_fmt', 'yuv420p', source])
    const window = { startSeconds: .5, durationSeconds: 1 }
    const diagnostics = await runner.run('ffmpeg', ['-v', 'info', '-ss', '0.5', '-i', source,
      '-vf', 'trim=duration=1,setpts=PTS-STARTPTS,showinfo', '-fps_mode', 'passthrough', '-t', '1', '-f', 'null', '-'])
    const colorRange = diagnostics.match(/color_range:\s*(\S+)/)?.[1]
    const timeBase = diagnostics.match(/config in time_base:\s*(\d+)\/(\d+)/)!
    const expected = { frames: 24, timestamps: Array.from({ length: 24 }, (_, index) => index / 24),
      timestampPrecisionSeconds: Number(timeBase[1]) / Number(timeBase[2]),
      width: 128, height: 96, pixelFormat: 'yuv420p',
      colorRange: colorRange === 'unknown' ? undefined : colorRange }
    const commands: string[][] = []
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
      run(binary, args, signal, cwd) {
        commands.push(args)
        return runner.run(binary, args, signal, cwd)
      },
    })
    const stages: string[] = []
    const first = await cache.get('window', file => service.prepareVerifiedReferenceClip('ffmpeg', source, file,
      window, expected, undefined, stage => { stages.push(stage) }))
    expect(first).toBeDefined()
    expect(commands).toHaveLength(3) // encode, combined clip verification, independent source hash
    expect(commands.filter(args => args.includes('framehash'))).toHaveLength(2)
    expect(commands.filter(args => args.includes('framehash') && args.some(arg => arg.endsWith(',showinfo')))).toHaveLength(1)
    expect(stages).toEqual(['Verified reference clip native frame hashes'])
    expect(await cache.get('window', () => { throw new Error('Verified clip must be reused') })).toBe(first)
    expect(await service.prepareVerifiedReferenceClip('ffmpeg', source, resolve(directory, 'range-mismatch.mkv'),
      window, { ...expected, colorRange: 'pc' }, undefined, stage => { stages.push(stage) })).toBe(false)
    expect(stages.at(-1)).toContain('colorRange')
  } finally {
    await cache.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)

it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('combines bounded inspection with strict decoding through a damaged trailing packet', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-strict-inspection-'))
  try {
    const source = resolve(directory, 'sample.mp4'), damaged = resolve(directory, 'damaged.mp4')
    const runner = new ChildProcessMeasurementRunner()
    await runner.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=24',
      '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '12', '-threads', '1', source])
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, runner)
    const inspect = service as unknown as { inspectWindow: (binary: string, file: string,
      window: { startSeconds: number; durationSeconds: number }, signal?: AbortSignal, filter?: string,
      inputArgs?: string[], grain?: boolean, strict?: boolean) => Promise<SampleTimingEvidence> }
    const window = { startSeconds: 0, durationSeconds: 1 }
    const ordinary = await inspect.inspectWindow('ffmpeg', source, window)
    expect(ordinary.frames).toBe(24)
    expect(await inspect.inspectWindow('ffmpeg', source, window, undefined, undefined, [], false, true)).toEqual(ordinary)
    const { packets } = JSON.parse(await runner.run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_packets', '-show_entries', 'packet=pos,size,pts_time', '-of', 'json', source])) as {
      packets: { pos: string; size: string; pts_time: string }[]
    }
    const packet = packets.at(-3)!
    expect(Number(packet.pts_time)).toBeGreaterThan(window.durationSeconds)
    const data = await readFile(source)
    const offset = Number(packet.pos)
    expect(data.readUInt32BE(offset)).toBeLessThan(Number(packet.size))
    data.writeUInt32BE(0x7fffffff, offset) // invalid AVCC NAL length after the inspected window
    await writeFile(damaged, data)
    expect(await inspect.inspectWindow('ffmpeg', damaged, window)).toEqual(ordinary)
    await expect(runner.run('ffmpeg', ['-v', 'error', '-xerror', '-threads', '1', '-i', damaged,
      '-map', '0:v:0', '-f', 'null', '-'])).rejects.toThrow(/Invalid data|invalid NAL/i)
    await expect(inspect.inspectWindow('ffmpeg', damaged, window, undefined, undefined, [], false, true))
      .rejects.toThrow(/Invalid data|invalid NAL/i)
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 60_000)

it('reuses full scores only for exact artifact bytes, reference scope and scoring kind', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-score-reuse-'))
  const cache = createMeasurementReferenceCache(directory)
  const { hashOptimStreamSourceIdentity } = await import('@main/services/transcoding/OptimStreamSourceIdentity.mjs')
  const first = resolve(directory, 'first.mkv'), second = resolve(directory, 'second.mkv')
  try {
    await writeFile(first, 'sample bytes')
    await writeFile(second, 'sample bytes')
    const a = await hashOptimStreamSourceIdentity(first)
    const b = await hashOptimStreamSourceIdentity(second)
    let calls = 0
    const measure = async () => { calls++; return { vmafScores: [95, 96], cambiScores: [1, 2] } }
    const original = await cache.score('window-a', a.sha256, 'primary', measure)
    expect(original.reused).toBe(false)
    original.scores.vmafScores[0] = 0
    expect(await cache.score('window-a', b.sha256, 'primary', measure)).toEqual({
      scores: { vmafScores: [95, 96], cambiScores: [1, 2] }, reused: true,
    })
    expect(calls).toBe(1)
    expect((await cache.score('window-b', b.sha256, 'primary', measure)).reused).toBe(false)
    expect((await cache.score('window-a', b.sha256, 'structural', measure)).reused).toBe(false)
    await writeFile(second, 'changed data')
    const changed = await hashOptimStreamSourceIdentity(second)
    await expect(cache.score('window-a', changed.sha256, 'primary', async () => { throw new Error('measurement failed') }))
      .rejects.toThrow('measurement failed')
    expect((await cache.score('window-a', changed.sha256, 'primary', measure)).reused).toBe(false)
    expect(calls).toBe(4)
    await cache.dispose()
    expect((await cache.score('window-a', a.sha256, 'primary', measure)).reused).toBe(false)
  } finally {
    await cache.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

describe('replaceable tuning-window plans', () => {
  it('places equal-budget windows with equal gaps, including at the source boundaries', async () => {
    const request = { inputPath: 'source.mkv', durationMs: 10000, positions: [0.25, 0.75], windowSeconds: 2 }
    const planner = new EqualGapTuningWindowPlanner()
    const windows = await planTuningWindows(request, planner)
    expect(windows).toEqual([{ startSeconds: 2, durationSeconds: 2 }, { startSeconds: 6, durationSeconds: 2 }])
    const short = await planTuningWindows({ ...request, durationMs: 3000 }, planner)
    expect(short).toEqual([{ startSeconds: 0, durationSeconds: 1.5 }, { startSeconds: 1.5, durationSeconds: 1.5 }])
    const single = await planTuningWindows({ ...request, positions: [0.1] }, planner)
    expect(single).toEqual([{ startSeconds: 4, durationSeconds: 2 }])
  })

  const request = { inputPath: 'source.mkv', durationMs: 10000, positions: [0.25, 0.75], windowSeconds: 2 }

  it('preserves the standard sample windows and freezes the selected plan', async () => {
    const standard = await planTuningWindows(request)
    expect(standard).toEqual(planMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds))
    expect(Object.isFrozen(standard)).toBe(true)
    expect(standard.every(Object.isFrozen)).toBe(true)
    const alternate = await planTuningWindows(request, { plan: () => [
      { startSeconds: 0, durationSeconds: 2 }, { startSeconds: 8, durationSeconds: 2 },
    ] })
    expect(alternate.map(window => window.startSeconds)).toEqual([0, 8])
    expect(resolveMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds, alternate)).toEqual(alternate)
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, undefined, {
      tuningWindowPlanner: { plan: () => alternate },
    })
    expect(await service.planTuningWindows(request)).toEqual(alternate)
  })

  it('rejects overlapping comparative tuning windows without changing native planning', async () => {
    await expect(planTuningWindows(request, { plan: () => [
      { startSeconds: 1, durationSeconds: 2 }, { startSeconds: 2, durationSeconds: 2 },
    ] })).rejects.toThrow('disjoint windows')
    const overlappingNative = { ...request, positions: [0.25, 0.25] }
    expect(await planTuningWindows(overlappingNative)).toEqual(planMeasuredSampleWindows(10000, overlappingNative.positions, 2))
    await expect(planTuningWindows(overlappingNative, new EqualGapTuningWindowPlanner())).rejects.toThrow('disjoint windows')
  })

  it('rejects a replacement that changes the fixed budget or leaves the source', async () => {
    for (const windows of [
      [{ startSeconds: 0, durationSeconds: 2 }],
      [{ startSeconds: 0, durationSeconds: 1 }, { startSeconds: 8, durationSeconds: 2 }],
      [{ startSeconds: 0, durationSeconds: 2 }, { startSeconds: 9, durationSeconds: 2 }],
    ]) {
      await expect(planTuningWindows(request, { plan: () => windows })).rejects.toThrow('match the declared sample count and duration')
    }
  })
})

describe('control preflight real input', () => {
  it('keeps hardware input and filter options on the bounded measured sample', async () => {
    const calls: string[][] = []
    const runner = { run: async (_binary: string, args: string[]) => { calls.push(args); return 'frame=3\r\nprogress=end\n' } }
    const input = resolve('fixture.mkv')
    const template = ['-hwaccel', 'd3d11va', '-i', '<input>', '-map', '0:v:0', '-vf', 'hwmap=derive_device=qsv', '-c:v', 'hevc_qsv', '<output>']
    const signal = new AbortController().signal
    await verifyOptimStreamEncoderFrameProduction(runner, 'ffmpeg', template, input, { startSeconds: 0.1, durationSeconds: 1 }, signal)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(expect.arrayContaining(['-hwaccel', 'd3d11va', '-ss', '0.1', '-i', input,
      'trim=duration=1,setpts=PTS-STARTPTS,hwmap=derive_device=qsv', '-frames:v', '36', 'null']))
    expect(calls[0]).not.toContain('lavfi')
    await expect(verifyOptimStreamEncoderFrameProduction({ run: async () => 'frame=0\nprogress=end' }, 'ffmpeg',
      template, input, { startSeconds: 0.1, durationSeconds: 1 }, signal)).rejects.toThrow('did not produce a frame')
  })
})

describe('explicit encoder capability evidence', () => {
  it('distinguishes an NVENC weighted-prediction refusal from generic process failure', async () => {
    const { MediaProcessExitError } = await import('@main/services/transcoding/OptimStreamMediaProcess')
    const { CandidateMeasurementError, UnsupportedEncoderControlError } = await import('@main/services/transcoding/CandidateMeasurementError')
    const template = ['-i', '<input>', '-c:v', 'av1_nvenc', '-weighted_pred', '1', '<output>']
    const signal = new AbortController().signal
    const run = (message: string) => verifyOptimStreamEncoderFrameProduction({
      run: async () => { throw new MediaProcessExitError(1, null, '', message) },
    }, 'ffmpeg', template, resolve('fixture.mkv'), { startSeconds: 0, durationSeconds: 1 }, signal)
    await expect(run('[av1_nvenc @ 000001] Weighted Prediction not supported\n')).rejects.toBeInstanceOf(UnsupportedEncoderControlError)
    const generic = await run('[av1_nvenc @ 000001] Error initializing encoder').catch(error => error)
    expect(generic).toBeInstanceOf(CandidateMeasurementError)
    expect(generic).not.toBeInstanceOf(UnsupportedEncoderControlError)
  })
})

it('isolates the recorded QSV session initialization exits without swallowing infrastructure failures', async () => {
  const { MediaProcessExitError } = await import('@main/services/transcoding/OptimStreamMediaProcess')
  const { CandidateMeasurementError } = await import('@main/services/transcoding/CandidateMeasurementError')
  const request = { binary: 'ffmpeg', candidate: { encoder: 'qsv_h265', preset: 'medium', quality: 24 },
    template: ['-init_hw_device', 'd3d11va=intel:0', '-init_hw_device', 'qsv=selected@intel',
      '-i', '<input>', '-c:v', 'hevc_qsv', '<output>'],
    inputPath: resolve('fixture.mkv'), outputPath: resolve('sample.mkv'),
    window: { startSeconds: 0, durationSeconds: 1 } }
  const diagnostics = '[QSV @ 000001] Error creating a MFX session: -9.'
  for (const suffix of [
    "\nFailed to set value 'qsv=selected:hw,child_device=0,child_device_type=d3d11va' for option 'init_hw_device': Unknown error occurred",
    '\n[Parsed_hwmap_2 @ 000002] Failed to created derived device context: -1313558101.\nError reinitializing filters!',
  ]) {
    const exit = new MediaProcessExitError(1, null, '', diagnostics + suffix)
    const adapter = new FfmpegMeasuredSampleEncoder({ run: async () => { throw exit } })
    await expect(adapter.encode(request)).rejects.toBeInstanceOf(CandidateMeasurementError)
  }
  const infrastructure = new MediaProcessExitError(1, null, '', diagnostics + '\nNo space left on device')
  await expect(new FfmpegMeasuredSampleEncoder({ run: async () => { throw infrastructure } }).encode(request)).rejects.toBe(infrastructure)
  const terminated = new MediaProcessExitError(null, 'SIGKILL', '', diagnostics)
  await expect(new FfmpegMeasuredSampleEncoder({ run: async () => { throw terminated } }).encode(request)).rejects.toBe(terminated)
})

describe('findReusableMeasuredSample', () => {
  const candidate = { encoder: 'hevc_qsv', preset: 'medium', quality: 24 }
  const sample = {
    encoder: candidate.encoder,
    preset: candidate.preset,
    quality: candidate.quality,
    sampleIndex: 0,
    outputBytes: 100,
    sampledDurationSeconds: 2,
    encodingDurationMs: 10,
    vmafScores: [95],
    cambiScores: [0.1],
    sourceSelfVmaf: 100,
    sourceCambiMean: 0.1,
    samplePath: 'candidate.mkv',
  }

  it('reuses successful evidence while rejecting screening-only evidence for remeasurement', () => {
    const screeningOnly = { ...sample, screeningOnly: true }
    expect(findReusableMeasuredSample([screeningOnly], candidate, 0)).toBeUndefined()
    expect(findReusableMeasuredSample([screeningOnly, sample], candidate, 0)).toBe(sample)
  })

  it('does not reuse ordinary CQ sample evidence for the same numeric constant QP', () => {
    const cq = { ...candidate, encoder: 'nvenc_h265', preset: 'p6', gpuId: 'gpu', quality: 14 }
    const qp = { ...cq, measuredRateControlMode: 'nvenc-hevc-constqp' as const }
    const cqSample = { ...sample, ...cq }
    const qpSample = { ...sample, ...qp }
    expect(findReusableMeasuredSample([cqSample], qp, 0)).toBeUndefined()
    expect(findReusableMeasuredSample([qpSample, cqSample], cq, 0)).toBe(cqSample)
    expect(findReusableMeasuredSample([cqSample, qpSample], qp, 0)).toBe(qpSample)
    expect(measuredSampleStem(cq, 0)).not.toEqual(measuredSampleStem(qp, 0))
  })

  it('does not reuse 8-bit evidence for an explicitly measured 10-bit candidate', () => {
    const original = { ...sample, measuredBitDepth: 8 as const }
    const ten = { ...candidate, measuredBitDepth: 10 as const }
    expect(findReusableMeasuredSample([original], ten, 0)).toBeUndefined()
    expect(measuredSampleStem(original, 0)).not.toBe(measuredSampleStem(ten, 0))
  })

  it('requires exact per-window counts and never reuses a screening prefix', () => {
    const complete = { ...sample, vmafScores: [98, 96], cambiScores: [.1, .2] }
    expect(findReusableMeasuredSample([complete], candidate, 0, 2)).toBe(complete)
    expect(findReusableMeasuredSample([{ ...complete, vmafScores: [98] }], candidate, 0, 2)).toBeUndefined()
    expect(findReusableMeasuredSample([{ ...complete, cambiScores: [.1, .2, .3] }], candidate, 0, 2)).toBeUndefined()
    expect(findReusableMeasuredSample([{ ...complete, screeningOnly: true }], candidate, 0, 2)).toBeUndefined()
  })

  it('does not reuse evidence from a different candidate or sample position', () => {
    expect(findReusableMeasuredSample([sample], candidate, 1)).toBeUndefined()
    expect(findReusableMeasuredSample([sample], { ...candidate, quality: 26 }, 0)).toBeUndefined()
  })
})

describe('buildMeasuredCandidateArgs', () => {
  it('seeks into the original source and trims before hardware filters', () => {
    const source = resolve('original.mkv')
    const args = buildMeasuredCandidateArgs(
      ['-y', '-i', '<input>', '-vf', 'vpp_qsv=format=nv12', '-c:v', 'hevc_qsv', '<output>'],
      source, 'candidate.mkv', { startSeconds: 12.25, durationSeconds: 3.5 },
    )
    expect(args).toEqual([
      '-y', '-ss', '12.25', '-i', source,
      '-vf', 'trim=duration=3.5,setpts=PTS-STARTPTS,vpp_qsv=format=nv12',
      '-c:v', 'hevc_qsv', '-an', '-sn', '-dn', '-enc_time_base:v:0', 'demux', 'candidate.mkv',
    ])
  })

  it('inserts the video filter when the encoder has no filter', () => {
    const args = buildMeasuredCandidateArgs(
      ['-i', '<input>', '-c:v', 'libx265', '<output>'],
      '/tmp/original.mkv', 'candidate.mkv', { startSeconds: 0, durationSeconds: 2 },
    )
    expect(args).toContain('trim=duration=2,setpts=PTS-STARTPTS')
    expect(args).not.toContain('ffv1')
    expect(args).not.toContain('-t')
  })
})

describe('verifyQsvQualityMode', () => {
  it.each(['ICQ', 'LA_ICQ'])('accepts %s when FFmpeg reports the configured quality', rateControl => {
    expect(() => verifyQsvQualityMode(`RateControlMethod: ${rateControl}\nICQQuality: 22`, 22)).not.toThrow()
  })

  it('rejects a different rate-control mode', () => {
    expect(() => verifyQsvQualityMode('RateControlMethod: CQP\nICQQuality: 22', 22)).toThrow('instead of the configured quality mode')
  })

  it('rejects a quality value different from the requested candidate', () => {
    expect(() => verifyQsvQualityMode('RateControlMethod: ICQ\nICQQuality: 24', 22)).toThrow('instead of 22')
  })
})

describe('verifySampleFrameAlignment', () => {
  const source: SampleTimingEvidence = {
    frames: 3,
    timestamps: [0, 1 / 24, 2 / 24],
    timestampPrecisionSeconds: 1 / 24000,
    width: 1920,
    height: 1080,
    pixelFormat: 'yuv420p10le',
    colorRange: 'tv',
    colorSpace: 'bt2020nc',
    colorTransfer: 'smpte2084',
    colorPrimaries: 'bt2020',
  }

  it('accepts matching frame windows within stream timestamp precision', () => {
    expect(() => verifySampleFrameAlignment(source, {
      ...source,
      timestampPrecisionSeconds: 1 / 24000,
      timestamps: [0, 1 / 24 + 1 / 24000, 2 / 24],
    })).not.toThrow()
  })

  it('treats equivalent planar and semiplanar pixel layouts as the same sample format', () => {
    expect(() => verifySampleFrameAlignment(source, { ...source, pixelFormat: 'p010le' })).not.toThrow()
  })

  it('rejects a deliberate one-frame alignment shift', () => {
    expect(() => verifySampleFrameAlignment(source, {
      ...source,
      timestamps: [1 / 24, 2 / 24, 3 / 24],
    })).toThrow('Encoded sample frame timing differs from its source')
  })

  it('rejects differing frame counts', () => {
    expect(() => verifySampleFrameAlignment(source, {
      ...source,
      frames: 2,
      timestamps: [0, 1 / 24],
    })).toThrow('Encoded sample frame count differs from its source')
  })

  it('rejects changed dimensions, pixel format, and color metadata', () => {
    expect(() => verifySampleFrameAlignment(source, { ...source, width: 1280 })).toThrow('Encoded sample width differs from its transformed reference')
    expect(() => verifySampleFrameAlignment(source, { ...source, pixelFormat: 'yuv420p' })).toThrow('Encoded sample pixelFormat differs from its transformed reference')
    expect(() => verifySampleFrameAlignment(source, { ...source, pixelFormat: 'yuv420p' }, true)).not.toThrow()
    expect(() => verifySampleFrameAlignment(source, { ...source, pixelFormat: 'yuv422p', colorTransfer: source.colorTransfer }, true)).toThrow(/pixelFormat/)
    expect(() => verifySampleFrameAlignment(source, { ...source, pixelFormat: 'yuv420p', colorTransfer: 'bt709' }, true)).toThrow(/colorTransfer/)
    expect(() => verifySampleFrameAlignment(source, { ...source, colorTransfer: 'bt709' })).toThrow('Encoded sample colorTransfer differs from its transformed reference')
  })
})

it('generates stable portable and device-specific filenames for video samples and logs', () => {
  const candidate = { encoder: 'qsv_h265', gpuId: 'linux-0000:00:02.0', preset: 'medium', quality: 22 }
  expect(measuredSampleStem(candidate, 0)).toMatch(/^[a-f0-9]{64}-0$/)
  expect(measuredSampleStem(candidate, 0)).toBe(measuredSampleStem({ ...candidate }, 0))
  expect(measuredSampleStem(candidate, 0)).not.toBe(measuredSampleStem({ ...candidate, gpuId: 'other/device' }, 0))
  expect(measuredSampleStem(candidate, 0)).not.toBe(measuredSampleStem(candidate, 1))
})

describe('poolSourceControlMetrics', () => {
  it('weights each control by its frame count for unequal windows', () => {
    expect(poolSourceControlMetrics([
      { frames: 2, sourceSelfVmaf: 100, sourceCambiMean: 0 },
      { frames: 6, sourceSelfVmaf: 80, sourceCambiMean: 4 },
    ])).toEqual({ sourceSelfVmaf: 85, sourceCambiMean: 3 })
  })

  it('preserves equal-window results and does not produce NaN on absent controls', () => {
    expect(poolSourceControlMetrics([
      { frames: 6, sourceSelfVmaf: 100, sourceCambiMean: 0 },
      { frames: 6, sourceSelfVmaf: 80, sourceCambiMean: 4 },
    ])).toEqual({ sourceSelfVmaf: 90, sourceCambiMean: 2 })
    expect(poolSourceControlMetrics([])).toEqual({})
  })
})

describe('runMeasuredSearchRounds', () => {
  it('resumes from caller evidence and exhausts only after measured results reach the proposer', async () => {
    const seen = [18]
    const persisted: number[][] = []
    await runMeasuredSearchRounds({
      nextRound: () => seen.includes(24) ? [] : [24],
      async measureRound(qualities) {
        seen.push(...qualities)
        persisted.push([...seen])
      },
      async onExhausted() { persisted.push([...seen, 0]) },
    })
    expect(persisted).toEqual([[18, 24], [18, 24, 0]])
  })

  it('does not mark cancelled measurement exhausted or schedule another round', async () => {
    const controller = new AbortController()
    const phases: string[] = []
    await expect(runMeasuredSearchRounds({
      signal: controller.signal,
      nextRound() { phases.push('propose'); return [22] },
      async measureRound() { phases.push('measure'); controller.abort(new Error('stop')) },
      async onExhausted() { phases.push('exhaust') },
    })).rejects.toThrow('stop')
    expect(phases).toEqual(['propose', 'measure'])
  })
})

describe('exact sampled-byte prefix bound', () => {
  it('uses the same strict bytes-per-second comparison as final selection', () => {
    const total = [0.5, 1.5, 2.001].reduce((a, b) => a + b, 0)
    const equality = 8 / total
    expect(isSampledSavingsImpossible(8, total, equality)).toBe(false)
    expect(isSampledSavingsImpossible(9, total, equality)).toBe(true)
    expect(isSampledSavingsImpossible(7, total, equality)).toBe(false)
    expect(isSampledSavingsImpossible(8, total, equality + 0.001)).toBe(false)
  })
  it('cannot prove a savings rejection from absent, negative or incomplete economics', () => {
    for (const bytes of [NaN, -1, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isSampledSavingsImpossible(bytes, 4, 2)).toBe(false)
    }
    for (const duration of [NaN, Infinity, 0, -1]) {
      expect(isSampledSavingsImpossible(8, duration, 2)).toBe(false)
    }
    for (const cap of [undefined, NaN, Infinity, 0, -1]) {
      expect(isSampledSavingsImpossible(8, 4, cap)).toBe(false)
    }
  })
})

describe('legacy SDR quality basis', () => {
  it.each(['smpte2084', 'arib-std-b67'])('refuses %s before the SDR gate', colorTransfer => {
    const evidence = { frames: 1, timestamps: [0], timestampPrecisionSeconds: .001, colorTransfer }
    expect(() => assertLegacySdrQualityBasis(evidence)).toThrow('separately calibrated HDR quality gates')
  })

  it('preserves BT.709 and previously supported untagged SDR evidence', () => {
    const evidence = { frames: 1, timestamps: [0], timestampPrecisionSeconds: .001 }
    expect(() => assertLegacySdrQualityBasis(evidence, { ...evidence, colorTransfer: 'bt709' })).not.toThrow()
  })
})
describe('automatic decoded VMAF basis', () => {
  const sdr = { width: 1440, height: 1080, pixelFormat: 'yuv420p', colorTransfer: 'bt709',
    colorPrimaries: 'bt709', colorSpace: 'bt709', colorRange: 'tv' }
  const hdr = { ...sdr, pixelFormat: 'yuv420p10le', colorTransfer: 'smpte2084',
    colorPrimaries: 'bt2020', colorSpace: 'bt2020nc' }

  it('selects distinct SDR v1 and HDR models with explicit contracts', () => {
    expect(resolveOptimizationMetricBasis(sdr)).toEqual({ model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded', vmafMaximum: 100 })
    expect(resolveOptimizationMetricBasis({ ...sdr, pixelFormat: 'yuv420p10le' }).domain).toBe('sdr')
    expect(() => resolveOptimizationMetricBasis(hdr)).toThrow('outside the SDR')
  })

  it('does not silently score unsupported/ambiguous material as SDR or HDR10', () => {
    expect(resolveOptimizationMetricBasis({ ...sdr, height: 720 })).toMatchObject({ domain: 'sdr', colorEvidence: 'embedded', qualityContract: 'uncalibrated' })
    expect(() => resolveOptimizationMetricBasis({ ...sdr, colorRange: undefined })).toThrow('verified geometry')
    expect(() => resolveOptimizationMetricBasis({ ...hdr, pixelFormat: 'yuv420p' })).toThrow('outside the SDR')
    expect(() => resolveOptimizationMetricBasis({ ...hdr, colorTransfer: 'arib-std-b67' })).toThrow()
    expect(() => resolveOptimizationMetricBasis({ ...hdr, unsupportedHdrMetadata: true })).toThrow('Dolby Vision')
  })
})

describe('SDR classification evidence', () => {
  it('retains reference-bound SDR for unchanged untagged 8-to-10-bit output only', () => {
    const source = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001,
      width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv' }
    const output = { ...source, pixelFormat: 'yuv420p10le' }
    const basis = resolveOptimizationMetricBasis(source)
    expect(() => resolveOptimizationMetricBasis(output)).toThrow('SDR classification')
    expect(() => verifyReferenceBoundScoredOutput(source, output, basis, true)).not.toThrow()
    expect(() => verifyReferenceBoundScoredOutput(source, output, basis)).toThrow()
    for (const changed of [
      { colorRange: 'pc' }, { colorRange: undefined }, { colorSpace: 'bt709' }, { colorPrimaries: 'bt709' },
      { colorTransfer: 'smpte2084' }, { colorTransfer: 'arib-std-b67' }, { unsupportedHdrMetadata: true },
      { width: 1280 }, { pixelFormat: 'yuv422p10le' },
    ]) expect(() => verifyReferenceBoundScoredOutput(source, { ...output, ...changed }, basis, true)).toThrow()
    const unknownRange = { ...source, colorRange: undefined }
    expect(() => verifyReferenceBoundScoredOutput(unknownRange,
      { ...output, colorRange: undefined }, resolveOptimizationMetricBasis(unknownRange), true)).toThrow()
    expect(() => verifyReferenceBoundScoredOutput(source, { ...output, timestamps: [0, .75] }, basis, true)).toThrow(/timing/)
    const tagged = { ...source, colorSpace: 'bt709', colorPrimaries: 'bt709', colorTransfer: 'bt709' }
    expect(() => verifyReferenceBoundScoredOutput(source, tagged, basis, true)).toThrow(/color/)
    expect(() => verifyReferenceBoundScoredOutput(tagged, { ...tagged, pixelFormat: 'yuv420p10le' },
      resolveOptimizationMetricBasis(tagged), true)).not.toThrow()
  })

  it('accepts the Lower Decks unspecified-to-limited range case without inventing source evidence', () => {
    const reference = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001,
      width: 1920, height: 1080, pixelFormat: 'yuv420p' }
    for (const colorRange of [undefined, 'unknown', 'unspecified']) {
      const source = { ...reference, colorRange }
      const basis = resolveOptimizationMetricBasis(source)
      const output = { ...source, colorRange: 'tv' }
      expect(basis.rangeEvidence).toBe('unknown')
      expect(() => verifyReferenceBoundScoredOutput(source, output, basis)).not.toThrow()
      expect(() => verifyReferenceBoundScoredOutput(source, { ...output, pixelFormat: 'yuv420p10le' }, basis, true)).not.toThrow()
      expect(() => verifyReferenceBoundScoredOutput(source, { ...output, pixelFormat: 'yuv420p10le' }, basis)).toThrow(/pixelFormat/)
      expect(() => verifyReferenceBoundScoredOutput(source, { ...output, colorRange: 'pc' }, basis, true)).toThrow(/colorRange/)
      expect(() => verifyReferenceBoundScoredOutput(source, { ...output, colorSpace: 'bt709' }, basis, true)).toThrow(/colorSpace/)
      expect(() => verifyReferenceBoundScoredOutput(source, { ...output, unsupportedHdrMetadata: true }, basis, true)).toThrow(/dynamic HDR/)
      expect(source.colorRange).toBe(colorRange)
      expect(basis.rangeEvidence).toBe('unknown')
    }
    for (const [from, to] of [['pc', 'tv'], ['tv', 'pc'], ['tv', undefined]]) {
      const source = { ...reference, colorRange: from }
      expect(() => verifyReferenceBoundScoredOutput(source, { ...source, colorRange: to },
        resolveOptimizationMetricBasis(source), true)).toThrow(/colorRange/)
    }
  })

  it('infers metadata-free 8-bit 4:2:0 SDR for both legal ranges', () => {
    for (const colorRange of ['tv', 'pc']) {
      expect(resolveOptimizationMetricBasis({ width: 640, height: 480, pixelFormat: 'yuv420p', colorRange })).toMatchObject({
        domain: 'sdr', colorEvidence: 'inferred', qualityContract: 'uncalibrated',
      })
    }
  })

  it('does not treat metadata-free 1080p SDR as perceptually calibrated', () => {
    expect(resolveOptimizationMetricBasis({ width: 1920, height: 1080, pixelFormat: 'yuv420p' })).toMatchObject({
      domain: 'sdr', colorEvidence: 'inferred', rangeEvidence: 'unknown', qualityContract: 'uncalibrated',
    })
  })

  it.each(['smpte2084', 'arib-std-b67'])('rejects explicit HDR transfer %s', colorTransfer => {
    expect(() => resolveOptimizationMetricBasis({ width: 1920, height: 1080, pixelFormat: 'yuv420p10le', colorRange: 'tv', colorTransfer, colorPrimaries: 'bt2020', colorSpace: 'bt2020nc' })).toThrow('outside the SDR')
  })

  it('rejects contradictory color metadata', () => {
    expect(() => resolveOptimizationMetricBasis({ width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorTransfer: 'bt709', colorPrimaries: 'bt2020', colorSpace: 'bt709' })).toThrow('Contradictory')
  })
})
it('refuses incomplete or non-finite timestamp evidence even when declared frame counts match', () => {
  const source = { frames: 2, timestamps: [0, .25], timestampPrecisionSeconds: .001 }
  expect(() => verifySampleFrameAlignment(source, { ...source, timestamps: [0] })).toThrow(/timestamp evidence/)
  expect(() => verifySampleFrameAlignment(source, { ...source, timestamps: [0, Number.NaN] })).toThrow(/timestamp evidence/)
  expect(() => verifySampleFrameAlignment(source, { ...source, timestampPrecisionSeconds: Number.NaN })).toThrow(/timestamp evidence/)
})

it('keeps displayed and grain-disabled VMAF diagnostics separate from acceptance', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-grain-vmaf-'))
  const video = { frames: 2, timestamps: [0, 0.5], timestampPrecisionSeconds: 0.001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const run = vi.fn(async (_binary: string, _args: string[]) => [0, 1].map(frame =>
    [`frame:${frame} pts:${frame}`, 'lavfi.psnr.mse.y=4', 'lavfi.psnr.mse.u=0', 'lavfi.psnr.mse.v=1'].join('\n')).join('\n'))
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, { run })
  const internal = service as unknown as {
    getFilterListing: () => Promise<string>
    inspectWindow: (...args: unknown[]) => Promise<typeof video>
    measureFrameMetrics: (...args: unknown[]) => Promise<{ vmafScores: number[]; cambiScores: number[] }>
  }
  vi.spyOn(internal, 'getFilterListing').mockResolvedValue(' ... libvmaf VV->V\n T.. vaguedenoiser V->V\n ... psnr VV->V\n ... metadata V->V')
  const inspect = vi.spyOn(internal, 'inspectWindow').mockResolvedValueOnce(video).mockResolvedValueOnce(video)
    .mockResolvedValueOnce({ ...video, grainObservation: { frameChecksums: ['AABBCCDD', '11223344'], observedAv1GrainSideDataRecords: 0 } } as typeof video)
    .mockResolvedValueOnce({ ...video, grainObservation: { frameChecksums: ['AABBCCDD', '44332211'], observedAv1GrainSideDataRecords: 2 } } as typeof video)
    .mockResolvedValueOnce(video)
  const score = vi.spyOn(internal, 'measureFrameMetrics').mockResolvedValueOnce({ vmafScores: [90, 92], cambiScores: [1, 2] })
    .mockResolvedValueOnce({ vmafScores: [91, 93], cambiScores: [1, 2] })
    .mockResolvedValueOnce({ vmafScores: [94, 96], cambiScores: [1, 2] })
    .mockResolvedValueOnce({ vmafScores: [98, 100], cambiScores: [1, 2] })
  try {
    const result = await service.compareGrainVmaf('ffmpeg', 'source.mkv', 'av1.mkv', directory, 2)
    expect(result).toMatchObject({ acceptanceEvaluated: false, matchedGrain: false, grainSimilarityEvaluated: false })
    expect(result.scores.map(row => row.vmafMean)).toEqual([91, 92, 95, 99])
    expect(result.scores.at(-1)?.comparison).toBe('denoised-vs-denoised')
    expect(score.mock.calls[3][13]).toBe(GRAIN_REMOVAL_FILTER)
    expect(inspect.mock.calls[4][4]).toBe(GRAIN_REMOVAL_FILTER)
    expect(result.residualEnergy.synthesized?.normalizedRms).toEqual({ y: 2 / 255, u: 0, v: 1 / 255 })
    expect(run).toHaveBeenCalledTimes(4)
    expect(run.mock.calls[1][1]).toContain('-noauto_conversion_filters')
    expect(run.mock.calls[1][1]).toContain('[0:v]trim=duration=1,settb=AVTB,setpts=N,format=pix_fmts=yuv420p[a];[1:v]trim=duration=1,settb=AVTB,setpts=N,format=pix_fmts=yuv420p[b];[a][b]psnr=shortest=1:repeatlast=0,metadata=print:file=-:direct=1')
    run.mockResolvedValueOnce('frame:0 pts:0\nlavfi.psnr.mse.y=4')
    // A short or incomplete native diagnostic never becomes residual evidence.
    await expect(import('@main/services/MeasuredOptimizationService').then(({ parseNativeResidualMse }) =>
      parseNativeResidualMse('frame:0 pts:0\nlavfi.psnr.mse.y=4', 2, 8))).rejects.toThrow('complete native')
    expect(result.grainEvidence).toEqual({ observedAv1GrainSideDataRecords: 2, differingDecodedFrameChecksums: 1, frames: 2 })
    expect(inspect.mock.calls[3][5]).toEqual(['-c:v', 'libdav1d', '-export_side_data', '+film_grain'])
    expect(score.mock.calls.map(args => [args[9], args[12]])).toEqual([
      [undefined, ['-c:v', 'libdav1d', '-export_side_data', '-film_grain']],
      [GRAIN_REMOVAL_FILTER, ['-c:v', 'libdav1d', '-export_side_data', '-film_grain']],
      [GRAIN_REMOVAL_FILTER, ['-c:v', 'libdav1d', '-export_side_data', '+film_grain']],
      [GRAIN_REMOVAL_FILTER, ['-c:v', 'libdav1d', '-export_side_data', '-film_grain']],
    ])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('counts only explicit native AV1 grain side data and requires decoded-frame checksums', () => {
  const first = '[Parsed_showinfo_0] n: 0 pts: 0 checksum:abcd1234'
  const second = '[Parsed_showinfo_0] n: 1 pts: 42 checksum:1234ABCD'
  const grain = '[Parsed_showinfo_0] side data - Film grain parameters: type av1; seed=123'
  expect(inspectGrainShowinfo([first, grain, second].join('\n'), [first, second])).toEqual({
    frameChecksums: ['ABCD1234', '1234ABCD'], observedAv1GrainSideDataRecords: 1,
  })
  expect(inspectGrainShowinfo([first, second].join('\n'), [first, second]).observedAv1GrainSideDataRecords).toBe(0)
  expect(() => inspectGrainShowinfo('n: 0', ['n: 0'])).toThrow('checksums')
  expect(() => inspectGrainShowinfo([grain, grain, grain].join('\n'), [first, second])).toThrow('ambiguous')
})

it('assesses all selected completed-output windows without authorizing publication', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-output-assessment-'))
  const video = { frames: 2, timestamps: [0, 0.5], timestampPrecisionSeconds: 0.001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, { run: async () => '' })
  const internal = service as unknown as {
    getFilterListing: () => Promise<string>
    inspectWindow: (...args: unknown[]) => Promise<typeof video>
    measureFrameMetrics: (...args: unknown[]) => Promise<{ vmafScores: number[]; cambiScores: number[] }>
  }
  vi.spyOn(internal, 'getFilterListing').mockResolvedValue(' ... libvmaf VV->V\n T.. vaguedenoiser V->V')
  const inspect = vi.spyOn(internal, 'inspectWindow').mockResolvedValue(video)
  const score = vi.spyOn(internal, 'measureFrameMetrics').mockResolvedValueOnce({ vmafScores: [90, 92], cambiScores: [1, 2] })
    .mockResolvedValueOnce({ vmafScores: [94, 96], cambiScores: [3, 4] })
  vi.spyOn(service, 'getMeasurementFingerprint').mockResolvedValue('fixture')
  try {
    const result = await service.assessOutputQuality({
      sourcePath: 'source.mkv', outputPath: 'encoded.mkv', outputDirectory: directory,
      durationMs: 10000, samplePositions: [.2, .8], qualityProfile: 'balanced', referenceFilter: GRAIN_REMOVAL_FILTER,
    }, 1)
    expect(result).toMatchObject({ vmafMean: 93, vmafP5: 90, cambiMean: 2.5, sampleCount: 2, frameCount: 4,
      acceptanceEvaluated: false, publicationQualified: false, measurementFingerprint: 'fixture' })
    expect(inspect.mock.calls.map(args => args[4])).toEqual([GRAIN_REMOVAL_FILTER, undefined, GRAIN_REMOVAL_FILTER, undefined])
    expect(score.mock.calls.map(args => [args[8], args[9]])).toEqual([[1.5, GRAIN_REMOVAL_FILTER], [7.5, GRAIN_REMOVAL_FILTER]])
    await expect(service.verifyOutputQuality({ sourcePath: 'source.mkv', outputPath: 'encoded.mkv', outputDirectory: directory,
      durationMs: 10000, samplePositions: [.2], qualityProfile: 'balanced', referenceFilter: GRAIN_REMOVAL_FILTER })).rejects.toThrow('refusing output activation')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('scores a short overlapping window plan once and rejects overlap beyond the assessment budget', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-output-coverage-'))
  const video = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, { run: async () => '' })
  const internal = service as unknown as {
    getFilterListing: () => Promise<string>
    inspectWindow: (...args: unknown[]) => Promise<typeof video>
    measureFrameMetrics: (...args: unknown[]) => Promise<{ vmafScores: number[]; cambiScores: number[] }>
  }
  vi.spyOn(internal, 'getFilterListing').mockResolvedValue(' ... libvmaf VV->V')
  vi.spyOn(internal, 'inspectWindow').mockResolvedValue(video)
  const score = vi.spyOn(internal, 'measureFrameMetrics').mockResolvedValue({ vmafScores: [95, 95], cambiScores: [1, 1] })
  vi.spyOn(service, 'getMeasurementFingerprint').mockResolvedValue('fixture')
  const request = { sourcePath: 'source.mkv', outputPath: 'encoded.mkv', outputDirectory: directory,
    durationMs: 1000, samplePositions: [.1, .2], qualityProfile: 'balanced' as const }
  try {
    const result = await service.assessOutputQuality(request, 1)
    expect(result).toMatchObject({ windowCoverage: 'full-short-clip', frameCount: 2, sampleCount: 1 })
    expect(score).toHaveBeenCalledTimes(1)
    expect(result.windows[0]).toMatchObject({ startSeconds: 0, durationSeconds: 1 })
    await expect(service.assessOutputQuality({ ...request, durationMs: 10000, samplePositions: [.1, .1] }, 1)).rejects.toThrow('overlap')
    score.mockResolvedValueOnce({ vmafScores: [95], cambiScores: [1] })
    await expect(service.assessOutputQuality(request, 1)).rejects.toThrow('one score per aligned frame')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('binds reusable source preparation to exact measurement identity and window coverage', () => {
  const video = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const preparation = { identity: 'reference-a', metricBasis: resolveOptimizationMetricBasis(video),
    samples: [{ source: video, reference: video, sourceSelfVmaf: 100, sourceCambiMean: 1 }] }
  expect(matchesMeasurementSourcePreparation(preparation, 'reference-a', 1, false)).toBe(true)
  expect(matchesMeasurementSourcePreparation(preparation, 'reference-b', 1, false)).toBe(false)
  expect(matchesMeasurementSourcePreparation(preparation, 'reference-a', 2, false)).toBe(false)
  expect(matchesMeasurementSourcePreparation(preparation, 'reference-a', 1, true)).toBe(false)
  expect(matchesMeasurementSourcePreparation(preparation, undefined, 1, false)).toBe(false)
  expect(matchesMeasurementSourcePreparation({ ...preparation, identity: undefined }, 'reference-a', 1, false)).toBe(false)
})

it('measures symmetric filtered structure for a non-AV1 encode without inventing synthesis evidence', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'optimstream-structural-vmaf-'))
  const video = { frames: 2, timestamps: [0, 0.5], timestampPrecisionSeconds: 0.001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const run = vi.fn(async (_binary: string, _args: string[]) => [0, 1].map(frame =>
    [`frame:${frame} pts:${frame}`, 'lavfi.psnr.mse.y=4', 'lavfi.psnr.mse.u=0', 'lavfi.psnr.mse.v=1'].join('\n')).join('\n'))
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, { run })
  const internal = service as unknown as {
    getFilterListing: () => Promise<string>
    inspectWindow: (...args: unknown[]) => Promise<typeof video>
    measureFrameMetrics: (...args: unknown[]) => Promise<{ vmafScores: number[]; cambiScores: number[] }>
  }
  vi.spyOn(internal, 'getFilterListing').mockResolvedValue(' ... libvmaf VV->V\n T.. vaguedenoiser V->V\n ... psnr VV->V\n ... metadata V->V')
  const inspect = vi.spyOn(internal, 'inspectWindow').mockResolvedValue(video)
  const score = vi.spyOn(internal, 'measureFrameMetrics').mockResolvedValue({ vmafScores: [98, 100], cambiScores: [1, 2] })
  try {
    const result = await service.compareGrainVmaf('ffmpeg', 'source.mkv', 'hevc.mkv', directory, 0, undefined, false)
    expect(result.evidenceKind).toBe('grain-vmaf-diagnostic')
    expect(result.acceptanceEvaluated).toBe(false)
    expect(result.grainEvidence).toBeUndefined()
    expect(result.residualEnergy.synthesized).toBeUndefined()
    expect(result.scores.map(row => row.comparison)).toEqual(['displayed-vs-original', 'displayed-vs-denoised-reference', 'denoised-vs-denoised'])
    expect(score.mock.calls[2].slice(12)).toEqual([[], GRAIN_REMOVAL_FILTER])
    expect(inspect.mock.calls.map(args => args[4])).toEqual([undefined, GRAIN_REMOVAL_FILTER, undefined, GRAIN_REMOVAL_FILTER])
    expect(run).toHaveBeenCalledTimes(2)
    const lowResolution = { ...video, width: 640, height: 480 }
    inspect.mockResolvedValue(lowResolution)
    const low = await service.compareGrainVmaf('ffmpeg', 'source.mkv', 'hevc.mkv', directory, 0, undefined, false)
    expect(low.metricBasis.qualityContract).toBe('uncalibrated')
    expect(low.acceptanceEvaluated).toBe(false)
    expect(low.scorer).toMatchObject({ model: 'vmaf_v1.0.16_3d0h', preprocessing: 'format=yuv420p10le' })
    inspect.mockReset().mockResolvedValueOnce(video).mockResolvedValueOnce(video).mockResolvedValueOnce(video)
      .mockResolvedValueOnce({ ...video, timestamps: [0, 0.75] })
    score.mockClear()
    await expect(service.compareGrainVmaf('ffmpeg', 'source.mkv', 'hevc.mkv', directory, 0, undefined, false))
      .rejects.toThrow('frame timing')
    expect(score).not.toHaveBeenCalled()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('pools disjoint grain windows by frame count and retains the worst window percentile', async () => {
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, { run: async () => '' })
  const result = (frames: number, vmafMean: number, vmafP5: number) => ({
    evidenceKind: 'grain-vmaf-diagnostic', model: 'vmaf_v1.0.16_3d0h', frames,
    scores: [{ comparison: 'denoised-vs-denoised', vmafMean, vmafP5, cambiMean: 1 }],
  }) as Awaited<ReturnType<typeof service.compareGrainVmaf>>
  const measure = vi.spyOn(service, 'compareGrainVmaf')
    .mockResolvedValueOnce(result(2, 90, 80)).mockResolvedValueOnce(result(4, 99, 98))
  const report = await service.assessGrainWindows('ffmpeg', 'source.mkv', 'output.mkv', 'scratch', 10000, undefined, false, [.2, .8])
  expect(report).toMatchObject({ frames: 6, sampleCount: 2, windowCoverage: 'disjoint-samples', acceptanceEvaluated: false })
  expect(report.scores).toEqual([{ comparison: 'denoised-vs-denoised', vmafMean: 96, worstWindowVmafP5: 80, cambiMean: 1 }])
  expect(measure.mock.calls.map(args => [args[4], args[7]])).toEqual([[1.5, 1], [7.5, 1]])
  measure.mockClear()
  await expect(service.assessGrainWindows('ffmpeg', 'source.mkv', 'output.mkv', 'scratch', 10000, undefined, false, [.2, .2])).rejects.toThrow('overlap')
  expect(measure).not.toHaveBeenCalled()
  measure.mockResolvedValueOnce(result(4, 99, 98))
  const short = await service.assessGrainWindows('ffmpeg', 'source.mkv', 'output.mkv', 'scratch', 1500, undefined, false, [.2, .2])
  expect(short.windowCoverage).toBe('full-short-clip')
  expect(measure.mock.calls[0].slice(4)).toEqual([0, undefined, false, 1.5])
})

it('uses one score aggregation rule for full, partial and diagnostic frame evidence', async () => {
  const { summarizeFrameScores } = await import('@main/services/MeasuredOptimizationService')
  const scores = [100, 80, 90, 98]
  expect(summarizeFrameScores(scores, [0, 2, 4, 6])).toEqual({ vmafMean: 92, vmafP5: 80, cambiMean: 3 })
  expect(scores).toEqual([100, 80, 90, 98])
  for (const [vmaf, cambi] of [[[], []], [[90], []], [[101], [0]], [[90], [-1]], [[NaN], [0]]]) {
    expect(() => summarizeFrameScores(vmaf, cambi)).toThrow('outside the model range')
  }
})

it('distinguishes observed AV1 synthesis from no observed pixel change and rejects incomplete evidence', () => {
  const video = { frames: 2, timestamps: [0, .5], timestampPrecisionSeconds: .001, durationSeconds: 1,
    width: 1920, height: 1080, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709',
    colorTransfer: 'bt709', colorPrimaries: 'bt709' }
  const displayed = { ...video, grainObservation: { frameChecksums: ['AABBCCDD', '11223344'], observedAv1GrainSideDataRecords: 0 } }
  const base = { ...video, grainObservation: { frameChecksums: ['AABBCCDD', '44332211'], observedAv1GrainSideDataRecords: 2 } }
  expect(compareAv1DecodedGrain(displayed, base)).toEqual({ frames: 2, observedAv1GrainSideDataRecords: 2, differingDecodedFrameChecksums: 1 })
  expect(compareAv1DecodedGrain(displayed, displayed)).toEqual({ frames: 2, observedAv1GrainSideDataRecords: 0, differingDecodedFrameChecksums: 0 })
  expect(() => compareAv1DecodedGrain(displayed, { ...base, timestamps: [0, .75] })).toThrow('frame timing')
  expect(() => compareAv1DecodedGrain(displayed, video)).toThrow('complete decoded-frame evidence')
})


it('verifies actual output against the approved finalist on matched scenes without a calibration threshold', async () => {
  const error = vi.fn()
  const log = { debug: vi.fn(), info: vi.fn(), error }
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg', log }, { run: async () => '' })
  const basis = { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100, qualityContract: 'uncalibrated', colorEvidence: 'embedded', rangeEvidence: 'embedded' } as const
  const plan = { independent: true, overlaps: [], positions: [.25,.65,.75],
    windows: [{startSeconds:249.5,durationSeconds:1},{startSeconds:649.5,durationSeconds:1},{startSeconds:749.5,durationSeconds:1}] }
  const approvedWindow = { ...plan.windows[0], frames: 24, vmafMean: 90, vmafP5: 85, cambiMean: 2 }
  const measurement = { encoder:'x265',preset:'medium',quality:22,outputBytes:100,sampledDurationSeconds:3,
    vmafMean:90,vmafP5:85,cambiMean:2,metricBasis:basis,qualityWindows:[approvedWindow] }
  const request = { sourcePath:'source.mkv', outputPath:'output.mkv', outputDirectory:'unused',
    durationMs:1000000,qualityProfile:'balanced' as const,approvedFinalist:{plan,measurement} }
  const score = { evidenceKind:'completed-output-assessment' as const,metricBasis:basis,referenceFilter:undefined,
    vmafMean:91,vmafP5:86,cambiMean:1,sampleCount:3,frameCount:72,windows:[],
    measurementFingerprint:'fixture',acceptanceEvaluated:false as const,publicationQualified:false as const,windowCoverage:'disjoint-samples' as const }
  const assess = vi.spyOn(service,'assessOutputQuality').mockResolvedValue(score)
  await expect(service.verifyOutputQuality(request)).resolves.toMatchObject({comparison:'no-observed-regression-on-matched-finalist-windows'})
  expect(assess.mock.calls[0][0].samplePositions).toEqual(plan.positions)
  expect(assess.mock.calls[0][1]).toBe(1)
  assess.mockClear()
  const outputWindow = { ...approvedWindow, vmafMean: 89.5, vmafP5: 86, cambiMean: 2.25 }
  const unmatchedWindow = { ...outputWindow, startSeconds: plan.windows[1].startSeconds }
  assess.mockResolvedValue({ ...score, ...outputWindow, windows: [outputWindow, unmatchedWindow] })
  const measuredFailure = service.verifyOutputQuality(request)
  await expect(measuredFailure).rejects.toBeInstanceOf(FullOutputQualityRegressionError)
  await expect(measuredFailure).rejects.toThrow(/regresses against approved finalist.*VMAF mean, CAMBI mean/)
  expect(assess).toHaveBeenCalledTimes(1)
  expect(error).toHaveBeenLastCalledWith('[MeasuredOptimization]', 'Matched finalist quality rejected', expect.objectContaining({
    failures: ['VMAF mean', 'CAMBI mean'],
    delta: { vmafMean: -0.5, vmafP5: 1, cambiMean: 0.25 },
    windows: [
      { output: outputWindow, approved: approvedWindow, delta: { vmafMean: -0.5, vmafP5: 1, cambiMean: 0.25 } },
      { output: unmatchedWindow },
    ],
  }))

  assess.mockResolvedValue({ ...score, vmafP5: 84, windows: [{ ...approvedWindow, frames: 23, vmafP5: 84 }] })
  await expect(service.verifyOutputQuality(request)).rejects.toThrow(/regresses against approved finalist.*VMAF P5/)
  expect(error).toHaveBeenLastCalledWith('[MeasuredOptimization]', 'Matched finalist quality rejected', expect.objectContaining({
    failures: ['VMAF P5'],
    windows: [{ output: { ...approvedWindow, frames: 23, vmafP5: 84 }, approved: approvedWindow }],
  }))

  const grainDiagnostics = plan.windows.map((_, sampleIndex) => ({
    sampleIndex, source: { status: 'measured' as const, sourceRemoved: { frames: 24, bitDepth: 8 as const, normalizedRms: { y: .01, u: .01, v: .01 } } },
    structural: { frames: 24, vmafMean: 95, vmafP5: 94, cambiMean: 1 }, acceptanceEvaluated: false as const,
  }))
  const grainRequest = { ...request, approvedFinalist: { plan, measurement: { ...measurement, grainDiagnostics } } }
  assess.mockResolvedValue({ ...score, structuralWindows: grainDiagnostics.map(window => ({ ...window.structural, vmafP5: 93 })) })
  await expect(service.verifyOutputQuality(grainRequest)).rejects.toThrow('matched symmetric denoised VMAF')
  expect(assess).toHaveBeenLastCalledWith(expect.objectContaining({ samplePositions: plan.positions }), 1, true)
  assess.mockResolvedValue(score)
  await expect(service.verifyOutputQuality(grainRequest)).rejects.toThrow('Missing matched structural quality evidence')

  assess.mockResolvedValue({ ...score, metricBasis: { ...basis, qualityContract: 'calibrated' } })
  const contractFailure = service.verifyOutputQuality(request)
  await expect(contractFailure).rejects.not.toBeInstanceOf(FullOutputQualityRegressionError)
  await expect(contractFailure).rejects.toThrow('scoring contract mismatch')
})
