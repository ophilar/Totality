import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
import path from 'node:path'

const execute = promisify(execFile)
const run = (binary, args, cwd) => execute(binary, args, { cwd, maxBuffer: 64 * 1024 * 1024 })

/** Select disjoint evaluation windows outside the production sample intervals. */
export function independentWindows(duration, productionPositions, sampleDuration, count = 2) {
  if (!Number.isFinite(duration) || duration <= 0 || !productionPositions.length || !Number.isFinite(sampleDuration) || sampleDuration <= 0) throw new Error('Invalid sampling geometry')
  const length = Math.min(sampleDuration, duration / productionPositions.length)
  const occupied = productionPositions.map(position => {
    const start = Math.max(0, Math.min(duration - length, duration * position - length / 2))
    return [start, start + length]
  }).sort((a, b) => a[0] - b[0])
  const gaps = []
  let end = 0
  for (const [start, stop] of occupied) {
    if (start > end) gaps.push([end, start])
    end = Math.max(end, stop)
  }
  if (end < duration) gaps.push([end, duration])
  // Leave a second on each boundary for seek/frame rounding.
  return gaps.map(([start, stop]) => [start + 1, stop - 1])
    .filter(([start, stop]) => stop - start >= 2)
    .sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]) || a[0] - b[0])
    .slice(0, count).map(([start, stop]) => {
      const durationSeconds = Math.min(sampleDuration, stop - start)
      return { startSeconds: (start + stop - durationSeconds) / 2, durationSeconds }
    }).sort((a, b) => a.startSeconds - b.startSeconds)
}

async function inspect(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file])
  return JSON.parse(stdout)
}

/** Every accepted sample must carry complete, matching measured evidence. */
export function assertAcceptedBenchmarkSample(plan, cache, sourceSha256, gate) {
  if (plan?.decisionStatus !== 'sample_required') return
  const selected = plan.params?.measuredCandidate
  assert.ok(selected && cache?.complete && cache.sourceSha256 === sourceSha256 &&
    selected.vmafMean >= gate.vmafMean && selected.vmafP5 >= gate.vmafP5 &&
    selected.cambiMean <= gate.cambiMean && !selected.incompleteMeasurement &&
    !selected.qualityRejectedReason && !selected.playbackBlockers?.length && plan.estimatedSavingsBytes > 0,
    'Accepted sample lacks matching complete quality and savings evidence')
}

export function classifyBenchmarkArm(arm) {
  if (arm.taskStatus !== 'completed' || arm.decision === 'measurement_failed') return 'failed'
  switch (arm.decision) {
    case 'sample_required': return 'accepted'
    case 'actionable': return 'nonEncoding'
    case 'already_optimized': return 'preserved'
    case 'incompatible':
    case 'quality_threshold_unmet':
    case 'no_positive_savings':
    case 'no_savings': return 'rejected'
    default: return 'unavailable'
  }
}

export function summarizeBenchmarkArms(arms) {
  const counts = { arms: arms.length, accepted: 0, nonEncoding: 0, preserved: 0, rejected: 0, failed: 0, unavailable: 0 }
  for (const arm of arms) counts[classifyBenchmarkArm(arm)]++
  return counts
}

export function compareBenchmarkMeasurements(empty, learned) {
  const comparable = empty.taskStatus === 'completed' && learned.taskStatus === 'completed' &&
    empty.complete && learned.complete && empty.cacheKey && learned.cacheKey && empty.cacheKey !== learned.cacheKey &&
    empty.capabilityFingerprint && empty.capabilityFingerprint === learned.capabilityFingerprint &&
    empty.expectedCalibrationFingerprint && learned.expectedCalibrationFingerprint &&
    empty.expectedCalibrationFingerprint !== learned.expectedCalibrationFingerprint &&
    empty.calibrationFingerprint === empty.expectedCalibrationFingerprint &&
    learned.calibrationFingerprint === learned.expectedCalibrationFingerprint &&
    ![empty, learned].some(arm => ['failed', 'unavailable'].includes(classifyBenchmarkArm(arm)))
  return {
    comparable: Boolean(comparable),
    candidates: comparable && Number.isFinite(empty.candidateCount) && Number.isFinite(learned.candidateCount)
      ? learned.candidateCount - empty.candidateCount : null,
    elapsedMs: comparable ? learned.elapsedMs - empty.elapsedMs : null,
  }
}

