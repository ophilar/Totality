import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, mkdtemp, readFile, readdir, rm, rmdir, stat, statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

// Search order and other available candidates are not measurement inputs.
export const optimStreamMeasurementKey = scope =>
  createHash('sha256').update(JSON.stringify(['optimstream-measurement-v2', ...scope])).digest('hex')

export const optimStreamCommandFingerprint = command =>
  createHash('sha256').update(JSON.stringify(command)).digest('hex')

export const optimStreamObservationMatches = (fingerprint, command) =>
  typeof fingerprint === 'string' && fingerprint === optimStreamCommandFingerprint(command)
const execute = promisify(execFile)
const supportedFileExtensions = new Set(['.mkv', '.mp4', '.webm'])

// Supply only the OS/logging bindings used by the production scoring service.
export function headlessMeasurementBindings() {
  const prefix = '\0headless-measurement:'
  return {
    name: 'headless-measurement',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer?.replaceAll('\\', '/').endsWith('/MeasuredOptimizationService.ts')) return
      if (source === './MediaFileAnalyzer' || source === './LoggingService') return prefix + source
    },
    load(id) {
      if (id === prefix + './MediaFileAnalyzer') return `export const getMediaFileAnalyzer = () => ({
        async isFFmpegAvailable() { return true },
        getFFmpegPath() { return 'ffmpeg' },
      })`
      if (id === prefix + './LoggingService') return 'export const getLoggingService = () => ({ info() {}, debug() {}, error() {} })'
    },
  }
}


/** Replay two policies against the same measured points. No outcome is
 * invented for an unrecorded point, and an unavailable timer stays unknown. */
export function compareOptimStreamReplay(policy, { catalogue, measurements, qualityProfile, maximumOutputBytesPerSecond, probeLimit, encodeBudgetMs, costBasis = 'encode' }) {
  const byKey = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
  const observed = new Map(measurements.map(point => [policy.candidateEncodingKey(point), point]))
  if (!catalogue.length || byKey.size !== catalogue.length || observed.size !== measurements.length ||
      [...observed.keys()].some(key => !byKey.has(key))) throw new Error('Replay requires unique evidence inside one pinned catalogue')
  const select = rows => {
    try { return policy.selectMeasuredCandidate(qualityProfile, rows, maximumOutputBytesPerSecond) }
    catch (error) { if (!(error instanceof policy.MeasuredQualityError)) throw error }
  }
  const bestKnown = select(measurements)
  const bestKey = bestKnown && policy.candidateEncodingKey(bestKnown)
  const run = propose => {
    const seen = new Set(), rows = [], trace = []
    let encodeMs = 0
    let stop = 'probe-limit'
    let missing
    let firstBestProbe
    while (trace.length < probeLimit) {
      const point = propose(rows, seen)
      if (!point) { stop = 'policy-stopped'; break }
      const key = policy.candidateEncodingKey(point)
      if (!byKey.has(key) || seen.has(key)) { stop = 'out-of-catalogue-or-repeat'; missing = point; break }
      const measured = observed.get(key)
      if (!measured) { stop = 'missing-measurement'; missing = point; break }
      const work = costBasis === 'probe-wall' ? measured.probeWallMs : measured.encodingDurationMs
      if (!Number.isFinite(work) || work < 0) {
        stop = costBasis === 'probe-wall' ? 'missing-probe-wall-time' : 'missing-encode-time'; missing = point; break
      }
      if (encodeMs + work > encodeBudgetMs) { stop = costBasis === 'probe-wall' ? 'recorded-probe-wall-budget' : 'recorded-encode-budget'; break }
      seen.add(key)
      rows.push(measured)
      encodeMs += work
      if (key === bestKey) firstBestProbe = trace.length + 1
      const best = select(rows)
      trace.push({ encoder: point.encoder, preset: point.preset, quality: point.quality, encodeMs,
        feasible: best && policy.candidateEncodingKey(best) })
    }
    return { stop, missing, encodeMs, firstBestProbe, trace, best: select(rows) }
  }
  return {
    catalogueCount: catalogue.length, recordedCount: measurements.length,
    oracleScope: measurements.length === catalogue.length ? 'entire-pinned-catalogue' : 'recorded-points-only',
    probeLimit, encodeBudgetMs, costBasis, bestKnown,
    legacy: run(rows => policy.nextCandidateSearch(catalogue, rows, qualityProfile)[0]),
    optimStream: run((rows, seen) => policy.nextOptimStreamProbe(catalogue, rows, seen, qualityProfile)),
  }
}

export function compareSameFamilyCatalogue(policy, { catalogue, measurements, qualityProfile, maximumOutputBytesPerSecond }) {
  const familyKeys = new Set(catalogue.map(policy.candidateFamilyKey))
  const sorted = [...catalogue].sort((a, b) => a.quality - b.quality)
  const domainKeys = new Set(sorted.map(policy.candidateEncodingKey))
  const observations = new Map(measurements.map(row => [policy.candidateEncodingKey(row), row]))
  if (familyKeys.size !== 1 || domainKeys.size !== sorted.length || observations.size !== measurements.length ||
      [...observations.keys()].some(key => !domainKeys.has(key))) {
    throw new Error('Comparison requires one exact family and unique observations in its pinned catalogue')
  }
  const qualify = rows => {
    try {
      return { decision: 'qualified-in-sampled-evidence', selected: policy.selectMeasuredCandidate(qualityProfile, rows, maximumOutputBytesPerSecond) }
    } catch (error) {
      if (!(error instanceof policy.MeasuredQualityError)) throw error
      return { decision: error.decisionStatus }
    }
  }
  const maxProbes = policy.MAX_MEASURED_CANDIDATES_PER_PRESET
  const get = point => observations.get(policy.candidateEncodingKey(point))
  const arm = (rows, missing = []) => ({
    sequence: rows.map(row => row.quality),
    observedEncodeMs: rows.length > 0 && rows.every(row => row.encodingDurationMs !== undefined)
      ? rows.reduce((total, row) => total + row.encodingDurationMs, 0) : null,
    ...(missing.length ? { decision: 'missing-catalogue-evidence', missing } : qualify(rows)),
  })

  // Traditional discrete binary boundary baseline only. An assumed ordering
  // guides its next probe, never asserts anything about skipped points.
  const binary = []
  let lower = 0, upper = sorted.length - 1
  let binaryMissing
  while (lower <= upper && binary.length < maxProbes) {
    const middle = Math.floor((lower + upper) / 2)
    const point = get(sorted[middle])
    if (!point) { binaryMissing = sorted[middle]; break }
    binary.push(point)
    if (qualify([point]).selected) lower = middle + 1
    else upper = middle - 1
  }

  const adaptiveAtBudget = (max, choose = proposals => proposals) => {
    const adaptive = []
    let missing
    while (adaptive.length < max) {
      const proposals = choose(policy.nextCandidateSearch(sorted, adaptive, qualityProfile, max), adaptive)
      if (!proposals.length) break
      for (const proposal of proposals) {
        const point = get(proposal)
        if (!point) { missing = proposal; break }
        adaptive.push(point)
      }
      if (missing) break
    }
    return arm(adaptive, missing ? [missing] : [])
  }

  const denseMissing = sorted.filter(point => !get(point))
  const exhaustive = arm(sorted.map(get).filter(Boolean), denseMissing)
  const fixedBinary = arm(binary, binaryMissing ? [binaryMissing] : [])
  const currentAdaptive = adaptiveAtBudget(maxProbes)
  const reducedAdaptive = adaptiveAtBudget(Math.min(3, maxProbes))
  // Experimental, one-proposal replacement only: leave the last probe to
  // canonical range coverage, and never cut the budget based on a trend.
  const responseAdaptive = adaptiveAtBudget(maxProbes, (proposals, observed) => {
    if (observed.length !== 3 || maxProbes < 5 || !proposals.length) return proposals
    const ordered = observed.toSorted((left, right) => left.quality - right.quality)
    if (ordered[0].quality !== sorted[0].quality || ordered.at(-1).quality !== sorted.at(-1).quality ||
        ordered.some(point => !qualify([point]).selected || !(point.encodingDurationMs > 0))) return proposals
    const rate = point => point.outputBytes / point.sampledDurationSeconds
    if (ordered.slice(1).some((row, index) => rate(row) >= rate(ordered[index]) ||
        row.vmafMean >= ordered[index].vmafMean || row.vmafP5 > ordered[index].vmafP5)) return proposals
    const endpoint = ordered.at(-1)
    // A neighbor tests the observed storage/quality trade-off near the current
    // least-byte winner. It is not a prediction about that unmeasured setting.
    const neighbor = sorted.find(row => row.quality === endpoint.quality - 1)
    return neighbor && !observed.some(row => row.quality === neighbor.quality) ? [neighbor] : proposals
  })
  const feasible = measurements.filter(row => qualify([row]).selected)
  const frontier = measurements.every(row => row.encodingDurationMs !== undefined)
    ? policy.getNonDominatedMeasuredCandidates(qualityProfile, measurements, maximumOutputBytesPerSecond) : null
  const coverage = armResult => ({
    unseenFeasible: feasible.filter(row => !armResult.sequence.includes(row.quality)).map(row => row.quality),
    unseenNonDominated: frontier?.filter(row => !armResult.sequence.includes(row.quality)).map(row => row.quality) ?? null,
  })
  const agreement = (left, right) => left.selected && right.selected
    ? policy.candidateEncodingKey(left.selected) === policy.candidateEncodingKey(right.selected) : null
  return {
    family: [...familyKeys][0], pinnedQualities: sorted.map(row => row.quality), maxProbes,
    observedWorkScope: 'sample encode durations only; not separate live arm elapsed time',
    exhaustive, fixedBinary, adaptive: currentAdaptive,
    observedFrontier: frontier,
    exploratoryBudgetComparison: denseMissing.length || currentAdaptive.missing || reducedAdaptive.missing ? null : {
      reduced: { ...reducedAdaptive, ...coverage(reducedAdaptive), matchesDense: agreement(reducedAdaptive, exhaustive) },
      current: { ...currentAdaptive, ...coverage(currentAdaptive), matchesDense: agreement(currentAdaptive, exhaustive) },
    },
    responseAdaptiveComparison: denseMissing.length || responseAdaptive.missing || currentAdaptive.missing ? null : {
      experimental: {
        ...responseAdaptive, ...coverage(responseAdaptive), matchesDense: agreement(responseAdaptive, exhaustive),
        horizonComplete: responseAdaptive.sequence.length === sorted.length,
        stop: responseAdaptive.sequence.length === sorted.length ? 'dense-domain-measured' :
          responseAdaptive.sequence.length === maxProbes ? 'candidate-budget-incomplete' : 'unresolved-policy-stop',
      },
      current: { ...currentAdaptive, ...coverage(currentAdaptive), matchesDense: agreement(currentAdaptive, exhaustive) },
    },
    comparison: denseMissing.length || binaryMissing || currentAdaptive.missing ? null : {
      binaryMatchesDense: agreement(fixedBinary, exhaustive),
      adaptiveMatchesDense: agreement(currentAdaptive, exhaustive),
    },
  }
}


