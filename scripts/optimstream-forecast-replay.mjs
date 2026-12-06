import { readFile } from 'node:fs/promises'
import { solveOptimStreamProbe } from '../src/main/services/OptimStreamObjective.ts'

const [resultPath, tracePath] = process.argv.slice(2)
if (!resultPath || !tracePath || process.argv.length !== 4) throw new Error(
  'Usage (Node 26): node scripts/optimstream-forecast-replay.mjs <result.json> <trace.jsonl>')
const { maximumOutputBytesPerSecond: cap } = JSON.parse(await readFile(resultPath, 'utf8'))
if (!(Number.isFinite(cap) && cap > 0)) throw new Error('Positive sampled byte rate ceiling required')
const rows = (await readFile(tracePath, 'utf8')).split(/\r?\n/).filter(line => line.startsWith('{'))
  .map(line => JSON.parse(line))
  .filter(row => row.event === 'probe-result' && row.phase === 'tuning' &&
    row.scores?.length === 1 && Number.isFinite(row.probeWallMs) && row.probeWallMs > 0)
  .map(row => ({ point: row.scores[0], probeMs: row.probeWallMs }))
  .filter(({ point }) => !point.incompleteMeasurement && !point.qualityRejectedReason && !point.playbackBlockers?.length)
if (rows.length < 4 || rows.length > 256) throw new Error('Replay requires 4–256 complete observations')
const middle = Math.floor(rows.length / 2)
const train = rows.slice(0, middle)
const test = rows.slice(middle)
const catalogue = rows.map(row => row.point)
const metrics = {}
let unavailable = 0
for (const { point, probeMs } of test) {
  const forecast = solveOptimStreamProbe(catalogue, [point], [], train, cap, undefined, false)?.prediction
  if (!forecast) { unavailable++; continue }
  const summary = metrics[forecast.support] ??= { count: 0, p5: 0, bytesPerSecond: 0, probeWallMs: 0 }
  summary.count++
  summary.p5 += Math.abs(forecast.p5 - point.vmafP5)
  summary.bytesPerSecond += Math.abs(forecast.outputBytesPerSecond - point.outputBytes / point.sampledDurationSeconds)
  summary.probeWallMs += Math.abs(forecast.probeWallMs - probeMs)
}
for (const summary of Object.values(metrics)) {
  for (const field of ['p5', 'bytesPerSecond', 'probeWallMs']) summary[field] /= summary.count
}
console.log(JSON.stringify({ scope: 'same-title chronological; recorded coordinates only', train: train.length,
  test: test.length, unavailable, meanAbsoluteError: metrics }, null, 2))
