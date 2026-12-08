import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { solveOptimStreamProbe } from '../src/main/services/OptimStreamObjective.ts'
import { optimStreamReportBinding } from './optimization-measure-synthetic.mjs'

const coordinateKey = point => JSON.stringify([point.encoder, point.gpuId, point.preset, point.quality,
  point.measuredBitDepth, point.measuredRateControlMode, point.measuredEncoderControl])

export function readForecastEvidence(report, events) {
  const cap = report.maximumOutputBytesPerSecond
  if (!(Number.isFinite(cap) && cap > 0)) throw new Error('Positive sampled byte rate ceiling required')
  const starts = events.filter(row => row.event === 'search-start')
  if (starts.length > 1) throw new Error('Forecast replay requires one search trace')
  const sourceBinding = optimStreamReportBinding(report, starts[0])
  if (sourceBinding === 'mismatch') throw new Error('Forecast replay source identity or measurement scope does not match the report')
  const rows = events
    .filter(row => row.event === 'probe-result' && row.phase === 'tuning' &&
      row.scores?.length === 1 && Number.isFinite(row.probeWallMs) && row.probeWallMs > 0)
    .map(row => ({ point: row.scores[0], probeMs: row.probeWallMs }))
    .filter(({ point }) => !point.incompleteMeasurement && !point.qualityRejectedReason && !point.playbackBlockers?.length &&
      Number.isFinite(point.vmafP5) && point.vmafP5 >= 0 && point.vmafP5 <= 100 &&
      Number.isFinite(point.outputBytes) && point.outputBytes > 0 &&
      Number.isFinite(point.sampledDurationSeconds) && point.sampledDurationSeconds > 0 &&
      Number.isFinite(point.encodingDurationMs) && point.encodingDurationMs > 0)
  if (new Set(rows.map(({ point }) => coordinateKey(point))).size !== rows.length) throw new Error('Duplicate tuning coordinate in one capture')
  return { cap, sourceBinding, rows, report, start: starts[0] }
}

function evaluate(train, test, catalogue, cap) {
  const metrics = {}
  let unavailable = 0, feasibilityMisses = 0, falseFeasible = 0
  for (const { point, probeMs } of test) {
    const forecast = solveOptimStreamProbe(catalogue, [point], [], train, cap, undefined, false)?.prediction
    if (!forecast) { unavailable++; continue }
    const actualRate = point.outputBytes / point.sampledDurationSeconds
    if ((forecast.outputBytesPerSecond <= cap) !== (actualRate <= cap)) {
      feasibilityMisses++
      if (forecast.outputBytesPerSecond <= cap) falseFeasible++
    }
    const summary = metrics[forecast.support] ??= { count: 0, p5: 0, bytesPerSecond: 0, probeWallMs: 0 }
    summary.count++
    summary.p5 += Math.abs(forecast.p5 - point.vmafP5)
    summary.bytesPerSecond += Math.abs(forecast.outputBytesPerSecond - actualRate)
    summary.probeWallMs += Math.abs(forecast.probeWallMs - probeMs)
  }
  for (const summary of Object.values(metrics)) {
    for (const field of ['p5', 'bytesPerSecond', 'probeWallMs']) summary[field] /= summary.count
  }
  return { train: train.length, test: test.length, unavailable, feasibilityMisses, falseFeasible, meanAbsoluteError: metrics }
}