export async function measureSyntheticCatalogue(policy, measurement, fixture = 'simple') {
  if (fixture !== 'simple' && fixture !== 'mixed') throw new Error('Unknown synthetic measurement fixture')
  const mixed = fixture === 'mixed'
  const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-synthetic-'))
  const signal = AbortSignal.timeout(30_000)
  const run = async (binary, args, abortSignal = signal, cwd) => {
    try {
      const { stdout, stderr } = await execute(binary, args, { signal: abortSignal, cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
      return stdout + stderr
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('FFmpeg executable not found on PATH', { cause: error })
      if (signal.aborted) throw new Error('Synthetic measurement exceeded its 30-second limit', { cause: error })
      throw error
    }
  }
  try {
    const inputPath = path.join(directory, 'synthetic.mkv')
    const generator = mixed ? 'two seconds static color bars, two seconds moving testsrc2 with seeded noise, 320x180 12fps FFV1' : 'four-second testsrc2 320x180 12fps FFV1'
    const inputArgs = mixed ? [
      '-f', 'lavfi', '-i', 'smptebars=size=320x180:rate=12:duration=2',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=2',
      '-filter_complex_threads', '1', '-filter_complex',
      '[1:v]noise=alls=14:allf=t+u:all_seed=1234[n];[0:v][n]concat=n=2:v=1:a=0[v]', '-map', '[v]',
    ] : ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12']
    await run('ffmpeg', ['-v', 'error', ...inputArgs, '-t', '4', '-c:v', 'ffv1', '-threads', '1', inputPath])
    const durationMs = 4000, samplePositions = [0.25, 0.75], sampleDurationSeconds = 1
    const sourceSha256 = createHash('sha256').update(await readFile(inputPath)).digest('hex')
    const qualityProfile = 'balanced'
    const maximumOutputBytesPerSecond = (await stat(inputPath)).size / 4
    const ladder = policy.buildCandidateLadder('hevc', 'software')
    const preset = 'medium'
    const domain = ladder.filter(row => row.preset === preset)
    if (!domain.length) throw new Error('Synthetic smoke has no matching production-policy candidates')
    const low = Math.min(...domain.map(row => row.quality)), high = Math.max(...domain.map(row => row.quality))
    if (high - low > 8) throw new Error('Synthetic fixture budget exceeded')
    // The extended catalogue includes canonical search midpoints between the declared anchors.
    const catalogue = Array.from({ length: high - low + 1 }, (_, index) => ({ ...domain[0], quality: low + index }))
    const buildCandidates = rows => rows.map(row => ({ ...row, ffmpegArgs: [
      '-v', 'error', '-filter_threads', '1', '-threads', '1', '-i', '<input>', '-map', '0:v:0',
      '-c:v', 'libx265', '-preset', row.preset, '-crf', String(row.quality), '-pix_fmt', 'yuv420p',
      '-x265-params', 'pools=1:frame-threads=1:log-level=error', '<output>',
    ] }))
    const service = new measurement.MeasuredOptimizationService({
      run(binary, args, abortSignal, cwd) {
        return run(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...args], abortSignal, cwd)
      },
    })
    const windows = []
    const denseStartedAt = performance.now()
    const measure = (rows, windowEvidence, sourcePreparation) => service.measure({
      metricMode: 'legacy-audit',
      inputPath, outputDirectory: directory, durationMs, qualityProfile, signal,
      samplePositions, sampleDurationSeconds, retainSamples: false, candidates: buildCandidates(rows), sourcePreparation, sourceSha256,
      async onSampleMeasured(sample) {
        const vmaf = sample.vmafScores.toSorted((a, b) => a - b)
        windowEvidence.push({
          quality: sample.quality, sampleIndex: sample.sampleIndex, frames: vmaf.length, screeningOnly: sample.screeningOnly,
          vmafMean: vmaf.reduce((a, b) => a + b, 0) / vmaf.length,
          vmafP5: vmaf[Math.floor(vmaf.length * policy.VMAF_LOW_PERCENTILE)],
          cambiMean: sample.cambiScores.reduce((a, b) => a + b, 0) / sample.cambiScores.length,
          outputBytes: sample.outputBytes, encodingDurationMs: sample.encodingDurationMs,
        })
      },
      async validateSample(filePath) {
        try {
          await run('ffmpeg', ['-v', 'error', '-xerror', '-threads', '1', '-i', filePath, '-map', '0:v:0', '-f', 'null', '-'])
          return []
        } catch {
          signal.throwIfAborted()
          return ['Synthetic sample failed software decode']
        }
      },
    })
    const result = await measure(catalogue, windows)
    const catalogueElapsedMs = Math.round(performance.now() - denseStartedAt)
    const arms = compareSameFamilyCatalogue(policy, { catalogue, measurements: result.candidates, qualityProfile, maximumOutputBytesPerSecond })

    let online
    if (!mixed) {
      const measured = [], onlineWindows = []
      const sourcePreparation = { samples: [] }
      const onlineStartedAt = performance.now()
      await measurement.runMeasuredSearchRounds({
        signal,
        nextRound: () => policy.nextCandidateSearch(catalogue, measured, qualityProfile, policy.MAX_MEASURED_CANDIDATES_PER_PRESET),
        async measureRound(rows) { measured.push(...(await measure(rows, onlineWindows, sourcePreparation)).candidates) },
      })
      const onlineElapsedMs = Math.round(performance.now() - onlineStartedAt)
      const selected = policy.selectMeasuredCandidate(qualityProfile, measured, maximumOutputBytesPerSecond)
      const exactMetrics = ({ outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, playbackBlockers, incompleteMeasurement }) =>
        [outputBytes, sampledDurationSeconds, vmafMean, vmafP5, cambiMean, playbackBlockers, incompleteMeasurement]
      online = {
        sequence: measured.map(candidate => candidate.quality), selected, onlineElapsedMs,
        matchesReplayTrace: JSON.stringify(measured.map(candidate => candidate.quality)) === JSON.stringify(arms.adaptive.sequence),
        sameSelectedCandidate: !!arms.adaptive.selected && policy.candidateEncodingKey(selected) === policy.candidateEncodingKey(arms.adaptive.selected),
        matchesDenseSampleMetrics: measured.every(candidate => {
          const fromDense = result.candidates.find(row => policy.candidateEncodingKey(row) === policy.candidateEncodingKey(candidate))
          return !!fromDense && JSON.stringify(exactMetrics(candidate)) === JSON.stringify(exactMetrics(fromDense))
        }),
        measurements: measured, windows: onlineWindows,
      }
    }

    return {
      evidenceKind: 'measured-synthetic-cpu', syntheticCase: fixture, runtimeMeasured: true, hardwareMeasured: false,
      playbackScope: 'ffmpeg software decode only; no device compatibility measured',
      qualityProfile, source: generator, maximumOutputBytesPerSecond,
      measurementFingerprint: await service.getMeasurementFingerprint(),
      catalogueElapsedMs,
      samplePlan: { durationMs, sourceSha256, sourceGenerator: generator, samplePositions, sampleDurationSeconds,
        startsSeconds: measurement.planMeasuredSampleWindows(durationMs, samplePositions, sampleDurationSeconds).map(window => window.startSeconds) },
      policyVersions: { measurement: policy.MEASUREMENT_VERSION, search: policy.OPTIMIZATION_SEARCH_VERSION },
      measurements: result.candidates, windows, ...arms, online,
      sameSelectedCandidate: arms.comparison?.adaptiveMatchesDense ?? null,
    }
  } finally {
    await cleanMeasurementDirectory(directory)
  }
}

async function cleanMeasurementDirectory(directory) {
  // Only remove files in the private directory created by mkdtemp.
  for (const file of await readdir(directory)) await rm(path.join(directory, file), { force: true })
  await rmdir(directory)
}

export async function calibrateLocalVmaf(measurement, modules, reference, distorted, start, hdr = false) {
  for (const input of [reference, distorted]) {
    if (!path.isAbsolute(input) || /^[/\\]{2}/.test(input) || !supportedFileExtensions.has(path.extname(input).toLowerCase()) || !(await lstat(input)).isFile()) {
      throw new Error('VMAF calibration requires two absolute local regular video paths')
    }
  }
  if (!Number.isFinite(start) || start < 0) throw new Error('Calibration start must be a nonnegative number of seconds')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'totality-vmaf-calibration-'))
  try {
    const worker = new measurement.ChildProcessMeasurementRunner()
    const service = new measurement.MeasuredOptimizationService({
      run(binary, args, signal, cwd) {
        return worker.run(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...args.flatMap(arg =>
          arg === '-i' ? ['-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2', '-threads', '1', arg] : [arg])], signal, cwd)
      },
    })
    const signal = AbortSignal.timeout(20_000)
    if (hdr) {
      for (const input of new Set([reference, distorted])) {
        const { stdout } = await execute(modules.ffprobe, [
          '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2',
          '-show_streams', '-show_format', '-of', 'json', input,
        ], { signal, maxBuffer: 1024 * 1024, windowsHide: true })
        const metadata = JSON.parse(stdout)
        const videoStreams = metadata.streams.filter(stream => stream.codec_type === 'video')
        const analysis = modules.parser.parseFFprobeOutput(input, metadata)
        if (videoStreams.length !== 1 || videoStreams[0].disposition?.attached_pic ||
          analysis.video?.hdrFormat !== 'HDR10' || analysis.video.dolbyVisionProfile !== undefined) {
          throw new Error('HDR VMAF calibration requires a single HDR10 video stream and excludes Dolby Vision, HDR10+, and HLG')
        }
      }
      return await service.measureHdrVmaf(modules.ffmpeg, reference, distorted, dir, start, signal)
    }
    return await service.compareSdrVmafModels(modules.ffmpeg, reference, distorted, dir, start, signal)
  } finally {
    await cleanMeasurementDirectory(dir)
  }
}