/** Compare observed candidate identities, not merely the published prior or selected output. */
export function compareBenchmarkSearch(empty, learned, sourceSha256) {
  if (!compareBenchmarkMeasurements(empty, learned).comparable || !sourceSha256 ||
      [empty, learned].some(arm => arm.measurementSourceSha256 !== sourceSha256)) return { status: 'unavailable' }
  const sequence = arm => {
    if (!Array.isArray(arm.candidates) || !arm.candidates.length || arm.candidateCount !== arm.candidates.length) return undefined
    if (arm.candidates.some(candidate => !candidate || typeof candidate.encoder !== 'string' || !candidate.encoder ||
      typeof candidate.preset !== 'string' || !candidate.preset || !Number.isInteger(candidate.quality) ||
      (candidate.gpuId !== undefined && typeof candidate.gpuId !== 'string'))) return undefined
    return arm.candidates.map(candidate => JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset, candidate.quality]))
  }
  const baseline = sequence(empty), prior = sequence(learned)
  if (!baseline || !prior) return { status: 'unavailable' }
  const firstDifference = baseline.findIndex((identity, index) => identity !== prior[index])
  const divergence = firstDifference >= 0 ? firstDifference : baseline.length !== prior.length ? baseline.length : null
  return { status: divergence === null ? 'unchanged' : 'changed', firstProbeChanged: baseline[0] !== prior[0], firstDifferenceIndex: divergence }
}

/** Distinguish exact applicability from an observed change in search or output. */
export function compareBenchmarkApplicability(empty, learned, sourceSha256) {
  const unavailable = { status: 'unavailable' }
  if (compareBenchmarkSearch(empty, learned, sourceSha256).status === 'unavailable') return unavailable
  const baseline = empty.calibrationApplicability, prior = learned.calibrationApplicability
  const familyKey = candidate => JSON.stringify([candidate.encoder, candidate.gpuId ?? null, candidate.preset])
  const valid = evidence => evidence && /^[a-f0-9]{64}$/.test(evidence.scopeFingerprint ?? '') &&
    Number.isInteger(evidence.scopeMatchedCount) && evidence.scopeMatchedCount >= 0 &&
    Number.isInteger(evidence.scopedPriorCount) && evidence.scopedPriorCount >= 0 && evidence.scopedPriorCount <= evidence.scopeMatchedCount &&
    Number.isFinite(evidence.maximumOutputBytesPerSecond) && evidence.rateLimits && typeof evidence.rateLimits === 'object' &&
    !Array.isArray(evidence.rateLimits) && Object.values(evidence.rateLimits).every(value => Number.isFinite(value) && value > 0) &&
    Array.isArray(evidence.eligibleSeeds) && evidence.eligibleSeeds.length <= evidence.scopedPriorCount &&
    evidence.eligibleSeeds.every(seed => seed && typeof seed.encoder === 'string' && seed.encoder &&
      typeof seed.preset === 'string' && seed.preset && Number.isInteger(seed.quality) &&
      (seed.gpuId === undefined || typeof seed.gpuId === 'string')) &&
    new Set(evidence.eligibleSeeds.map(familyKey)).size === evidence.eligibleSeeds.length
  if (!valid(baseline) || !valid(prior) || baseline.scopeMatchedCount !== 0 || baseline.scopedPriorCount !== 0 ||
    baseline.scopeFingerprint !== prior.scopeFingerprint || baseline.maximumOutputBytesPerSecond !== prior.maximumOutputBytesPerSecond ||
    JSON.stringify(Object.entries(baseline.rateLimits).sort()) !== JSON.stringify(Object.entries(prior.rateLimits).sort())) return unavailable
  const observedSeedCount = prior.eligibleSeeds.filter(seed => {
    const first = learned.candidates.find(candidate => familyKey(candidate) === familyKey(seed))
    return first?.quality === seed.quality
  }).length
  const status = prior.eligibleSeeds.length ? 'applicable' : !prior.scopeMatchedCount ? 'no_exact_scope' :
    !prior.scopedPriorCount ? 'outside_rate_envelope' : 'no_eligible_seed'
  return { status, scopeMatchedCount: prior.scopeMatchedCount, scopedPriorCount: prior.scopedPriorCount,
    eligibleSeedCount: prior.eligibleSeeds.length, observedSeedCount }
}

function mean(values) { return values.reduce((sum, value) => sum + value, 0) / values.length }

/** Independent CLI metric check, intentionally outside the production sampler.
 * Reference transformations require a separately validated reference pipeline. */
