import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { candidateEncodingKey } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'
import { optimStreamReportBinding, calibrateLocalVmaf, compareOptimStreamReplay, replayEconomicStopping, replaySeededSearch, compareSeededSearchPolicies, compareSameFamilyCatalogue, measureLocalFolder, measureLocalVideo, compareLocalSolvers, measureSyntheticCatalogue } from './optimization-measure-synthetic.mjs'
import { benchmarkPrefixScoring } from './optimization-screening-benchmark.mjs'
import { compareExternalOutputs } from './optimstream-external-comparison.mjs'
import { buildAliases } from '../buildAliases.mts'

const root = path.resolve(import.meta.dirname, '..')
const codec = z.enum(['hevc', 'av1'])
const protocolVersion = 1
const absoluteLocalPath = z.string().refine(value => path.isAbsolute(value), 'Expected an absolute path')
const optimizeRequest = z.strictObject({
  protocolVersion: z.literal(protocolVersion),
  sourcePath: absoluteLocalPath,
  expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  outputPath: absoluteLocalPath.optional(),
  targetCodec: codec.optional(),
  qualityProfile: z.enum(['transparent', 'balanced', 'maximum_savings']).optional(),
  grainPolicy: z.enum(['preserve', 'remove']).optional(),
  outputContainer: z.enum(['mkv', 'mp4']).optional(),
  videoRateCeiling: z.number().finite().positive().optional(),
  ffmpegPath: absoluteLocalPath.optional(),
  ffprobePath: absoluteLocalPath.optional(),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
}).superRefine((request, ctx) => {
  if (Boolean(request.ffmpegPath) !== Boolean(request.ffprobePath))
    ctx.addIssue({ code: 'custom', message: 'FFmpeg and FFprobe paths must be supplied together' })
  if (request.outputPath && request.videoRateCeiling !== undefined)
    ctx.addIssue({ code: 'custom', message: 'A video-rate ceiling is a measurement-only constraint' })
  if (request.outputPath && request.outputContainer && path.extname(request.outputPath).toLowerCase() !== '.' + request.outputContainer)
    ctx.addIssue({ code: 'custom', message: 'Output container differs from output path extension' })
})
const capabilitySnapshot = z.strictObject({
  gpus: z.array(z.strictObject({ id: z.string().min(1), vendor: z.enum(['NVIDIA', 'Intel', 'AMD', 'Apple', 'Unknown']) })).max(8),
  deviceEncoders: z.record(z.string(), z.array(z.string().min(1)).max(16)),
})
const candidate = z.strictObject({
  encoder: z.string().min(1), gpuId: z.string().min(1).optional(), preset: z.string().min(1), quality: z.number().int(),
  outputBytes: z.number().int().positive(), sampledDurationSeconds: z.number().positive(),
  encodingDurationMs: z.number().nonnegative().optional(),
  vmafMean: z.number().min(0).max(100), vmafP5: z.number().min(0).max(100), cambiMean: z.number().nonnegative(),
  sampleResponseFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  incompleteMeasurement: z.boolean(), playbackBlockers: z.array(z.string()),
  qualityRejectedReason: z.string().min(1).optional(),
})
const inputSchema = z.strictObject({
  evidenceKind: z.enum(['synthetic-fixture', 'recorded-evidence']),
  measurementVersion: z.number().int(), searchVersion: z.number().int(),
  scopeKey: z.string().min(1), measuredAt: z.iso.datetime(),
  targetCodec: codec, qualityProfile: z.enum(['transparent', 'balanced', 'maximum_savings']),
  maximumOutputBytesPerSecond: z.number().positive(),
  currentRateLimits: z.record(z.string(), z.number().positive()).optional(),
  hardwareDevices: z.array(z.strictObject({ encoder: z.string().min(1), gpuId: z.string().min(1) })).min(1).max(8).optional(),
  capabilitySnapshot: capabilitySnapshot.optional(),
  measurements: z.array(candidate).min(1).max(256),
  calibrationEvidence: z.array(z.strictObject({
    scopeKey: z.string().min(1), sourceCodec: z.string().min(1), targetCodec: codec,
    role: z.enum(['calibration', 'holdout']), mediaItemId: z.number().int().positive(),
    measuredCandidate: candidate, preflightValidated: z.boolean(),
    maximumOutputBytesPerSecond: z.number().positive(), rateLimit: z.number().positive().optional(),
  })).max(512),
})