/** Predeclared evidence windows must not overlap tuning, previous audits, or each other. */
export function independentValidationPlan(measurement, durationMs, positions, windowSeconds, excluded) {
  const windows = measurement.planMeasuredSampleWindows(durationMs, positions, windowSeconds)
  const overlaps = []
  for (const [index, window] of windows.entries()) {
    for (const other of [...excluded, ...windows.slice(0, index).map((value, i) => ({ ...value, label: `validation-${i + 1}` }))]) {
      if (window.startSeconds < other.startSeconds + other.durationSeconds &&
          other.startSeconds < window.startSeconds + window.durationSeconds) overlaps.push({ windowIndex: index, with: other.label })
    }
  }
  return { positions, windows, overlaps, independent: overlaps.length === 0 }
}

/** Fixed audit panel, canonical order; insufficient evidence never promotes a lower rank. */
export async function auditRankedFinalists(ranked, signal, measureOne) {
  const observations = []
  for (const candidate of ranked) {
    if (signal.aborted) return { status: 'insufficient-validation', reason: 'search-deadline', observations }
    let result
    try {
      result = await measureOne(candidate)
    } catch {
      return { status: 'insufficient-validation', reason: signal.aborted ? 'search-deadline' : 'audit-measurement-unavailable', observations }
    }
    if (signal.aborted) return { status: 'insufficient-validation', reason: 'search-deadline', observations }
    observations.push({ candidate: { encoder: candidate.encoder, preset: candidate.preset, quality: candidate.quality,
      gpuId: candidate.gpuId, measuredRateControlMode: candidate.measuredRateControlMode, measuredBitDepth: candidate.measuredBitDepth }, ...result })
    if (result.status === 'passed') return { status: 'validated', winner: result.measurement, observations }
    if (result.status !== 'rejected') return { status: 'insufficient-validation', reason: result.reason, observations }
  }
  return { status: 'no-audited-qualifier', observations }
}

/** Interleave the same audit panel with search, without retrying an audited coordinate. */
export function createFinalistAudit({ signal, keyOf, measureOne, pickWinner }) {
  const evidence = new Map()
  let winner
  let latest
  return {
    async visit(ranked) {
      if (!ranked.length) return
      latest = await auditRankedFinalists(ranked, signal, async candidate => {
        const key = keyOf(candidate)
        if (evidence.has(key)) return evidence.get(key).result
        let result
        try {
          result = await measureOne(candidate)
        } catch {
          signal.throwIfAborted()
          result = { status: 'insufficient', reason: 'audit-measurement-unavailable' }
        }
        signal.throwIfAborted()
        evidence.set(key, { candidate: { encoder: candidate.encoder, preset: candidate.preset, quality: candidate.quality,
          gpuId: candidate.gpuId, measuredRateControlMode: candidate.measuredRateControlMode, measuredBitDepth: candidate.measuredBitDepth }, result })
        return result
      })
      if (latest.winner) winner = winner ? pickWinner(winner, latest.winner) : latest.winner
    },
    outcome() {
      const observations = [...evidence.values()].map(({ candidate, result }) => ({ candidate, ...result }))
      if (winner) return { status: 'validated', winner, observations }
      return latest ? { ...latest, observations } : { status: 'not-started-no-observed-qualifier', observations }
    },
  }
}

/** Do not charge the first candidate for shared source preparation. */
export function createProbeDeadline(signal, computeBudgetMs) {
  const local = new AbortController()
  let timer, budgetMs
  return {
    signal: AbortSignal.any([signal, local.signal]),
    get budgetMs() { return budgetMs },
    arm() {
      if (budgetMs !== undefined || signal.aborted) return
      budgetMs = computeBudgetMs()
      timer = setTimeout(() => local.abort(new DOMException('The operation timed out', 'TimeoutError')), budgetMs)
      timer.unref?.()
    },
    dispose() { if (timer !== undefined) clearTimeout(timer) },
  }
}

/** Time from the existing sample check, not decoder throughput or target playback. */
export function summarizeSoftwareDecodeChecks(checks) {
  const passed = checks.filter(check => check.status === 'passed')
  const successfulCheckWallMs = passed.reduce((total, check) => total + check.wallMs, 0)
  const successfulPlannedSampleSeconds = passed.reduce((total, check) => total + check.plannedSampleSeconds, 0)
  return {
    completed: checks.length, passed: passed.length, failed: checks.length - passed.length,
    successfulCheckWallMs, successfulPlannedSampleSeconds,
    ...(successfulPlannedSampleSeconds > 0 ? { wallMsPerPlannedSampleSecond: successfulCheckWallMs / successfulPlannedSampleSeconds } : {}),
  }
}