export async function evaluateBenchmarkOutput({ source, output, directory, sampling, gate, options, targetCodec }) {
  await mkdir(directory, { recursive: true })
  const started = performance.now()
  const [sourceInfo, outputInfo] = await Promise.all([inspect(source), inspect(output)])
  const reference = sourceInfo.streams.find(stream => stream.codec_type === 'video')
  const encoded = outputInfo.streams.find(stream => stream.codec_type === 'video')
  assert.ok(reference && encoded, 'Expected source and output video streams')
  assert.equal(encoded.codec_name, targetCodec)
  // Decode the entire selected video and all output audio streams. Production
  // verifies retained subtitle and attachment mappings before publication.
  await run('ffmpeg', ['-v', 'error', '-xerror', '-err_detect', 'explode', '-i', output, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'])
  const base = { fullDecode: 'passed', sourceInfo, outputInfo }
  if (options.targetConversion?.videoFilter || options.targetConversion?.inputArgs?.length || options.targetHdrFormat ||
      ['width', 'height', 'pix_fmt', 'color_space', 'color_transfer', 'color_primaries', 'color_range'].some(key =>
        reference[key] && reference[key] !== 'unknown' && reference[key] !== encoded[key])) {
    return { ...base, status: 'unavailable', reason: 'Independent reference transform or format normalization needs validation', elapsedMs: Math.round(performance.now() - started) }
  }
  const duration = Number(reference.duration ?? sourceInfo.format.duration)
  const windows = independentWindows(duration, sampling.positions, sampling.durationSeconds)
  if (!windows.length) return { ...base, status: 'unavailable', reason: 'No independent nonoverlapping quality windows', elapsedMs: Math.round(performance.now() - started) }
  const vmaf = [], cambi = [], evidence = []
  const precision = stream => {
    const [n, d] = String(stream.time_base).split('/').map(Number)
    return n / d
  }
  const tolerance = precision(reference) + precision(encoded) + 0.000001
  assert.ok(Number.isFinite(tolerance) && tolerance > 0, 'Missing stream timestamp precision')
  for (const [index, window] of windows.entries()) {
    const logName = 'window-' + index + '.json'
    const filter = `trim=duration=${window.durationSeconds},setpts=PTS-STARTPTS`
    // Capture timing before frame-index synchronization. VMAF/CAMBI then score
    // the same decoded frames, not interpolated or repeated frames.
    const graph = `[0:v:0]${filter},showinfo@distorted,settb=AVTB,setpts=N[d];[1:v:0]${filter},showinfo@reference,settb=AVTB,setpts=N[r];[d][r]libvmaf=model=version=vmaf_v1.0.16_3d0h:shortest=1:repeatlast=0:feature=name=cambi:log_fmt=json:log_path=${logName}[score]`
    const { stderr } = await run('ffmpeg', ['-hide_banner', '-v', 'info', '-ss', String(window.startSeconds), '-i', output,
      '-ss', String(window.startSeconds), '-i', source, '-filter_complex', graph, '-map', '[score]', '-fps_mode', 'passthrough', '-an', '-sn', '-f', 'null', '-'], directory)
    const timestamps = name => stderr.split('\n').filter(line => line.includes('showinfo@' + name)).flatMap(line => {
      const match = /\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*([-+\d.eE]+)/.exec(line)
      return match ? [Number(match[1])] : []
    })
    const original = timestamps('reference'), actual = timestamps('distorted')
    assert.ok(original.length && original.length === actual.length && original.every((value, frame) =>
      Number.isFinite(value) && Number.isFinite(actual[frame]) && Math.abs((value - original[0]) - (actual[frame] - actual[0])) <= tolerance),
      'Independent reference and output frame timing mismatch')
    const log = JSON.parse(await readFile(path.join(directory, logName), 'utf8'))
    assert.equal(log.frames.length, original.length, 'Independent metric frame coverage mismatch')
    const scores = log.frames.map(frame => frame.metrics.vmaf)
    const banding = log.frames.map(frame => frame.metrics.cambi)
    assert.ok([...scores, ...banding].every(Number.isFinite), 'Incomplete independent frame metrics')
    vmaf.push(...scores)
    cambi.push(...banding)
    evidence.push({ ...window, frames: scores.length, vmafMean: mean(scores), cambiMean: mean(banding), log: logName })
  }
  const sorted = [...vmaf].sort((a, b) => a - b)
  const metrics = { vmafMean: mean(vmaf), vmafP5: sorted[Math.floor(sorted.length * 0.05)], cambiMean: mean(cambi), frameCount: vmaf.length }
  const passed = metrics.vmafMean >= gate.vmafMean && metrics.vmafP5 >= gate.vmafP5 && metrics.cambiMean <= gate.cambiMean
  return { ...base, status: passed ? 'passed' : 'quality_failed', windows: evidence, metrics, elapsedMs: Math.round(performance.now() - started) }
}
