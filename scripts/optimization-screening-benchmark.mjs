import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, readdir, rm, rmdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const sum = values => values.reduce((left, right) => left + right, 0)
function median(values) {
  const ordered = values.toSorted((left, right) => left - right)
  return (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2
}
const spread = values => ({ median: median(values), min: Math.min(...values), max: Math.max(...values) })

export async function benchmarkPrefixScoring(policy, measurement) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'totality-screening-'))
  const signal = AbortSignal.timeout(60_000)
  const run = async (binary, args, requestSignal = signal, cwd) => {
    const { stdout, stderr } = await execute(binary, ['-filter_threads', '1', '-filter_complex_threads', '1', ...args],
      { maxBuffer: 4 * 1024 * 1024, signal: requestSignal, cwd, windowsHide: true })
    return stdout + stderr
  }
  const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex')
  try {
    const source = path.join(root, 'source.mkv')
    const durationMs = 6000, samplePositions = [0.25, 0.75], sampleDurationSeconds = 2
    const plan = measurement.planMeasuredSampleWindows(durationMs, samplePositions, sampleDurationSeconds)
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
      '-t', '6', '-c:v', 'ffv1', '-threads', '1', source])
    const sourcePreparation = { samples: [] }
    const scenarios = []
    for (const scenario of ['qualified', 'hard-reject']) {
      const ffmpegArgs = [
        '-v', 'error', '-i', '<input>', '-map', '0:v:0',
        ...(scenario === 'hard-reject' ? ['-vf', 'gblur=sigma=10'] : []),
        '-c:v', 'libx265', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
        '-x265-params', 'pools=1:frame-threads=1:log-level=error', '<output>',
      ]
      const files = []
      for (const [index, window] of plan.entries()) {
        const file = path.join(root, scenario + '-' + index + '.mkv')
        const startedAt = performance.now()
        await run('ffmpeg', measurement.buildMeasuredCandidateArgs(ffmpegArgs, source, file, window))
        files.push({ file, encodeMs: performance.now() - startedAt, sha256: await hash(file) })
      }
      scenarios.push({ scenario, files, ffmpegArgs, pairs: [] })
    }
    const measure = async (scenario, prefix) => {
      const libvmafMs = []
      const usedArtifactIndexes = []
      const prefixRuns = []
      const actual = {
        async run(binary, args, requestSignal, cwd) {
          // The scorer gets the exact same pre-encoded candidate artifacts.
          // Copy only replaces candidate encoding for this benchmark; not scoring.
          if (args.includes('libx265')) {
            const start = Number(args[args.indexOf('-ss') + 1])
            const index = plan.findIndex(window => window.startSeconds === start)
            if (index < 0) throw new Error('Unexpected fixed benchmark window')
            const artifact = scenario.files[index]
            await copyFile(artifact.file, args.at(-1))
            if (await hash(args.at(-1)) !== artifact.sha256) throw new Error('Benchmark candidate bytes differ')
            usedArtifactIndexes.push(index)
            return ''
          }
          const graph = args[args.indexOf('-filter_complex') + 1]
          if (!args.includes('-filter_complex') || !graph.includes('libvmaf=')) return run(binary, args, requestSignal, cwd)
          const since = performance.now()
          const output = await run(binary, args, requestSignal, cwd)
          libvmafMs.push(performance.now() - since)
          prefixRuns.push(graph.includes('trim=end_frame='))
          return output
        },
      }
      const service = new measurement.MeasuredOptimizationService(actual, { skipPreliminaryScoring: !prefix })
      // Warm capability probes and source controls equally before measured trials.
      await service.getMeasurementFingerprint()
      const startedAt = performance.now()
      const { candidates: [candidate] } = await service.measure({
        metricMode: 'legacy-audit',
        inputPath: source, outputDirectory: root, durationMs, signal, sourcePreparation,
        samplePositions, sampleDurationSeconds, qualityProfile: 'balanced', retainSamples: false,
        candidates: [{ encoder: 'x265', preset: 'medium', quality: 18, ffmpegArgs: scenario.ffmpegArgs }],
      })
      const pathWallMs = performance.now() - startedAt
      let decision = 'qualified'
      try { policy.selectMeasuredCandidate('balanced', [candidate]) }
      catch (error) {
        if (!(error instanceof policy.MeasuredQualityError)) throw error
        decision = error.decisionStatus
      }
      return {
        pathWallMs, rawLibvmafMs: sum(libvmafMs), scoringInvocations: libvmafMs.length,
        prefixInvocations: prefixRuns.filter(Boolean).length, usedArtifactIndexes, decision,
        sampleQuality: decision === 'qualified' ? [candidate.vmafMean, candidate.vmafP5, candidate.cambiMean] : null,
      }
    }
    // One warmup per arm/scenario; gather four counterbalanced adjacent pairs.
    for (const scenario of scenarios) for (const prefix of [true, false]) await measure(scenario, prefix)
    for (let repeat = 0; repeat < 4; repeat++) {
      for (const [index, scenario] of scenarios.entries()) {
        const first = (repeat + index) % 2 === 0
        const a = await measure(scenario, first)
        const b = await measure(scenario, !first)
        scenario.pairs.push({ order: first ? 'prefix-first' : 'full-first', prefix: first ? a : b, full: first ? b : a })
      }
    }
    return {
      evidenceKind: 'paired-scoring-synthetic-cpu',
      deltaDefinition: 'prefix strategy minus full-only; path wall excludes actual encode, includes artifact copy, decode/score and workflow',
      samplePlan: plan,
      scenarios: scenarios.map(({ scenario, files, pairs }) => ({
        scenario, pairs, artifactSha256: files.map(file => file.sha256), fixtureEncodeMs: files.map(file => file.encodeMs),
        decisionsAgree: pairs.every(pair => pair.prefix.decision === pair.full.decision &&
          JSON.stringify(pair.prefix.sampleQuality) === JSON.stringify(pair.full.sampleQuality)),
        windowUsageAgrees: pairs.every(pair => JSON.stringify(pair.prefix.usedArtifactIndexes) === JSON.stringify(pair.full.usedArtifactIndexes)),
        pathDeltaMs: spread(pairs.map(({ prefix, full }) => prefix.pathWallMs - full.pathWallMs)),
        libvmafDeltaMs: spread(pairs.map(({ prefix, full }) => prefix.rawLibvmafMs - full.rawLibvmafMs)),
      })),
    }
  } finally {
    for (const entry of await readdir(root)) await rm(path.join(root, entry), { force: true })
    await rmdir(root)
  }
}