export async function measureLocalVideo(policy, measurement, modules, sourcePath) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || /^[/\\]{2}/.test(sourcePath)) {
    throw new Error('--measure-file requires an absolute local file path')
  }
  if (!supportedFileExtensions.has(path.extname(sourcePath).toLowerCase())) {
    throw new Error('Standalone measurement supports local MKV, MP4 or WebM files only')
  }
  const traceStarted = performance.now()
  const trace = modules.options.trace && ((event, details) => modules.options.trace({
    event, file: path.basename(sourcePath), elapsedMs: Math.round(performance.now() - traceStarted), ...details,
  }))
  trace?.('preflight', { stage: 'source-probe' })
  const input = await lstat(sourcePath, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('The input file does not exist')
    throw error
  })
  if (!input.isFile()) throw new Error('The input must be an existing regular file, not a link or directory')
  const sourceUnchanged = async () => {
    const current = await lstat(sourcePath, { bigint: true })
    return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => current[key] === input[key])
  }
  const output = modules.options.encodeTo
  const outputExtension = output ? path.extname(output).toLowerCase() : '.mkv'
  if (output) {
    if (!path.isAbsolute(output) || /^[/\\]{2}/.test(output) || !['.mkv', '.mp4'].includes(outputExtension)) {
      throw new Error('--encode-to requires a new absolute local MKV or MP4 file path')
    }
    if (!(await lstat(path.dirname(output))).isDirectory()) throw new Error('Output parent must be an existing directory, not a link')
    const existing = await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (existing) throw new Error('Output already exists; refusing to overwrite')
  }
  let signal = AbortSignal.timeout(10_000)
  const formats = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2'
  const localInput = ['-protocol_whitelist', 'file', '-format_whitelist', formats]
  const ffmpegRunner = new measurement.ChildProcessMeasurementRunner()
  const run = async (binary, args, requestSignal = signal, cwd) => {
    try {
      if (binary === 'ffmpeg') return await ffmpegRunner.run(modules.ffmpeg, args, requestSignal, cwd)
      const { stdout, stderr } = await execute(modules.ffprobe, args, { signal: requestSignal, cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
      return stdout + stderr
    } catch (error) {
      const label = binary === 'ffprobe' ? 'FFprobe' : 'FFmpeg'
      if (error.code === 'ENOENT') throw new Error(label + ' executable not found on PATH', { cause: error })
      if (requestSignal.aborted) throw new Error('Standalone measurement reached its deadline', { cause: error })
      if (binary === 'ffmpeg') throw error
      throw new Error(label + ' could not read or process the supported source/sample (exit ' + error.code + ')', { cause: error })
    }
  }
  const metadata = JSON.parse(await run('ffprobe', ['-v', 'error', ...localInput, '-show_format', '-show_streams', '-of', 'json', sourcePath]))
  const videos = metadata.streams.filter(stream => stream.codec_type === 'video')
  const [video] = videos
  if (videos.length !== 1 || video.disposition?.attached_pic || !['yuv420p', 'yuv420p10le'].includes(video.pix_fmt)) {
    throw new Error('Standalone measurement requires one native 8-bit or 10-bit 4:2:0 video stream without attached artwork')
  }
  const analysis = modules.parser.parseFFprobeOutput(sourcePath, metadata)
  const qualityProfile = 'balanced'
  const capture = modules.options.capture
  const metricMode = capture ? 'legacy-audit' : 'automatic'
  const nativeBitDepth = video.pix_fmt === 'yuv420p' ? 8 : 10
  if (!Number.isFinite(analysis.durationMs) || analysis.durationMs < 2000 || !analysis.video?.frameRate ||
      analysis.video.bitDepth !== nativeBitDepth) {
    throw new Error('Standalone measurement requires at least two seconds, known frame rate, and verified native bit depth')
  }
  if (analysis.video.dolbyVisionProfile !== undefined ||
      (analysis.video.hdrFormat && !['SDR', 'HDR10', 'PQ'].includes(analysis.video.hdrFormat))) {
    throw new Error('Standalone measurement does not encode Dolby Vision, HDR10+, HLG, or unrecognized HDR formats')
  }
  if (capture && (nativeBitDepth !== 8 || ['smpte2084', 'arib-std-b67'].includes(video.color_transfer))) {
    throw new Error('Legacy benchmark capture is limited to 8-bit SDR evidence')
  }
  let metricBasis
  if (!capture) {
    try {
      metricBasis = measurement.resolveOptimizationMetricBasis({
        width: video.width, height: video.height, pixelFormat: video.pix_fmt, colorTransfer: video.color_transfer,
        colorPrimaries: video.color_primaries, colorSpace: video.color_space, colorRange: video.color_range,
      })
    } catch (error) {
      if (error?.name !== 'OptimizationMetricEligibilityError' || !error.reason?.code) throw error
      trace?.('source-not-scored', { reason: error.reason })
      return {
        evidenceKind: 'local-file-samples', decision: 'unsupported-scoring-domain', scoringEligibility: error.reason,
        qualityAcceptance: { evaluated: false }, measurements: [], ...(output ? { encoding: { status: 'not-qualified' } } : {}),
      }
    }
  }
  if (metricBasis && (metricBasis.domain === 'hdr10') !== (['HDR10', 'PQ'].includes(analysis.video.hdrFormat))) {
    throw new Error('Encoded input HDR signaling and the scoring route disagree')
  }
  const approvalUnavailable = metricBasis?.qualityContract === 'uncalibrated'
  const requestedCodec = modules.options.codec
  if (requestedCodec) modules.codec.assertVideoCodecConversion(analysis.video.codec, requestedCodec)
  const targetCodecs = (requestedCodec ? [requestedCodec] : modules.codec.OPTIMIZATION_VIDEO_CODECS.map(codec => codec.value))
    .filter(codec => !modules.codec.isSameVideoCodec(analysis.video.codec, codec))
  trace?.('preflight', { stage: 'encoder-capabilities', targetCodecs })
  const { snapshot, fingerprint } = await modules.capabilities()
  const encoderPolicy = modules.options.software ? 'software' : 'automatic'
  const catalogueCache = {}
  let catalogue = (await Promise.all(targetCodecs.map(async codec => {
    const devices = modules.eligibility.verifiedOptimizationDevices(codec, snapshot)
    const eligible = policy.buildJointComparisonLadder(codec, modules.options.software ? devices.filter(row => !row.gpuId) : devices, true)
    const configured = eligible.map(point => ({ ...point, measuredBitDepth: nativeBitDepth }))
    if (!configured.length) return configured
    const key = JSON.stringify([fingerprint, policy.OPTIMIZATION_SEARCH_VERSION, 'optimstream-v1', configured])
    const result = await modules.catalogueCache.getOrBuild(codec, key, () => policy.buildMeasuredSearchCatalogue(configured))
    catalogueCache[codec] = result.cache
    return result.points
  }))).flat()
  if (capture) {
    const legal = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
    const requested = capture.points.map(point => policy.candidateEncodingKey({ measuredBitDepth: nativeBitDepth, ...point }))
    if (new Set(requested).size !== requested.length || requested.some(key => !legal.has(key))) {
      throw new Error('Benchmark capture requires unique settings in the verified encoder catalogue')
    }
    catalogue = requested.map(key => legal.get(key))
  }
  if (!catalogue.length) throw new Error('No verified encoder supports a legal target codec for this source')
  const controlPreflight = []
  const sourceOnlyVideo = metadata.streams.length === 1
  const retainedStreams = metadata.streams.filter(stream => stream.codec_type !== 'video')
  if (output && retainedStreams.some(stream => !['audio', 'subtitle'].includes(stream.codec_type))) {
    throw new Error('CLI encode supports retaining audio and subtitle streams only; other streams require app review')
  }
  const knownRetainedRates = retainedStreams.every(stream => Number(stream.bit_rate) > 0 && Number.isFinite(Number(stream.bit_rate)))
  let retainedBytesPerSecond = knownRetainedRates
    ? retainedStreams.reduce((sum, stream) => sum + Number(stream.bit_rate) / 8, 0) : undefined
  let retainedRateEvidence = knownRetainedRates ? 'stream-metadata' : 'unmeasured'
  if (!knownRetainedRates) {
    trace?.('preflight', { stage: 'retained-stream-packet-scan' })
    try {
      const { streamBytes } = await modules.packetScanner.scanFFprobePacketMetrics(modules.ffprobe, sourcePath, {
        inputArgs: localInput, signal: AbortSignal.timeout(60_000),
      })
      const bytes = retainedStreams.map(stream => streamBytes[stream.index])
      if (bytes.every(value => Number.isSafeInteger(value) && value >= 0)) {
        retainedBytesPerSecond = bytes.reduce((sum, value) => sum + value, 0) * 1000 / analysis.durationMs
        retainedRateEvidence = 'measured-packet-bytes'
      }
    } catch {
      // Missing, failed or timed-out evidence cannot authorize a write.
      retainedRateEvidence = 'packet-scan-failed-or-timed-out'
    }
  }
  const maximumOutputBytesPerSecond = sourceOnlyVideo || retainedBytesPerSecond !== undefined
    ? Number(input.size) * 1000 / analysis.durationMs - (retainedBytesPerSecond ?? 0) : undefined
  const searchBudgetMs = modules.options.timeoutSeconds === undefined ? 900_000 : modules.options.timeoutSeconds * 1_000
  let deadline = performance.now() + searchBudgetMs
  signal = AbortSignal.timeout(capture ? searchBudgetMs : 10_000)
  const samplePositions = capture?.positions ?? modules.config.transcoding.samplePositions
  const sampleDurationSeconds = capture?.durationSeconds ?? 1
  const sourcePreparation = { samples: [] }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-synthetic-'))
  try {
    const runner = {
      run(binary, args, requestSignal, cwd) {
        const singleThread = args.map((arg, index) => args[index - 1] === '-threads' ? '1' : arg)
        const scopedArgs = singleThread.flatMap(arg => arg === '-i' ? [...localInput, arg] : [arg])
        if (scopedArgs.includes('libx265')) scopedArgs.splice(-1, 0, '-x265-params', 'pools=1:frame-threads=1:log-level=error')
        return run(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...scopedArgs], requestSignal, cwd)
      },
    }
    const service = new measurement.MeasuredOptimizationService(runner)
    trace?.('preflight', { stage: 'measurement-fingerprint' })
    const measurementFingerprint = await service.getMeasurementFingerprint()
    const optionsFor = row => {
      if (capture && row.measuredBitDepth !== nativeBitDepth) throw new Error('The candidate depth is outside the verified native-depth lane')
      const device = snapshot.gpus.find(gpu => gpu.id === row.gpuId)
      if (row.gpuId && !device?.encoderDeviceSelector) throw new Error('Verified encoder is missing its physical-device selector')
      return {
        targetCodec: modules.registry.ENCODER_PROBES[row.encoder].codec, encoder: row.encoder, preset: row.preset,
        crf: row.quality, measuredRateControlMode: row.measuredRateControlMode, measuredEncoderControl: row.measuredEncoderControl,
        measuredBitDepth: row.measuredBitDepth, useGpu: Boolean(device), gpuId: device?.id, gpuDeviceSelector: device?.encoderDeviceSelector,
        targetContainer: outputExtension.slice(1), optimizationMode: 'transcode',
        encoderPolicy: device ? 'hardware' : 'software',
      }
    }
    const checkedCombinations = new Set()
    const combinationChecks = []
    const smokeControl = async (point, requestSignal) => {
      const options = optionsFor(point)
      const device = snapshot.gpus.find(gpu => gpu.id === options.gpuId)
      const smokeAnalysis = { ...analysis, audioTracks: [], subtitleTracks: [] }
      const template = modules.command.TranscodeCommandFactory.buildCommandTemplate(device?.vendor, options, smokeAnalysis, '.mkv')
      const args = template.slice(0, -1).flatMap((arg, i) => template[i + 1] === '<input>'
        ? ['-f', 'lavfi', '-i'] : arg === '<input>' ? ['testsrc2=size=320x180:rate=24'] : [arg])
      const progress = await run('ffmpeg', ['-v', 'warning', '-xerror', '-filter_threads', '1', ...args,
        '-frames:v', '36', '-progress', 'pipe:1', '-f', 'null', '-'], requestSignal)
      if (!/^frame=\s*36\s*$/m.test(progress)) throw new Error('Encoder preflight did not produce every test frame')
    }
    if (!capture) {
      const controlDeadline = performance.now() + 45_000
      trace?.('preflight', { stage: 'encoder-control-smokes', budgetMs: 45_000 })
      // Prove each depth/control lane on the selected adapter before adding its quality range.
      // Test one control at a time; do not multiply independent encoder flags.
      const families = Map.groupBy(catalogue.filter(point => !point.measuredRateControlMode), policy.candidateDeviceKey)
      for (const rows of families.values()) {
        const preset = rows.find(row => row.gpuId && row.preset === 'p7')?.preset ?? rows[0].preset
        const baseline = rows.filter(point => point.preset === preset)
        const seedPoint = baseline[Math.floor((baseline.length - 1) / 2)]
        const { encoder } = seedPoint
        const alternateDepth = nativeBitDepth === 8 ? 10 : 8
        const crossDepth = metricBasis?.domain === 'sdr' && ['nvenc_h265', 'nvenc_av1', 'x265', 'svt_av1'].includes(encoder)
        const controls = Object.entries(modules.eligibility.OPTIMSTREAM_ENCODER_CONTROLS).filter(([, control]) => control.encoders.includes(encoder))
        const variants = [
          ...(crossDepth ? [{ ...seedPoint, measuredBitDepth: alternateDepth }] : []),
          ...((crossDepth ? [alternateDepth, nativeBitDepth] : [nativeBitDepth])
            .flatMap(measuredBitDepth => controls.filter(([, control]) => !('probeOnDemand' in control)).map(([measuredEncoderControl]) =>
              ({ ...seedPoint, measuredBitDepth, measuredEncoderControl })))),
        ]
        const verifiedControlsByDepth = new Map()
        for (const point of variants) {
          const availableMs = Math.floor(controlDeadline - performance.now())
          if (availableMs <= 0) {
            const row = { ...point, status: 'unverified', reason: 'preflight-budget' }
            controlPreflight.push(row)
            trace?.('control-preflight', row)
            continue
          }
          try {
            // Uses the same encoder flags as a scored probe, but writes no file.
            await smokeControl(point, AbortSignal.timeout(Math.min(12_000, availableMs)))
          } catch (error) {
            const row = { ...point, status: 'unverified',
              reason: error?.message === 'Standalone measurement reached its deadline' ? 'preflight-timeout' : 'encoder-preflight-failed' }
            controlPreflight.push(row)
            trace?.('control-preflight', row)
            continue
          }
          catalogue.push(...baseline.map(({ quality }) => ({ ...point, quality })))
          if (point.measuredEncoderControl) {
            const controls = verifiedControlsByDepth.get(point.measuredBitDepth) ?? []
            controls.push(point.measuredEncoderControl)
            verifiedControlsByDepth.set(point.measuredBitDepth, controls)
          }
          const row = { ...point, status: 'verified-encode' }
          controlPreflight.push(row)
          trace?.('control-preflight', row)
        }
        const depths = [nativeBitDepth, ...(variants.some(point => point.measuredBitDepth === alternateDepth &&
          !point.measuredEncoderControl && catalogue.some(row => policy.candidateEncodingKey(row) === policy.candidateEncodingKey(point))) ? [alternateDepth] : [])]
        const onDemand = controls.filter(([, control]) => 'probeOnDemand' in control).map(([id]) => id)
        for (const measuredBitDepth of new Set([...depths, ...verifiedControlsByDepth.keys()])) {
          const verified = verifiedControlsByDepth.get(measuredBitDepth) ?? []
          const candidates = [...verified, ...(depths.includes(measuredBitDepth) ? onDemand : [])]
          if (!candidates.length) continue
          const combinations = modules.eligibility.enumerateMeasuredEncoderControlCombinations(encoder, candidates, Math.max(2, verified.length))
          for (const measuredEncoderControl of combinations) if (modules.eligibility.measuredEncoderControlNeedsProbe(measuredEncoderControl)) {
            catalogue.push(...baseline.map(point => ({ ...point, measuredBitDepth, measuredEncoderControl })))
          }
        }
      }
      deadline = performance.now() + searchBudgetMs
      signal = AbortSignal.timeout(searchBudgetMs)
    }
    const families = Map.groupBy(catalogue, policy.candidateFamilyKey)
    const commandFor = row => {
      const options = optionsFor(row)
      const device = snapshot.gpus.find(gpu => gpu.id === options.gpuId)
      return modules.command.TranscodeCommandFactory.buildCommandTemplate(device?.vendor, options, analysis, outputExtension)
    }
    const traceScores = (phase, point, result, wallMs) => trace?.('probe-result', { phase, point, probeWallMs: wallMs,
      scores: result.candidates.map(({ samplePaths, ...scores }) => scores), savingsRejections: result.sampledSavingsRejections ?? [] })
    const softwareDecodeByProbe = []
    const measureRows = async (rows, { positions, durationSeconds, preparation, requestSignal, maximumSampleRate, onSourcePrepared, phase = 'tuning' }) => {
      // Local search and audit both submit a single coordinate and visit its windows in planner order.
      const windows = rows.length === 1
        ? measurement.planMeasuredSampleWindows(analysis.durationMs, positions, durationSeconds) : []
      const checks = []
      try {
        const result = await service.measure({
          metricMode,
          inputPath: sourcePath, outputDirectory: directory, durationMs: analysis.durationMs,
          outputExtension, sourcePreparation: preparation, signal: requestSignal, onSourcePrepared,
          onProgress: trace && (stage => trace('probe-stage', { phase, point: policy.candidateEncodingKey(rows[0]), stage })),
          allowSdrBitDepthChange: metricBasis?.domain === 'sdr',
          onSampleScored: trace && (sample => {
            const { sampleIndex, metricBasis, outputBytes, encodingDurationMs, screeningOnly, vmafScores, cambiScores,
              sourceSelfVmaf, sourceCambiMean } = sample
            trace('sample-scores', { phase, point: policy.candidateEncodingKey(rows[0]), sampleIndex, window: windows[sampleIndex],
              model: metricBasis?.model, outputBytes, encodingDurationMs, screeningOnly, vmafScores, cambiScores, sourceSelfVmaf, sourceCambiMean })
          }),
          samplePositions: positions, sampleDurationSeconds: durationSeconds, qualityProfile: approvalUnavailable ? undefined : qualityProfile, retainSamples: false,
          maximumSampleOutputBytesPerSecond: maximumSampleRate,
          candidates: rows.map(row => ({ ...row, ffmpegArgs: commandFor(row) })),
          async validateSample(filePath) {
            const started = performance.now()
            const record = status => {
              const window = windows[checks.length]
              if (window) checks.push({ status, wallMs: performance.now() - started, plannedSampleSeconds: window.durationSeconds })
            }
            try {
              await runner.run('ffmpeg', ['-v', 'error', '-xerror', '-threads', '1', '-i', filePath, '-map', '0:v:0', '-f', 'null', '-'], requestSignal)
              record('passed')
              return []
            } catch {
              requestSignal.throwIfAborted()
              record('failed')
              return ['Sample failed software decode']
            }
          },
        })
        if (metricBasis && ['model', 'domain', 'vmafMaximum', 'qualityContract'].some(field => result.metricBasis?.[field] !== metricBasis[field])) {
          throw new Error('Decoded sample measurement basis differs from the expected scoring route')
        }
        return result
      } finally {
        if (checks.length) {
          const { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth } = rows[0]
          softwareDecodeByProbe.push({ phase, candidate: { encoder, preset, quality, gpuId, measuredRateControlMode, measuredBitDepth },
            windows: checks, ...summarizeSoftwareDecodeChecks(checks) })
        }
      }
    }
    const measured = []
    const sampledSavingsRejections = []
    const measurementCache = { status: 'disabled', reused: 0, saved: 0, writeFailures: 0 }
    let measurementKey, measurementScope
    const searchWindows = measurement.planMeasuredSampleWindows(analysis.durationMs, samplePositions, sampleDurationSeconds)
    // Cached metrics may inform diagnostics only, never approve an output.
    if (approvalUnavailable && !capture && !output && modules.observationStore) {
      trace?.('preflight', { stage: 'measurement-cache-identity' })
      try {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(sourcePath, { signal: AbortSignal.timeout(45_000) })) hash.update(chunk)
        if (!await sourceUnchanged()) throw new Error('source changed while hashing')
        measurementScope = [
          hash.digest('hex'), policy.MEASUREMENT_VERSION, fingerprint, measurementFingerprint,
          metricBasis, searchWindows, outputExtension,
        ]
        measurementKey = optimStreamMeasurementKey(measurementScope)
        measurementCache.status = 'ready'
      } catch {
        measurementCache.status = 'identity-unavailable'
      }
      deadline = performance.now() + searchBudgetMs
      signal = AbortSignal.timeout(searchBudgetMs)
    }
    const startedAt = performance.now()
    let searchTimedOut = false
    const probeTimeouts = []
    const probeWallMsByCandidate = new Map()
    const attempted = new Set()
    const seededCodecs = new Set()
    const codecOf = point => modules.registry.ENCODER_PROBES[point.encoder].codec
    if (measurementKey) {
      const byKey = new Map(catalogue.map(point => [policy.candidateEncodingKey(point), point]))
      let observations = await modules.observationStore.read(measurementKey)
      if (observations.length === 0) {
        // Existing files prove the exact old catalogue and command set, not merely candidate labels.
        const previousScope = createHash('sha256').update(JSON.stringify(measurementScope))
        for (const row of catalogue) previousScope.update(JSON.stringify([policy.candidateEncodingKey(row), commandFor(row)]))
        const prior = await modules.observationStore.read(previousScope.digest('hex'))
        observations = prior.flatMap(observation => {
          const point = byKey.get(policy.candidateEncodingKey(observation.candidate))
          return point ? [{ ...observation, commandFingerprint: optimStreamCommandFingerprint(commandFor(point)) }] : []
        })
        if (observations.length && await sourceUnchanged()) {
          try { await modules.observationStore.write(measurementKey, observations) }
          catch { measurementCache.writeFailures++ }
        }
      }
      for (const { candidate, probeWallMs, commandFingerprint } of observations) {
        const key = policy.candidateEncodingKey(candidate)
        const point = byKey.get(key)
        if (!point || attempted.has(key) || !optimStreamObservationMatches(commandFingerprint, commandFor(point)) ||
          ['model', 'domain', 'vmafMaximum', 'qualityContract'].some(field => candidate.metricBasis?.[field] !== metricBasis[field])) continue
        measured.push({ ...candidate, playbackBlockers: [] })
        if (candidate.measuredEncoderControl && modules.eligibility.measuredEncoderControlNeedsProbe(candidate.measuredEncoderControl)) checkedCombinations.add(policy.candidateFamilyKey(candidate))
        attempted.add(key)
        seededCodecs.add(codecOf(candidate))
        probeWallMsByCandidate.set(key, probeWallMs)
        measurementCache.reused++
      }
      trace?.('measurement-cache', measurementCache)
    }
    trace?.('search-start', { searchBudgetMs, model: metricBasis?.model ?? measurement.VMAF_MODEL_VERSION,
      qualityAcceptanceEvaluated: !approvalUnavailable, catalogueSize: catalogue.length, catalogueCache, targetCodecs, windows: searchWindows,
      families: [...families].map(([key, points]) => ({ key, coordinates: points.length })) })
    const requiresIndependentValidation = !capture && !approvalUnavailable
    const tuningEvidence = searchWindows.map((window, i) => ({ ...window, label: `tuning-${i + 1}` }))
    const auditPlan = requiresIndependentValidation ? independentValidationPlan(
      measurement, analysis.durationMs, [0.25, 0.65, 0.75], sampleDurationSeconds, tuningEvidence,
    ) : undefined
    const currentFrontier = () => approvalUnavailable ? [] : policy.getNonDominatedMeasuredCandidates(qualityProfile, measured, maximumOutputBytesPerSecond)
    const auditPreparation = { samples: [] }
    const audit = auditPlan?.independent && maximumOutputBytesPerSecond !== undefined ? createFinalistAudit({
      signal, keyOf: policy.candidateEncodingKey,
      pickWinner: (previous, next) => policy.selectMeasuredCandidate(qualityProfile, [previous, next], maximumOutputBytesPerSecond),
      async measureOne(candidate) {
        const result = await measureRows([candidate], {
          positions: auditPlan.positions, durationSeconds: sampleDurationSeconds, preparation: auditPreparation, requestSignal: signal, phase: 'audit',
          maximumSampleRate: maximumOutputBytesPerSecond,
        })
        traceScores('audit', candidate, result)
        if (result.sampledSavingsRejections?.length) return { status: 'rejected', reason: 'sampled-projection-proven-no-savings',
          sampledSavingsRejection: result.sampledSavingsRejections[0] }
        const row = result.candidates[0]
        if (!row || row.incompleteMeasurement && !row.qualityRejectedReason && !row.playbackBlockers?.length) {
          return { status: 'insufficient', reason: 'no-comparable-audit-measurement' }
        }
        try {
          policy.selectMeasuredCandidate(qualityProfile, [row], maximumOutputBytesPerSecond)
          return { status: 'passed', measurement: row }
        } catch (error) {
          if (!(error instanceof policy.MeasuredQualityError)) throw error
          return { status: 'rejected', reason: error.decisionStatus, measurement: row }
        }
      },
    }) : undefined
    const presentCodecs = new Set(catalogue.map(codecOf))
    const hasUntriedHardware = () => catalogue.some(row => row.gpuId && !attempted.has(policy.candidateEncodingKey(row)))
    const probeAllocation = (point, hardwarePending) => {
      const remainingCodecSeeds = !capture ? targetCodecs.filter(codec =>
        codec !== codecOf(point) && !seededCodecs.has(codec) && presentCodecs.has(codec)).length : 0
      return { remainingCodecSeeds, shares: Math.max(1 + remainingCodecSeeds, !capture && !point.gpuId && hardwarePending ? 2 : 1) }
    }
    let stoppedForProbeBudget = false
    await measurement.runMeasuredSearchRounds({
      signal,
      nextRound: () => {
        if (capture) {
          const point = catalogue.find(row => !attempted.has(policy.candidateEncodingKey(row)))
          trace?.('search-choice', { reason: point ? 'capture-order' : 'no-eligible-coordinate', point, attempted: attempted.size })
          return point ? [point] : []
        }
        const remainingMs = Math.max(0, deadline - performance.now())
        const hardwarePending = hasUntriedHardware()
        const point = policy.nextOptimStreamProbe(catalogue, measured, attempted, qualityProfile, {
          maximumOutputBytesPerSecond, probeWallMs: probeWallMsByCandidate, objectiveDriven: true,
          timeBudget: {
            remainingMs,
            candidateMs: point => remainingMs / probeAllocation(point, hardwarePending).shares,
            censored: probeTimeouts.map(timeout => ({ point: timeout, waitedMs: timeout.probeBudgetMs })),
          },
          onDecision: choice => {
            stoppedForProbeBudget = choice.reason === 'objective-no-time-fit'
            trace?.('search-choice', { ...choice, attempted: attempted.size, remainingMs })
          },
        })
        return point ? [point] : []
      },
      async measureRound(rows) {
        const [point] = rows
        const { remainingCodecSeeds, shares } = probeAllocation(point, !point.gpuId && hasUntriedHardware())
        attempted.add(policy.candidateEncodingKey(point))
        seededCodecs.add(codecOf(point))
        // Allocation is the same for selecting and for launching a probe.
        const localDeadline = shares > 1 ? createProbeDeadline(signal, () =>
          Math.max(1, Math.floor((deadline - performance.now()) / shares))) : undefined
        if (sourcePreparation.samples.length) localDeadline?.arm()
        const probeSignal = localDeadline?.signal ?? signal
        trace?.('probe-start', { point, attempt: attempted.size, remainingCodecSeeds,
          remainingBudgetMs: Math.max(0, Math.floor(deadline - performance.now())), probeBudgetMs: localDeadline?.budgetMs })
        try {
          const family = policy.candidateFamilyKey(point)
          if (point.measuredEncoderControl && modules.eligibility.measuredEncoderControlNeedsProbe(point.measuredEncoderControl) && !checkedCombinations.has(family)) {
            localDeadline?.arm()
            try {
              await smokeControl(point, AbortSignal.any([probeSignal, AbortSignal.timeout(12_000)]))
              checkedCombinations.add(family)
            } catch {
              if (signal.aborted) throw new Error('Search ended during encoder control verification')
            }
            const check = { point, status: checkedCombinations.has(family) ? 'verified-encode' : 'unverified' }
            combinationChecks.push(check)
            trace?.('combination-preflight', check)
            if (!checkedCombinations.has(family)) return
          }
          const probeStarted = performance.now()
          const result = await measureRows(rows, {
            positions: samplePositions, durationSeconds: sampleDurationSeconds, preparation: sourcePreparation, requestSignal: probeSignal,
            maximumSampleRate: !capture && !approvalUnavailable ? maximumOutputBytesPerSecond : undefined,
            onSourcePrepared: localDeadline ? async () => localDeadline.arm() : undefined,
          })
          const probeWallMs = performance.now() - probeStarted
          probeWallMsByCandidate.set(policy.candidateEncodingKey(point), probeWallMs)
          measured.push(...result.candidates.map(row => capture ? { ...row, probeWallMs } : row))
          sampledSavingsRejections.push(...result.sampledSavingsRejections ?? [])
          traceScores('tuning', point, result, probeWallMs)
          if (measurementKey && await sourceUnchanged()) for (const candidate of result.candidates) {
            if (candidate.incompleteMeasurement || candidate.qualityRejectedReason || candidate.playbackBlockers?.length) continue
            try {
              const { samplePaths, ...observation } = candidate
              await modules.observationStore.upsert(measurementKey, { candidate: observation, probeWallMs,
                commandFingerprint: optimStreamCommandFingerprint(commandFor(candidate)) })
              measurementCache.saved++
            } catch {
              measurementCache.writeFailures++
            }
          }
        } catch (error) {
          const cancelled = error?.name === 'AbortError' || error?.name === 'TimeoutError' ||
            error?.message === 'Standalone measurement reached its deadline'
          trace?.('probe-end', { point, outcome: signal.aborted ? 'search-deadline' : probeSignal.aborted && cancelled ? 'probe-timeout' : 'error',
            probeBudgetMs: localDeadline?.budgetMs })
          if (signal.aborted || !probeSignal.aborted || !cancelled) throw error
          probeTimeouts.push({ ...point, probeBudgetMs: localDeadline?.budgetMs, status: 'probe-timeout' })
        } finally {
          localDeadline?.dispose()
        }
        if (audit) await audit.visit(currentFrontier())
      },
    }).catch(error => {
      if (!signal.aborted) throw error
      searchTimedOut = true
    })
    const resolved = new Set(measured.filter(row => !row.incompleteMeasurement || row.qualityRejectedReason || row.playbackBlockers.length)
      .map(policy.candidateEncodingKey))
    for (const rejection of sampledSavingsRejections) resolved.add(policy.candidateEncodingKey(rejection))
    const partialSearch = searchTimedOut || probeTimeouts.length > 0 || resolved.size !== catalogue.length
    const searchStop = searchTimedOut ? 'measurement-deadline' : stoppedForProbeBudget ? 'no-probe-fits-remaining-budget' : probeTimeouts.length ? 'unscored-probe-timeouts' : partialSearch ? 'unresolved-measurements' : 'configured-catalogue-exhausted'
    const elapsedMs = Math.round(performance.now() - startedAt)
    trace?.('search-stop', { reason: searchStop, searchElapsedMs: elapsedMs, attempted: attempted.size, resolved: resolved.size,
      measured: measured.length, probeTimeouts: probeTimeouts.length, catalogueSize: catalogue.length })
    const after = await lstat(sourcePath, { bigint: true })
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => after[key] !== input[key])) {
      throw new Error('The input changed during measurement; the result was discarded')
    }
    let selected, decision
    if (approvalUnavailable) {
      decision = measured.some(row => !row.incompleteMeasurement) ? 'observed-no-qualification' : 'no-comparable-model-observations'
    } else try {
      selected = policy.selectMeasuredCandidate(qualityProfile, measured, maximumOutputBytesPerSecond)
      decision = maximumOutputBytesPerSecond !== undefined ? 'sample-qualified-unverified-playback' : 'sample-quality-only-unknown-savings'
    } catch (error) {
      if (!(error instanceof policy.MeasuredQualityError)) throw error
      decision = partialSearch ? 'search-incomplete-no-sample-qualifier'
        : sampledSavingsRejections.length ? 'no-quality-and-savings-qualifier-in-sample' : error.decisionStatus
    }
    const observedFrontier = currentFrontier()
    const observedBest = selected
    const bestInBudgetSample = policy.bestInBudgetOptimStreamObservation(measured, maximumOutputBytesPerSecond)
    let validation
    if (auditPlan) {
      validation = !observedBest ? { status: 'not-started-no-observed-qualifier', observations: [] }
        : !auditPlan.independent ? { status: 'insufficient-validation', reason: 'audit-windows-overlap', observations: [] }
        : !audit ? { status: 'insufficient-validation', reason: 'unknown-retained-stream-rate', observations: [] }
        : audit.outcome()
      if (observedBest) {
        selected = validation.winner
        decision = selected ? 'audit-qualified-unverified-playback' : validation.status
      }
    }
    const postAuditSource = await lstat(sourcePath, { bigint: true })
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => postAuditSource[key] !== input[key])) {
      throw new Error('The input changed during validation; the result was discarded')
    }
    const validationSeconds = modules.config.transcoding.sampleDurationSeconds
    const finalOutputPlan = requiresIndependentValidation && output ? independentValidationPlan(measurement, analysis.durationMs,
      [0.20, 0.40, 0.80], validationSeconds, [...tuningEvidence, ...auditPlan.windows.map((window, i) => ({ ...window, label: `audit-${i + 1}` }))]) : undefined
    let encoding
    if (output) {
      const block = localEncodeEvidenceBlocker({ finalOutputPlan, requiresIndependentValidation, validation, partialSearch,
        selected, maximumOutputBytesPerSecond, decision, metricBasis })
      if (block) {
        encoding = { status: 'not-qualified', ...block }
      } else {
        if (await modules.recheckCapabilities() !== fingerprint) {
          throw new Error('Encoder capability snapshot changed since measurement; repeat the search')
        }
        const outputDirectory = path.dirname(output)
        const space = await statfs(outputDirectory, { bigint: true })
        if (space.bavail * space.bsize < input.size) throw new Error('Not enough free space to stage a verified output')
        const encodeScratch = await mkdtemp(path.join(outputDirectory, '.totality-encode-'))
        const staged = path.join(encodeScratch, 'candidate' + outputExtension)
        signal = AbortSignal.timeout(10 * 60_000)
        try {
          const options = optionsFor(selected)
          const device = snapshot.gpus.find(gpu => gpu.id === options.gpuId)
          const template = modules.command.TranscodeCommandFactory.buildCommandTemplate(device?.vendor, options, analysis, outputExtension)
          const command = template.map(arg => arg === '<input>' ? sourcePath : arg === '<output>' ? staged : arg === '-y' ? '-n' : arg)
          await runner.run('ffmpeg', command)
          const stagedStat = await stat(staged, { bigint: true })
          if (stagedStat.size <= 0n || stagedStat.size > input.size) throw new Error('Encoded result is empty or exceeds the original size')
          const stagedMetadata = JSON.parse(await run('ffprobe', ['-v', 'error', ...localInput, '-show_format', '-show_streams', '-of', 'json', staged]))
          const outputAnalysis = modules.parser.parseFFprobeOutput(staged, stagedMetadata)
          modules.verify.verifyPlannedStreams(analysis, outputAnalysis, options, {
            encoder: selected.encoder, expectedAudioCount: analysis.audioTracks.length, expectedSubtitleCount: analysis.subtitleTracks.length,
          })
          if (retainedStreams.length) {
            const dispositionSignature = streams => streams
              .filter(stream => stream.codec_type === 'audio' || stream.codec_type === 'subtitle')
              .map(stream => [stream.codec_type, Object.keys(stream.disposition ?? {}).filter(flag => stream.disposition[flag] === 1).sort()])
            if (JSON.stringify(dispositionSignature(metadata.streams)) !== JSON.stringify(dispositionSignature(stagedMetadata.streams))) {
              throw new Error('Retained audio or subtitle dispositions changed')
            }
            const copyHash = file => runner.run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a?', '-map', '0:s?',
              '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'])
            if ((await copyHash(sourcePath)).trim() !== (await copyHash(staged)).trim()) throw new Error('Retained audio or subtitle packet payloads changed')
          }
          await runner.run('ffmpeg', ['-v', 'error', '-xerror', '-err_detect', 'explode', '-i', staged, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'])
          const heldOutPositions = finalOutputPlan?.positions ?? [0.25, 0.65, 0.75]
          const heldOutWindows = measurement.planMeasuredSampleWindows(analysis.durationMs, heldOutPositions, validationSeconds)
          const overlaps = (a, b) => a.startSeconds < b.startSeconds + b.durationSeconds &&
            b.startSeconds < a.startSeconds + a.durationSeconds
          const heldOut = finalOutputPlan?.independent ?? heldOutWindows.every((window, index) => window.durationSeconds > sampleDurationSeconds &&
            ![...searchWindows, ...heldOutWindows.slice(0, index)].some(previous => overlaps(window, previous)))
          const validationPositions = heldOut ? heldOutPositions : samplePositions
          const quality = await service.verifyOutputQuality({
            sourcePath: sourcePath, outputPath: staged, outputDirectory: encodeScratch,
            durationMs: analysis.durationMs, samplePositions: validationPositions, qualityProfile, signal,
          })
          const finalSource = await lstat(sourcePath, { bigint: true })
          if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => finalSource[key] !== input[key])) throw new Error('The input changed during encoding; verification was discarded')
          await link(staged, output)
          encoding = { status: 'verified-output', output, outputBytes: Number(stagedStat.size), bytesSaved: Number(input.size - stagedStat.size),
            outputQuality: quality, outputQualityPlan: { heldOut, windows: heldOut ? heldOutWindows :
              measurement.planMeasuredSampleWindows(analysis.durationMs, validationPositions, validationSeconds) }, retainedAudio: analysis.audioTracks.length, retainedSubtitles: analysis.subtitleTracks.length }
        } finally {
          await cleanMeasurementDirectory(encodeScratch)
        }
      }
    }
    trace?.('file-result', { decision, qualityAcceptanceEvaluated: !approvalUnavailable,
      finalistStatus: validation?.status, encodingStatus: encoding?.status })
    return {
      evidenceKind: 'local-file-sample', runtimeMeasured: true, hardwareMeasured: measured.some(row => row.gpuId !== undefined),
      measurementVersion: policy.MEASUREMENT_VERSION, searchVersion: policy.OPTIMIZATION_SEARCH_VERSION,
      measurementFingerprint,
      targetCodecs: [...new Set(catalogue.map(row => modules.registry.ENCODER_PROBES[row.encoder].codec))],
      encoderPolicy, hardwareSnapshotFingerprint: fingerprint, hardwareCapabilityQueries: modules.capabilityQueries(), hardwareCapabilityRechecks: modules.capabilityRechecks(),
      qualityProfile, elapsedMs, measurements: measured, selected, decision, encoding, partial: partialSearch,
      ...(capture ? { benchmarkCapture: catalogue } : {}),
      samplePlan: { durationMs: analysis.durationMs, sampleDurationSeconds, samplePositions,
        startsSeconds: searchWindows.map(window => window.startSeconds) },
      retainedRateEvidence,
      savingsBasis: maximumOutputBytesPerSecond === undefined ? 'unknown; retained streams and final mux not measured' : 'sample projection before encode; actual savings are reported only for a verified encoded output',
      maximumOutputBytesPerSecond,
      ...(sampledSavingsRejections.length ? { sampledSavingsRejections } : {}),
      observedFrontier,
      bestInBudgetSample,
      inBudgetTradeoffs: capture ? undefined : policy.inBudgetOptimStreamTradeoffs(measured, maximumOutputBytesPerSecond),
      ...(auditPlan ? { finalistValidation: { plan: auditPlan, ...validation }, observedBest, validatedWinner: validation?.winner } : {}),
      domains: [...families.values()].map(rows => {
        const { encoder, gpuId, preset, measuredRateControlMode, measuredBitDepth, measuredEncoderControl } = rows[0]
        const targetCodec = modules.registry.ENCODER_PROBES[encoder].codec
        const qualities = rows.map(row => row.quality)
        const tested = new Set(measured.filter(row => policy.candidateFamilyKey(row) === policy.candidateFamilyKey(rows[0])).map(row => row.quality))
        const provenOversized = sampledSavingsRejections.filter(row => policy.candidateFamilyKey(row) === policy.candidateFamilyKey(rows[0])).map(row => row.quality)
        return {
          targetCodec, encoder, gpuId, preset, measuredRateControlMode, measuredBitDepth, measuredEncoderControl, measuredQualities: [...tested],
          ...(provenOversized.length ? { sampledSavingsRejectedQualities: provenOversized } : {}),
          unmeasuredQualityCoordinates: qualities.filter(quality => !tested.has(quality) && !provenOversized.includes(quality)),
          stop: tested.size + provenOversized.length === qualities.length ? 'configured-family-exhausted' : 'unscored-coordinates',
        }
      }),
      algorithm: 'OptimStream', algorithmRevision: capture ? 1 : 17, searchBudgetMs, probeTimeouts, catalogueCache, measurementCache,
      sampledSavingsPruning: !capture && !approvalUnavailable && Number.isFinite(maximumOutputBytesPerSecond) && maximumOutputBytesPerSecond > 0,
      catalogueCoverage: {
        total: catalogue.length, attempted: attempted.size, resolved: resolved.size,
        unscoredCount: catalogue.length - resolved.size,
        unavailableCodecs: targetCodecs.filter(codec => !catalogue.some(point => codecOf(point) === codec)),
        stop: searchStop,
      },
      searchScope: approvalUnavailable ? 'read-only score observations; model-specific quality acceptance is not calibrated'
        : 'observed feasible sample frontier only; not an exhaustive or full-file optimum',
      scoringEvidence: metricBasis ?? { model: measurement.VMAF_MODEL_VERSION, domain: '8-bit SDR 4:2:0', qualityContract: 'legacy-audit' },
      ...(approvalUnavailable ? {
        observationChart: measured.map(row => ({ candidate: policy.candidateEncodingKey(row), model: metricBasis.model,
          bytes: row.outputBytes, durationSeconds: row.sampledDurationSeconds, encodeMs: row.encodingDurationMs,
          vmafMean: row.vmafMean, vmafP5: row.vmafP5, cambiMean: row.cambiMean, partial: row.incompleteMeasurement === true })),
        qualityAcceptance: { evaluated: false, reason: 'uncalibrated-model-quality-contract' },
      } : {}),
      ...(!capture ? { controlPreflight, combinationChecks } : {}),
      candidateBitDepths: { nativeSampleDepth: nativeBitDepth, measured: [...new Set(measured.map(row => row.measuredBitDepth).filter(Boolean))], crossDepth: 'not-qualified' },
      sampleSoftwareDecode: {
        scope: 'FFmpeg software check: demux, decode and process overhead; not device playback or throughput',
        ...summarizeSoftwareDecodeChecks(softwareDecodeByProbe.flatMap(probe => probe.windows)), byProbe: softwareDecodeByProbe,
      },
      playbackScope: 'software sample decode only; no device or full-output validation',
      plexPlayback: { directPlay: 'unverified', serverTranscode: 'unverified', reason: 'no Plex server or client playback test' },
      executionScope: output && !approvalUnavailable ? 'read-only input; explicitly requested distinct verified output only' : 'read-only input; isolated temporary samples; no final transcode or publication',
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes(sourcePath)) throw new Error(error.message.replaceAll(sourcePath, '<input>'), { cause: error })
    throw error
  } finally {
    await cleanMeasurementDirectory(directory)
  }
}