export function evaluateHeldOutTitles(captures) {
  const groups = Map.groupBy(captures, row => row.title)
  if (groups.size < 3 || [...groups.values()].some(rows => rows.length !== 2)) {
    throw new Error('Require at least three distinct title labels with two captures each')
  }
  const baseline = captures[0]
  const contract = row => JSON.stringify([row.start?.model, row.report.measurementVersion,
    row.report.measurementFingerprint, row.report.hardwareSnapshotFingerprint,
    row.report.grainPolicy, row.report.samplePlan?.sampleDurationSeconds])
  const catalogueKeys = row => JSON.stringify(row.report.benchmarkCapture?.map(coordinateKey).sort())
  if (!baseline.start?.model || !baseline.report.measurementFingerprint || !baseline.report.hardwareSnapshotFingerprint ||
      !baseline.report.benchmarkCapture?.length || baseline.report.benchmarkCaptureMetric !== 'v1' ||
      captures.some(row => row.sourceBinding !== 'exact' || row.report.benchmarkCaptureMetric !== 'v1' ||
        contract(row) !== contract(baseline) || catalogueKeys(row) !== catalogueKeys(baseline))) {
    throw new Error('Require exactly bound v1 captures on one measurement/hardware/policy contract and pinned coordinate set')
  }
  const identities = new Set()
  for (const [title, scenes] of groups) {
    const [a, b] = scenes
    const identity = a.report.sourceIdentity.sha256
    const windows = scenes.map(row => row.start?.windows)
    if (b.report.sourceIdentity.sha256 !== identity || identities.has(identity) ||
        windows.some(value => value?.length !== 1 || !Number.isFinite(value[0].startSeconds))) {
      throw new Error('Title captures require the same source identity, distinct from other title labels, and one window each: ' + title)
    }
    identities.add(identity)
    const duration = a.report.samplePlan.sampleDurationSeconds
    if (!(Number.isFinite(duration) && duration > 0) ||
        Math.abs(windows[0][0].startSeconds - windows[1][0].startSeconds) < duration) {
      throw new Error('Title capture windows must be disjoint: ' + title)
    }
    if (scenes.some(row => row.rows.length < 2 || row.rows.some(({ point }) =>
        !row.report.benchmarkCapture.some(candidate => coordinateKey(candidate) === coordinateKey(point))))) {
      throw new Error('Each scene needs at least two complete observations from its pinned coordinate set: ' + title)
    }
  }
  return { scope: 'leave-one-title-out; recorded coordinates only', calibration: 'unvalidated',
    folds: [...groups].map(([title, scenes]) => {
      const other = captures.filter(row => row.title !== title)
      const trainCount = other.reduce((sum, row) => sum + row.rows.length, 0)
      if (trainCount > 256) throw new Error('Forecast training exceeds 256 observations')
      return { title, scenes: scenes.map(scene => {
        // Train on fractional source-size use, expressed in the held-out scene's cap units.
        const train = other.flatMap(row => row.rows.map(({ point, probeMs }) => ({
          point: { ...point, outputBytes: point.outputBytes / row.cap * scene.cap }, probeMs,
        })))
        return { startSeconds: scene.start.windows[0].startSeconds,
          ...evaluate(train, scene.rows, scene.report.benchmarkCapture, scene.cap),
          pinnedCoordinates: scene.report.benchmarkCapture.length }
      }) }
    }) }
}

async function loadCapture(resultPath, tracePath) {
  const report = JSON.parse(await readFile(resultPath, 'utf8'))
  const events = (await readFile(tracePath, 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  return readForecastEvidence(report, events)
}

async function main(args) {
  const [first, second] = args
  if (!first || !second || args.length !== 2) throw new Error(
    'Usage (Node 26): node scripts/optimstream-forecast-replay.mjs <result.json> <trace.jsonl> | --held-out <manifest.json>')
  if (first === '--held-out') {
    const entries = JSON.parse(await readFile(second, 'utf8'))
    if (!Array.isArray(entries) || entries.some(row => typeof row.title !== 'string' || !row.title.trim() ||
      typeof row.report !== 'string' || typeof row.trace !== 'string')) throw new Error('Expected array of {title, report, trace} entries')
    const captures = await Promise.all(entries.map(async row => ({ title: row.title,
      ...await loadCapture(resolve(dirname(second), row.report), resolve(dirname(second), row.trace)) })))
    return evaluateHeldOutTitles(captures)
  }
  const { cap, rows, sourceBinding } = await loadCapture(first, second)
  if (rows.length < 4 || rows.length > 256) throw new Error('Replay requires 4–256 complete observations')
  const middle = Math.floor(rows.length / 2)
  return { scope: 'chronological; recorded coordinates only', sourceBinding,
    ...evaluate(rows.slice(0, middle), rows.slice(middle), rows.map(row => row.point), cap) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2))
}