export async function withPolicy(run, measure = false, localFile = null, replayEngine = false) {
  if ((measure || localFile) && process.platform === 'win32') {
    const { ensureOptimStreamWindowsAffinity } = await import('../src/main/services/transcoding/FfmpegCpuBudget.ts')
    await ensureOptimStreamWindowsAffinity()
  }
  const vite = await createServer({
    root, configFile: false, resolve: { alias: buildAliases },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  try {
    let capabilitySnapshot, capabilityQueries = 0, capabilityRechecks = 0
    const capability = localFile ? await vite.ssrLoadModule('/src/main/services/transcoding/EncoderCapabilityService.ts') : null
    const store = localFile ? await vite.ssrLoadModule('/src/main/services/transcoding/EncoderCapabilitySnapshotStore.ts') : null
    const evidence = localFile ? await vite.ssrLoadModule('/src/main/services/transcoding/OptimStreamObservationStore.ts') : null
    const profileDirectory = store?.standaloneTotalityDataDirectory()
    const snapshots = store && !localFile.software && !localFile.experiment ? store.createEncoderCapabilitySnapshotStore(profileDirectory) : null
    const suffix = process.platform === 'win32' ? '.exe' : ''
    const bundledFFmpeg = profileDirectory ? path.join(profileDirectory, 'ffprobe', 'ffmpeg' + suffix) : null
    const bundledFFprobe = profileDirectory ? path.join(profileDirectory, 'ffprobe', 'ffprobe' + suffix) : null
    const hasBundledFfmpeg = Boolean(bundledFFmpeg && existsSync(bundledFFmpeg))
    const hasBundledFfprobe = Boolean(bundledFFprobe && existsSync(bundledFFprobe))
    if (!localFile?.ffmpegPath && hasBundledFfmpeg !== hasBundledFfprobe) throw new Error('Incomplete bundled media tools: FFmpeg and FFprobe must be installed together')
    const useBundled = !localFile?.ffmpegPath && hasBundledFfmpeg && hasBundledFfprobe
    const capabilityDiagnostics = []
    const ffmpeg = localFile?.ffmpegPath ?? (useBundled ? bundledFFmpeg : 'ffmpeg')
    const ffprobe = localFile?.ffprobePath ?? (useBundled ? bundledFFprobe : 'ffprobe')
    const probe = capability ? new capability.EncoderCapabilityService({
      getFFmpegPath: () => ffmpeg, isFFmpegAvailable: async () => true, softwareOnly: localFile.software,
      log: (level, category, message) => {
        if (level !== 'warn' && level !== 'error') {
          localFile.trace?.({ event: 'capability-progress', level, category, message })
          return
        }
        const diagnostic = { level, category, message }
        capabilityDiagnostics.push(diagnostic)
        if (localFile.trace) localFile.trace({ event: 'capability-diagnostic', ...diagnostic })
        else process.stderr.write('OptimStream capability ' + level + ': ' + message + '\n')
      },
      storage: snapshots ? {
        get: key => key === store.ENCODER_CAPABILITY_SNAPSHOT_KEY ? snapshots.read() : Promise.resolve(undefined),
        set: async (key, value) => { if (key === store.ENCODER_CAPABILITY_SNAPSHOT_KEY) await snapshots.write(value) },
      } : undefined,
    }) : null
    const capabilities = () => capabilitySnapshot ??= (async () => {
      capabilityQueries++
      const snapshot = await probe.getCapabilities({ refresh: localFile.refreshCapabilities })
      return { snapshot, fingerprint: probe.getCapabilitySnapshotFingerprint(snapshot) }
    })()
    const measurementExperiment = localFile?.experiment
      ? localFile.experiment.sampling === 'equal-gap'
        ? { tuningWindowPlanner: new (await vite.ssrLoadModule('/src/main/services/transcoding/MeasuredSamplePlan.ts')).EqualGapTuningWindowPlanner() }
        : {}
      : undefined
    const solver = await vite.ssrLoadModule('/src/main/services/OptimizationSolver.ts')
    return await run(await vite.ssrLoadModule('/src/main/services/MeasuredOptimizationPolicy.ts'), measure
      ? await vite.ssrLoadModule('/src/main/services/MeasuredOptimizationService.ts') : undefined,
      await vite.ssrLoadModule('/src/main/services/transcoding/OptimizationEncoderPolicy.ts'), localFile ? {
        solver, engine: await vite.ssrLoadModule('/src/main/services/OptimizationEngine.ts'),
        grain: await vite.ssrLoadModule('/src/main/services/transcoding/GrainPolicy.ts'),
        noise: localFile.noiseDiagnostics ? await vite.ssrLoadModule('/src/main/services/SourceNoiseDetector.ts') : undefined,
        parser: await vite.ssrLoadModule('/src/main/services/utils/ffprobeParser.ts'),
        packetScanner: await vite.ssrLoadModule('/src/main/services/utils/ffprobePacketScanner.ts'),
        codec: await vite.ssrLoadModule('/src/main/services/transcoding/OptimizationCodecPolicy.ts'),
        command: await vite.ssrLoadModule('/src/main/services/transcoding/TranscodeCommandFactory.ts'),
        fullFileEncoder: new (await vite.ssrLoadModule('/src/main/services/transcoding/FullFileEncoder.ts')).FfmpegFullFileEncoder(),
        verify: await vite.ssrLoadModule('/src/main/services/transcoding/VerifyPlannedStreams.ts'),
        eligibility: await vite.ssrLoadModule('/src/main/services/transcoding/OptimizationEncoderPolicy.ts'),
        registry: await vite.ssrLoadModule('/src/main/services/TranscodingCapabilities.ts'),
        config: (await vite.ssrLoadModule('/src/main/config/index.ts')).APP_CONFIG,
        options: localFile, ffmpeg, ffprobe, capabilities, capabilityQueries: () => capabilityQueries,
        measurementExperiment,
        equalGapPlanner: localFile.compareSolvers ? new (await vite.ssrLoadModule('/src/main/services/transcoding/MeasuredSamplePlan.ts')).EqualGapTuningWindowPlanner() : undefined,
        toolSource: localFile.ffmpegPath ? 'explicit' : useBundled ? 'bundled' : 'path', capabilityDiagnostics,
        observationStore: evidence.createCanonicalOptimStreamObservationStore(profileDirectory),
        optimStreamWarmSource: evidence.optimStreamWarmSource,
        recheckCapabilities: async () => {
          capabilityRechecks++
          return probe.getCapabilitySnapshotFingerprint(await probe.getCapabilities({ verifyEnvironment: true }))
        },
        capabilityRechecks: () => capabilityRechecks,
      } : undefined, solver, replayEngine ? await vite.ssrLoadModule('/src/main/services/OptimizationEngine.ts') : undefined)
  } finally {
    await vite.close()
  }
}

function hardwareFixture(policy) {
  const hardware = { encoder: 'nvenc_h265', gpuId: 'synthetic-hardware' }
  const scopeKey = 'synthetic-h264-to-hevc'
  const maximumOutputBytesPerSecond = 1000
  const point = (quality, vmafMean, vmafP5) => ({
    ...hardware, preset: 'p6', quality, vmafMean, vmafP5, cambiMean: 2,
    outputBytes: 30000 - quality * 450, sampledDurationSeconds: 30,
    encodingDurationMs: 2500 - quality * 10, incompleteMeasurement: false, playbackBlockers: [],
  })
  const measurements = [point(1, 99, 98), point(18, 98, 97), point(24, 96, 94), point(25, 94, 91), point(27, 92, 89), point(30, 90, 87)]
  return {
    evidenceKind: 'synthetic-fixture', measurementVersion: policy.MEASUREMENT_VERSION, searchVersion: policy.OPTIMIZATION_SEARCH_VERSION,
    scopeKey, measuredAt: '2026-12-03T00:00:00Z', targetCodec: 'hevc', qualityProfile: 'transparent',
    maximumOutputBytesPerSecond, hardwareDevices: [hardware], measurements,
    calibrationEvidence: [1, 2, 3].map(mediaItemId => ({
      scopeKey, sourceCodec: 'h264', targetCodec: 'hevc', mediaItemId, role: mediaItemId === 3 ? 'holdout' : 'calibration',
      measuredCandidate: point(24, 96, 94), preflightValidated: true, maximumOutputBytesPerSecond,
    })),
  }
}

function replayWithPolicy(policy, encoderPolicy, raw) {
  const input = inputSchema.parse(raw)
  if (input.measurementVersion !== policy.MEASUREMENT_VERSION || input.searchVersion !== policy.OPTIMIZATION_SEARCH_VERSION) {
    throw new Error('Evidence versions do not match the current measurement and search policy')
  }
  const { targetCodec, qualityProfile, maximumOutputBytesPerSecond, hardwareDevices } = input
  const snapshot = input.capabilitySnapshot
  if (Boolean(snapshot) === Boolean(hardwareDevices)) throw new Error('Supply exactly one capability snapshot or legacy hardware device list')
  if (snapshot && new Set(snapshot.gpus.map(gpu => gpu.id)).size !== snapshot.gpus.length) throw new Error('Duplicate capability GPU identity')
  if (snapshot?.gpus.some(gpu => gpu.id === 'software')) throw new Error('Reserved capability GPU identity')
  const devices = snapshot ? encoderPolicy.verifiedOptimizationDevices(targetCodec, snapshot) : hardwareDevices
  if (!devices.length) throw new Error('No registered, verified encoders for the target codec')
  const measurements = new Map(input.measurements.map(row => [policy.candidateEncodingKey(row), row]))
  if (measurements.size !== input.measurements.length) throw new Error('Duplicate measurement candidate identity')
  if (new Set(devices.map(policy.candidateDeviceKey)).size !== devices.length) throw new Error('Duplicate hardware device identity')
  const rateLimits = input.currentRateLimits ?? {}
  const entries = policy.scopedCalibrationEntries(policy.buildValidatedCalibrationEntries(input.calibrationEvidence, input.measuredAt), input.scopeKey, rateLimits)

  function run(entriesForArm) {
    const prior = { entries: entriesForArm, targetCodec, maximumOutputBytesPerSecond }
    const options = { ...prior, profile: qualityProfile }
    // The optional snapshot includes software as well as all verified hardware.
    // Use the canonical automatic domain per device; priors cannot delete a device.
    const ladder = snapshot ? devices.flatMap(device => device.gpuId === undefined
      ? policy.buildCandidateLadder(targetCodec, 'automatic', device.encoder, undefined, options)
      : policy.buildCandidateLadder(targetCodec, 'automatic', undefined, [device], options))
      : policy.buildCandidateLadder(targetCodec, 'automatic', undefined, devices, options)
    const groups = Map.groupBy(ladder, policy.candidateFamilyKey)
    const budget = groups.size * policy.MAX_MEASURED_CANDIDATES_PER_PRESET
    const measured = []
    const seededFamilies = new Set()
    const report = missing => ({
      ...(snapshot ? { sampledFamilies: seededFamilies.size, eligibleFamilies: groups.size } : {}),
      budget,
      sequence: measured.map(({ encoder, gpuId, preset, quality }) => ({ encoder, gpuId, preset, quality })),
      evidenceEncodingMs: measured.every(point => point.encodingDurationMs !== undefined)
        ? measured.reduce((sum, point) => sum + point.encodingDurationMs, 0) : null,
      ...(missing ? { decision: 'missing-replay-evidence', missing } : {}),
    })
    while (measured.length < budget) {
      // Explore every eligible family (including software) once before refining.
      // Candidate proposals within each family always come from the real search.
      const unseeded = snapshot && [...groups].find(([key]) => !seededFamilies.has(key))?.[1]
      const next = policy.nextCandidateSearch(unseeded || ladder, measured, qualityProfile, policy.MAX_MEASURED_CANDIDATES_PER_PRESET, prior)
      if (!next.length) break
      for (const proposal of next) {
        const observation = measurements.get(policy.candidateEncodingKey(proposal))
        if (!observation) return report(proposal)
        measured.push(observation)
        seededFamilies.add(policy.candidateFamilyKey(observation))
      }
    }
    try {
      const chosen = policy.selectMeasuredCandidate(qualityProfile, measured, maximumOutputBytesPerSecond)
      const fullyTimed = measured.every(row => row.encodingDurationMs !== undefined)
      return {
        ...report(), decision: 'qualified-in-replay', selected: chosen,
        ...(snapshot ? {
          // Unknown encoding work cannot yield a complete time-aware frontier.
          measuredFrontier: fullyTimed ? policy.getNonDominatedMeasuredCandidates(qualityProfile, measured, maximumOutputBytesPerSecond) : null,
          frontierWorkScope: 'observed sample encoding duration only; not full search overhead',
          nominalQualityScope: 'ordered only within encoder, device, preset and fixed rate-control scope; not a work estimate',
        } : {}),
      }
    } catch (error) {
      if (!(error instanceof policy.MeasuredQualityError)) throw error
      return { ...report(), decision: error.decisionStatus }
    }
  }

  const baseline = run([])
  const calibrated = run(entries)
  const complete = !baseline.missing && !calibrated.missing
  return {
    evidenceKind: input.evidenceKind, policy: { measurementVersion: policy.MEASUREMENT_VERSION, searchVersion: policy.OPTIMIZATION_SEARCH_VERSION },
    mode: snapshot ? 'all-eligible-encoders-replay' : 'automatic-hardware-policy-replay', targetCodec, qualityProfile,
    ...(snapshot ? { eligibleDevices: devices } : {}),
    calibrationPriors: entries.length, runtimeMeasured: false, baseline, calibrated,
    comparison: complete ? {
      candidateCountChange: calibrated.sequence.length - baseline.sequence.length,
      sameSelectedCandidate: baseline.selected && calibrated.selected
        ? policy.candidateEncodingKey(baseline.selected) === policy.candidateEncodingKey(calibrated.selected) : null,
    } : null,
  }
}

export function replayOptimizationEvidence(input) {
  return withPolicy((policy, _, encoderPolicy) => replayWithPolicy(policy, encoderPolicy, input))
}

export function replayOptimizationFixture() {
  return withPolicy((policy, _, encoderPolicy) => replayWithPolicy(policy, encoderPolicy, hardwareFixture(policy)))
}

const replayQualityProfile = z.enum(['balanced', 'transparent', 'maximum_savings'])
const replayPoint = candidate.pick({ encoder: true, gpuId: true, preset: true, quality: true }).extend({ quality: z.number() })
const replayCoordinate = replayPoint.extend({ measuredRateControlMode: z.literal('nvenc-hevc-constqp').optional(),
    measuredBitDepth: z.union([z.literal(8), z.literal(10)]).optional(), measuredEncoderControl: z.string().optional() })
const grainSourceFields = { signalledFrames: z.number().int().nonnegative().optional(), nativeNoise: z.unknown().optional() }
const grainFrameCount = z.number().int().positive()
const grainVmaf = z.number().min(0).max(100)
const grainWindow = z.union([
  z.strictObject({ sampleIndex: z.number().int().nonnegative(), acceptanceEvaluated: z.literal(false),
    source: z.strictObject({ ...grainSourceFields, status: z.literal('unavailable'), reason: z.enum(['unsupported-filter', 'unsupported-reference-transform', 'unsupported-metric']) }) }),
  z.strictObject({ sampleIndex: z.number().int().nonnegative(), acceptanceEvaluated: z.literal(false),
    source: z.strictObject({ ...grainSourceFields, status: z.literal('measured'), sourceRemoved: z.strictObject({ frames: grainFrameCount,
      bitDepth: z.union([z.literal(8), z.literal(10)]), normalizedRms: z.strictObject({ y: z.number().nonnegative(), u: z.number().nonnegative(), v: z.number().nonnegative() }) }) }),
    structural: z.strictObject({ frames: grainFrameCount, vmafMean: grainVmaf, vmafP5: grainVmaf, cambiMean: z.number().nonnegative() }),
    synthesis: z.union([z.strictObject({ status: z.literal('measured'), frames: grainFrameCount, observedAv1GrainSideDataRecords: z.number().int().nonnegative(), differingDecodedFrameChecksums: z.number().int().nonnegative() }),
      z.strictObject({ status: z.literal('unavailable'), reason: z.literal('decoder-unavailable') })]).optional() }),
])
const replayBound = replayCoordinate.extend({ reason: z.literal('sampled-projection-proven-no-savings'),
  prefixOutputBytes: z.number().positive(), plannedSampleDurationSeconds: z.number().positive(),
  maximumSampleOutputBytesPerSecond: z.number().positive(), encodedWindows: z.number().int().positive(), scoredWindows: z.number().int().nonnegative(),
})
const replayCensored = replayBound.extend({ probeWallMs: z.number().nonnegative().optional() })
const replayRow = replayCoordinate.extend({
    grainDiagnostics: z.array(grainWindow).optional(),
    sourceSelfVmaf: grainVmaf.optional(), sourceCambiMean: z.number().nonnegative().optional(),
    outputBytes: z.number().positive(), sampledDurationSeconds: z.number().positive(), encodingDurationMs: z.number().nonnegative().optional(),
    vmafMean: z.number(), vmafP5: z.number(), cambiMean: z.number().nonnegative(),
    incompleteMeasurement: z.boolean().optional(), qualityRejectedReason: z.string().optional(),
    playbackBlockers: z.array(z.string()).optional(), probeWallMs: z.number().nonnegative().optional(),
    metricBasis: z.unknown().optional(), sampleResponseFingerprint: z.string().optional(),
  })
const replayBudget = z.strictObject({ probeLimit: z.number().int().min(1).max(2048), encodeBudgetMs: z.number().positive(),
  costBasis: z.enum(['encode', 'probe-wall']), solverKinds: z.array(z.string()).min(1).optional() })
const replayManifest = z.strictObject({ catalogue: z.array(replayCoordinate).min(1).max(2048),
    measurements: z.array(replayRow).max(2048), sizeLowerBounds: z.array(replayCensored).max(2048).optional(), qualityProfile: replayQualityProfile, maximumOutputBytesPerSecond: z.number().positive(),
    ...replayBudget.shape, costBasis: replayBudget.shape.costBasis.optional() })

export function replayOptimStreamBenchmark(input) {
  const data = replayManifest.parse(input)
  return withPolicy((policy, _, encoders, _modules, solver) => {
    const bases = data.measurements.map(row => row.metricBasis)
    if (bases.some(basis => basis !== undefined && !policy.isOptimizationMetricBasis(basis)) ||
        new Set(bases.map(basis => basis?.model ?? 'legacy')).size > 1) {
      throw new Error('OptimStream replay requires a single verified scoring scope')
    }
    if (new Set([...data.catalogue, ...data.measurements].map(row => row.measuredBitDepth)).size > 1 &&
        !(bases.length && bases.every(basis => basis?.domain === 'sdr' && basis.qualityContract === 'uncalibrated'))) {
      throw new Error('OptimStream replay requires one candidate-depth scoring scope; cross-depth evidence is not calibrated')
    }
    for (const point of [...data.catalogue, ...data.measurements, ...(data.sizeLowerBounds ?? [])]) if (point.measuredEncoderControl) {
      encoders.parseMeasuredEncoderControl(point.measuredEncoderControl, point.encoder)
    }
    return compareOptimStreamReplay(policy, { ...data, solverModule: solver })
  })
}

/** Replay a source-bound fixed capture, not the result of an adaptive search.
 * Missing coordinates remain in the oracle catalogue and are never imputed. */
export async function replayOptimStreamCapture(report, events, options) {
  const budget = replayBudget.parse(options)
  const starts = events.filter(event => event.event === 'search-start')
  if (starts.length !== 1 || optimStreamReportBinding(report, starts[0]) !== 'exact')
    throw new Error('Capture replay requires one source-bound search-start event')
  if (report.evidenceKind !== 'local-file-sample' || report.runtimeMeasured !== true ||
      report.executionMode !== 'isolated-search' || report.benchmarkCaptureMetric !== 'v1' ||
      !Array.isArray(report.benchmarkCapture) || !report.benchmarkCapture.length ||
      !Array.isArray(report.measurements) || (!report.measurements.length && !report.sampledSavingsRejections?.length))
    throw new Error('Capture replay requires isolated v1 fixed-catalogue measurement evidence')
  const catalogue = report.benchmarkCapture.map(point => replayCoordinate.strip().parse(point))
  const keys = new Set(catalogue.map(candidateEncodingKey))
  const observed = new Map(), censored = new Map(), attempted = new Set()
  for (const event of events.filter(event => event.event === 'probe-result' && event.phase === 'tuning')) {
    const rejections = event.savingsRejections ?? []
    if (!Array.isArray(event.scores) || !Array.isArray(rejections) || event.scores.length + rejections.length > 1)
      throw new Error('Expected isolated single-coordinate probe evidence')
    const key = candidateEncodingKey(event.point)
    if (!keys.has(key) || attempted.has(key)) throw new Error('Duplicate or mismatched capture trace coordinate')
    attempted.add(key)
    if (event.scores.length) {
      const row = replayRow.strip().parse({ ...event.scores[0], probeWallMs: event.probeWallMs })
      if (candidateEncodingKey(row) !== key) throw new Error('Duplicate or mismatched capture trace coordinate')
      observed.set(key, row)
    } else if (rejections.length) {
      const bound = replayBound.strip().parse(rejections[0])
      if (candidateEncodingKey(bound) !== key) throw new Error('Duplicate or mismatched capture trace coordinate')
      censored.set(key, { bound, probeWallMs: event.probeWallMs })
    }
  }
  const compactTrace = events.some(event => event.traceSchema === 2)
  const compactCandidate = value => {
    const { samplePaths: _samplePaths, finalistValidation: _finalistValidation,
      grainDiagnostics: _grainDiagnostics, ...compact } = value
    return compact
  }
  const measurements = report.measurements.map(raw => {
    const row = replayRow.strip().parse(raw)
    const traceRow = observed.get(candidateEncodingKey(row))
    if (!traceRow || !isDeepStrictEqual(compactTrace ? compactCandidate(row) : row, traceRow))
      throw new Error('Capture report measurements disagree with trace')
    return row
  })
  if (observed.size !== measurements.length) throw new Error('Capture trace contains unreported measurements')
  const sizeLowerBounds = (report.sampledSavingsRejections ?? []).map(raw => {
    const bound = replayBound.strip().parse(raw)
    const receipt = censored.get(candidateEncodingKey(bound))
    if (!receipt || !isDeepStrictEqual(bound, receipt.bound)) throw new Error('Capture report size rejections disagree with trace')
    return { ...bound, probeWallMs: receipt.probeWallMs }
  })
  if (censored.size !== sizeLowerBounds.length) throw new Error('Capture trace contains unreported size rejections')
  const result = await replayOptimStreamBenchmark({ ...budget, catalogue, measurements, sizeLowerBounds,
    qualityProfile: report.qualityProfile, maximumOutputBytesPerSecond: report.maximumOutputBytesPerSecond })
  return { ...result, evidenceKind: 'recorded-fixed-capture-replay', sourceBinding: 'exact',
    sourceIdentity: report.sourceIdentity, measurementScope: report.measurementScope,
    measurementVersion: report.measurementVersion, recordedSearchVersion: report.searchVersion,
    replayComplete: Object.values(result.strategies).every(run => !['missing-measurement', 'missing-probe-wall-time',
      'missing-encode-time', 'out-of-catalogue-or-repeat'].includes(run.stop)) }
}

export function replayOptimStreamSeed(events, lookaheadRefinement) {
  return withPolicy((policy, _measurement, _encoderPolicy, _modules, _solver, engine) =>
    replaySeededSearch(policy, engine, events, lookaheadRefinement), false, null, true)
}

export function compareOptimStreamSeedPolicies(events, refinement) {
  return withPolicy((policy, _measurement, _encoderPolicy, _modules, _solver, engine) =>
    compareSeededSearchPolicies(policy, engine, events, refinement), false, null, true)
}

export function replayOptimStreamStopping(report, events) {
  return withPolicy(policy => replayEconomicStopping(policy, report, events))
}

export function replaySingleFamilyBenchmark({ observations, mode = 'software', targetCodec = 'hevc', encoder, preset, qualityProfile, maximumOutputBytesPerSecond, dense = false }) {
  return withPolicy(policy => {
    const anchors = policy.buildCandidateLadder(targetCodec, mode, encoder).filter(point => point.preset === preset)
    const low = Math.min(...anchors.map(point => point.quality)), high = Math.max(...anchors.map(point => point.quality))
    const catalogue = dense && anchors.length
      ? Array.from({ length: high - low + 1 }, (_, offset) => ({ ...anchors[0], quality: low + offset }))
      : anchors
    return compareSameFamilyCatalogue(policy, { catalogue, measurements: observations, qualityProfile, maximumOutputBytesPerSecond })
  })
}

async function readEvidence(filePath) {
  const maximumBytes = 1024 * 1024
  if (filePath !== '-') {
    const file = await stat(filePath)
    if (!file.isFile() || file.size > maximumBytes) throw new Error('Evidence must be a regular JSON file of at most 1 MiB')
    const bytes = await readFile(filePath)
    if (bytes.length > maximumBytes) throw new Error('Evidence exceeds 1 MiB')
    return JSON.parse(bytes.toString('utf8'))
  }
  const chunks = []
  let totalBytes = 0
  for await (const chunk of process.stdin) {
    totalBytes += chunk.length
    if (totalBytes > maximumBytes) throw new Error('Evidence exceeds 1 MiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--version') {
    console.log(JSON.stringify({ name: 'OptimStream', protocolVersion }))
    return
  }
  if (args.length === 2 && args[0] === '--request') {
    const request = optimizeRequest.parse(await readEvidence(args[1]))
    if (process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION === '1' || process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION)
      throw new Error('Production requests cannot run in experimental calibration mode')
    const { sourcePath, outputPath, protocolVersion: version, ...options } = request
    options.expectedSourceSha256 = options.expectedSourceSha256?.toLowerCase()
    const report = await withPolicy((policy, measurement, _, modules) => measureLocalVideo(policy, measurement, modules, sourcePath),
      true, { ...options, encodeTo: outputPath })
    console.log(JSON.stringify({ protocolVersion: version, report }))
    process.exitCode = optimizationResultExitCode(report)
    return
  }
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/optimization-replay.mjs --version | --request <json-file|-> | --fixture | --fixture-input | --measure-synthetic | --measure-mixed | --benchmark-prefix | --calibrate-vmaf|--calibrate-vmaf-hdr <reference> <encoded> [start-seconds] | --assess-grain <reference> <encoded> [start-seconds|auto] | --assess-hdr-grain-removal <reference> <encoded> [start-seconds] | --assess-output <reference> <encoded> [preserve|remove] | --measure-file <absolute-path> [--expected-source-sha256 HEX] [--timeout-seconds N] [--trace-search] [--replay-seed-only] [--experiment <manifest.json>] [--compare-solvers [--comparison-checkpoint <new-absolute-jsonl>]] [--noise-diagnostics] [--libaom-noise-model <absolute-executable>] [--grain-policy preserve|remove] [--diagnose-qsv <manifest.json> | --benchmark-capture <plan.json> | --encode-to <new-absolute-output> [--encode-timeout-seconds N] [--verification-timeout-seconds N]] | --measure-folder <absolute-path> [--timeout-seconds N] [--trace-search] [--noise-diagnostics] [--libaom-noise-model <absolute-executable>] [--grain-policy preserve|remove] [--parallel-devices] [--file-limit N] [--throughput-capture <plan.json>] | --capabilities [--refresh-capabilities] | --benchmark-os-replay <json-file|-> | --replay-capture <report.json> <trace.jsonl> <budget.json> | --compare-external-outputs <manifest.json> | --replay-search <trace.jsonl> [--lookahead-refinement <options.json>] | --compare-search <trace.jsonl> <options.json> | --replay-stopping <report.json> <trace.jsonl> | --evidence <json-file|->')
    return
  }
  if (args.length === 1 && args[0] === '--fixture-input') {
    console.log(JSON.stringify(await withPolicy(hardwareFixture), null, 2))
    return
  }
  let result
  if (args.length === 1 && args[0] === '--fixture') result = await replayOptimizationFixture()
  else if (args.length === 1 && args[0] === '--measure-synthetic') result = await withPolicy((policy, measurement) => measureSyntheticCatalogue(policy, measurement), true)
  else if (args.length === 1 && args[0] === '--measure-mixed') result = await withPolicy((policy, measurement) => measureSyntheticCatalogue(policy, measurement, 'mixed'), true)
  else if (args.length === 1 && args[0] === '--benchmark-prefix') result = await withPolicy((policy, measurement) => benchmarkPrefixScoring(policy, measurement), true)
  else if (args.length === 2 && args[0] === '--compare-external-outputs') {
    const manifest = await readEvidence(args[1])
    result = await withPolicy((_, measurement, _encoderPolicy, modules) => compareExternalOutputs(measurement, modules, manifest), true, { software: true })
  }
  else if (args[0] === '--assess-output' && (args.length === 3 || args.length === 4 && ['preserve', 'remove'].includes(args[3]))) {
    result = await withPolicy((_, measurement, _encoderPolicy, modules) =>
      calibrateLocalVmaf(measurement, modules, args[1], args[2], 0, false, false, args[3] ?? 'preserve'), true, { software: true })
  }
  else if (args[0] === '--assess-hdr-grain-removal' && (args.length === 3 || args.length === 4)) {
    result = await withPolicy((_, measurement, _encoderPolicy, modules) =>
      calibrateLocalVmaf(measurement, modules, args[1], args[2], args[3] === undefined ? 0 : Number(args[3]), true, false, undefined, true), true, { software: true })
  }
  else if (['--calibrate-vmaf', '--calibrate-vmaf-hdr', '--assess-grain'].includes(args[0]) && (args.length === 3 || args.length === 4)) {
    result = await withPolicy((_, measurement, _encoderPolicy, modules) =>
      calibrateLocalVmaf(measurement, modules, args[1], args[2], args[0] === '--assess-grain' && args[3] === 'auto' ? 'auto' : args[3] === undefined ? 0 : Number(args[3]), args[0] === '--calibrate-vmaf-hdr', args[0] === '--assess-grain'), true, { software: true })
  }
  else if (args[0] === '--capabilities' && (args.length === 1 || args.length === 2 && args[1] === '--refresh-capabilities')) {
    result = await withPolicy(async (_policy, _measurement, _encoderPolicy, modules) => {
      const { snapshot, fingerprint } = await modules.capabilities()
      return { fingerprint, detectedAt: snapshot.detectedAt, deviceEncoders: snapshot.deviceEncoders }
    }, false, { refreshCapabilities: args.length === 2 })
  }
  else if (args.length >= 2 && (args[0] === '--measure-file' || args[0] === '--measure-folder')) {
    const options = {}
    for (let index = 2; index < args.length; index++) {
      if (args[0] === '--measure-file' && args[index] === '--experiment' && !options.experiment && args[index + 1]) {
        options.experiment = z.strictObject({ sampling: z.enum(['native', 'equal-gap']), workspace: z.enum(['auto', 'system']).optional() }).parse(await readEvidence(args[++index]))
      }
      else if (args[0] === '--measure-file' && args[index] === '--diagnose-qsv' && !options.qsvDiagnostic && args[index + 1]) {
        options.qsvDiagnostic = z.strictObject({
          point: z.strictObject({ encoder: z.enum(['qsv_h265', 'qsv_av1']), gpuId: z.string().min(1),
            preset: z.string().min(1), quality: z.number().finite(), measuredBitDepth: z.union([z.literal(8), z.literal(10)]).optional() }),
          startSeconds: z.number().finite().nonnegative(), durationSeconds: z.number().min(1).max(30),
        }).parse(await readEvidence(args[++index]))
      }
      else if (args[0] === '--measure-file' && args[index] === '--compare-solvers' && !options.compareSolvers) options.compareSolvers = true
      else if (args[0] === '--measure-file' && args[index] === '--comparison-checkpoint' &&
          !options.comparisonCheckpoint && args[index + 1] && !args[index + 1].startsWith('--')) options.comparisonCheckpoint = args[++index]
      else if (args[0] === '--measure-folder' && args[index] === '--parallel-devices' && !options.parallelDevices) options.parallelDevices = true
      else if (args[0] === '--measure-folder' && args[index] === '--file-limit' && options.fileLimit === undefined) {
        const value = args[++index]
        if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error('--file-limit requires a positive integer')
        options.fileLimit = Number(value)
      }
      else if (args[index] === '--noise-diagnostics' && !options.noiseDiagnostics) options.noiseDiagnostics = true
      else if (args[index] === '--libaom-noise-model' && !options.libaomNoiseModel && args[index + 1]) options.libaomNoiseModel = args[++index]
      else if (args[index] === '--grain-policy' && !options.grainPolicy && ['preserve', 'remove'].includes(args[index + 1])) options.grainPolicy = args[++index]
      else if (args[0] === '--measure-file' && args[index] === '--expected-source-sha256' && !options.expectedSourceSha256) {
        const value = args[++index]
        if (!/^[a-f0-9]{64}$/i.test(value ?? '')) throw new Error('--expected-source-sha256 requires a SHA-256 hex digest')
        options.expectedSourceSha256 = value.toLowerCase()
      }
      else if (args[0] === '--measure-file' && args[index] === '--replay-seed-only') options.replaySeedOnly = true
      else if (args[index] === '--trace-search' && !options.trace) options.trace = event => {
        process.stderr.write(JSON.stringify({ trace: 'optimstream', ...event }) + '\n')
      }
      else if (args[index] === '--sdr-v1-diagnostics') throw new Error('SDR VMAF v1 is now the standard scoring route; omit --sdr-v1-diagnostics')
      else if (['--timeout-seconds', '--encode-timeout-seconds', '--verification-timeout-seconds'].includes(args[index])) {
        const flag = args[index]
        const key = flag === '--timeout-seconds' ? 'timeoutSeconds' : flag === '--encode-timeout-seconds' ? 'encodeTimeoutSeconds' : 'verificationTimeoutSeconds'
        const value = args[++index]
        if (options[key] !== undefined) throw new Error('Repeated ' + flag)
        if (!/^\d+$/.test(value ?? '') || Number(value) < 1 || Number(value) > 86_400) throw new Error(flag + ' requires an integer between 1 and 86400')
        options[key] = Number(value)
      }
      else if (((args[0] === '--measure-file' && args[index] === '--benchmark-capture') || (args[0] === '--measure-folder' && args[index] === '--throughput-capture')) && args[index + 1]) {
        const point = z.strictObject({ encoder: z.string().min(1), preset: z.string().min(1), quality: z.number().finite(),
          gpuId: z.string().min(1).optional(), measuredRateControlMode: z.literal('nvenc-hevc-constqp').optional(), measuredBitDepth: z.union([z.literal(8), z.literal(10)]).optional(),
          measuredEncoderControl: z.string().min(1).optional() })
        if (options.capture) throw new Error('Specify one capture plan')
        if (args[index] === '--throughput-capture') options.throughputCapture = true
        options.capture = z.discriminatedUnion('metric', [
          z.strictObject({ metric: z.literal('legacy-audit'), points: z.array(point.omit({ measuredEncoderControl: true })).min(1).max(64),
            positions: z.array(z.number().min(0).max(1)).min(1).max(10), durationSeconds: z.number().min(1).max(30) }),
          z.strictObject({ metric: z.literal('v1'), points: z.array(point).min(1).max(64),
          positions: z.array(z.number().min(0).max(1)).min(1).max(10),
          durationSeconds: z.number().min(1).max(30) }),
        ]).parse(await readEvidence(args[++index]))
      }
      else if (args[0] === '--measure-file' && args[index] === '--encode-to' && !options.encodeTo && args[index + 1]) options.encodeTo = args[++index]
      else throw new Error('Unknown or repeated measurement option; use --help for usage')
    }
    if (options.qsvDiagnostic && (options.capture || options.encodeTo || options.compareSolvers ||
        options.experiment || options.replaySeedOnly || options.grainPolicy === 'remove' ||
        options.timeoutSeconds === undefined || process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION === '1' || process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION))
      throw new Error('--diagnose-qsv requires a bounded isolated preserve-grain run without search, capture or publication options')
    if (!options.encodeTo && (options.encodeTimeoutSeconds !== undefined || options.verificationTimeoutSeconds !== undefined)) throw new Error('Export timeouts require --encode-to')
    if (options.comparisonCheckpoint && !options.compareSolvers)
      throw new Error('--comparison-checkpoint requires --compare-solvers')
    if (options.compareSolvers && (options.timeoutSeconds === undefined || options.experiment || options.grainPolicy === 'remove' ||
        options.capture || options.encodeTo || options.replaySeedOnly ||
        process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION === '1' || process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION))
      throw new Error('--compare-solvers requires bounded measurement-only search with preserved grain and no capture, publication or experiment')
    if (options.experiment) {
      if (options.capture || options.encodeTo || options.replaySeedOnly || options.timeoutSeconds === undefined ||
          process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION === '1' || process.env.TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION)
        throw new Error('--experiment requires bounded measurement-only search without capture, publication, explicit first probe, replay seed or adaptive qualification/calibration')
    }
    if (options.replaySeedOnly) {
      if (options.capture || options.encodeTo || options.timeoutSeconds !== undefined)
        throw new Error('--replay-seed-only requires ordinary unbounded measurement mode')
      options.trace ??= event => process.stderr.write(JSON.stringify({ trace: 'optimstream', ...event }) + '\n')
    }
    if (options.throughputCapture && options.capture.metric !== 'v1') throw new Error('Throughput capture requires v1 measurement')
    if (options.libaomNoiseModel) options.noiseDiagnostics = true
    if (options.capture && options.encodeTo) throw new Error('Benchmark capture is measurement-only and cannot use --encode-to')
    const measure = args[0] === '--measure-file' ? measureLocalVideo : measureLocalFolder
    result = await withPolicy((policy, measurement, _, modules) => options.compareSolvers
      ? compareLocalSolvers(policy, measurement, modules, args[1])
      : measure(policy, measurement, modules, args[1]), true, options)
  }
  else if (args[0] === '--replay-search' && (args.length === 2 ||
    (args.length === 4 && args[2] === '--lookahead-refinement'))) {
    const events = (await readFile(args[1], 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    const refinement = args.length === 4 ? JSON.parse(await readFile(args[3], 'utf8')) : undefined
    result = await replayOptimStreamSeed(events, refinement)
  }
  else if (args.length === 3 && args[0] === '--compare-search') {
    const events = (await readFile(args[1], 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    result = await compareOptimStreamSeedPolicies(events, JSON.parse(await readFile(args[2], 'utf8')))
  }
  else if (args.length === 3 && args[0] === '--replay-stopping') {
    const report = JSON.parse(await readFile(args[1], 'utf8'))
    const events = (await readFile(args[2], 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    result = await replayOptimStreamStopping(report, events)
  }
  else if (args.length === 4 && args[0] === '--replay-capture') {
    const events = (await readFile(args[2], 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    result = await replayOptimStreamCapture(await readEvidence(args[1]), events, await readEvidence(args[3]))
  }
  else if (args.length === 2 && args[0] === '--benchmark-os-replay') result = await replayOptimStreamBenchmark(await readEvidence(args[1]))
  else if (args.length === 2 && args[0] === '--evidence') result = await replayOptimizationEvidence(await readEvidence(args[1]))
  else throw new Error('Specify --fixture, --fixture-input, --measure-synthetic, --measure-mixed, --measure-file <absolute-path>, --measure-folder <absolute-path>, or --evidence <json-file|->; use --help for usage')
  // Large solver-comparison receipts are machine-readable evidence. Keep
  // their complete schema while avoiding repeated indentation per coordinate.
  console.log(JSON.stringify(result, null, result.evidenceKind === 'live-solver-comparison' ? undefined : 2))
  process.exitCode = optimizationResultExitCode(result)
}

/** A complete keep-original verdict is successful; incomplete evidence is not. */
export function optimizationResultExitCode(result) {
  if (result.evidenceKind === 'matched-recorded-search-comparison') return result.comparisonComplete ? 0 : 2
  if (typeof result.replayComplete === 'boolean') return result.replayComplete ? 0 : 2
  if (result.encoding?.status === 'verified-output') return 0
  if (['not-qualified', 'encoding-incomplete', 'verification-incomplete', 'no-verified-output'].includes(result.encoding?.status) || result.decision === 'no-comparable-model-observations' ||
    result.decision === 'unsupported-scoring-domain') return 2
  if (result.decision === 'observed-no-qualification') return 0
  return result.comparison === null || result.partial === true || result.attempted === 0 ||
    result.finalistValidation?.status === 'insufficient-validation' || result.encoding?.status === 'not-qualified' ? 2 : 0
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