/** Search coverage is not output authority: independently validated evidence may outlive a partial search. */
export function localEncodeEvidenceBlocker({
  finalOutputPlan, requiresIndependentValidation, validation, partialSearch, selected, maximumOutputBytesPerSecond, decision, metricBasis,
}) {
  if (metricBasis?.qualityContract === 'uncalibrated') return { reason: 'uncalibrated-model-quality-contract' }
  if (requiresIndependentValidation && !finalOutputPlan) return { reason: 'final-output-validation-plan-unavailable' }
  if (finalOutputPlan && !finalOutputPlan.independent) {
    return { reason: 'final-output-validation-windows-overlap', outputQualityPlan: finalOutputPlan }
  }
  if (!Number.isFinite(maximumOutputBytesPerSecond) || maximumOutputBytesPerSecond <= 0) {
    return { reason: 'unknown or nonpositive retained-stream savings ceiling' }
  }
  if (requiresIndependentValidation && (validation?.status !== 'validated' || !selected || validation.winner !== selected)) {
    return { reason: validation?.reason ?? decision ?? 'insufficient-validation' }
  }
  if (!requiresIndependentValidation && partialSearch) {
    return { reason: 'measurement deadline or probe timeout before search completion' }
  }
  if (!selected) return { reason: decision ?? 'no-measured-qualifier' }
}

/** Folder traversal is explicit, non-recursive and sequential. */
export async function measureLocalFolder(policy, measurement, modules, directory) {
  if (!path.isAbsolute(directory) || /^[/\\]{2}/.test(directory)) {
    throw new Error('--measure-folder requires an absolute local folder path')
  }
  const info = await lstat(directory).catch(error => {
    if (error.code === 'ENOENT') throw new Error('The input folder does not exist')
    throw error
  })
  if (!info.isDirectory()) throw new Error('The folder must be an existing directory, not a link')
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const results = []
  const fileLimit = 8
  let attempted = 0
  for (const entry of entries) {
    if (!entry.isFile() || !supportedFileExtensions.has(path.extname(entry.name).toLowerCase())) {
      results.push({ name: entry.name, status: 'skipped', reason: 'not a supported regular top-level file' })
    } else if (attempted >= fileLimit) {
      results.push({ name: entry.name, status: 'skipped', reason: 'folder job limit reached' })
    } else {
      attempted++
      const source = path.join(directory, entry.name)
      try {
        const result = await measureLocalVideo(policy, measurement, modules, source)
        const status = result.decision === 'unsupported-scoring-domain' ? 'unsupported-scoring-domain' :
          result.decision === 'no-comparable-model-observations' ? 'insufficient-evidence' : 'measured'
        results.push({ name: entry.name, status, result })
      } catch (error) {
        results.push({ name: entry.name, status: 'failed', error: error instanceof Error ? error.message.replaceAll(source, '<input>') : 'File measurement failed' })
      }
    }
  }
  return { evidenceKind: 'local-folder-samples', fileLimit, attempted, results, hardwareCapabilityQueries: modules.capabilityQueries(), partial: results.some(entry => entry.status === 'failed' || entry.status === 'insufficient-evidence' ||
    (entry.result?.decision !== 'observed-no-qualification' && entry.result?.partial) || entry.result?.finalistValidation?.status === 'insufficient-validation' || entry.reason === 'folder job limit reached') ||
    (attempted > 0 && !results.some(entry => entry.status === 'measured')) }
}
