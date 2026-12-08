import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createCandidatePacketCollisionObserver } from '@main/services/CandidatePacketCollisionObserver'
import * as searchPolicy from '@main/services/MeasuredOptimizationPolicy'
import * as noiseDetector from '@main/services/SourceNoiseDetector'
import { finalistValidationReserveMs } from '@main/services/OptimizationFinalistValidation.mjs'
import type { MeasuredCandidateSample } from '@main/services/MeasuredOptimizationPolicy'

function sample(patch: Partial<MeasuredCandidateSample> = {}): MeasuredCandidateSample {
  return {
    encoder: 'nvenc_h265', gpuId: 'test-gpu', preset: 'p6', quality: 10, sampleIndex: 0,
    outputBytes: 300, sampledDurationSeconds: 30, encodingDurationMs: 5,
    vmafScores: [90, 92], cambiScores: [1, 2], sourceSelfVmaf: 100, sourceCambiMean: 1,
    samplePath: 'sample-10-0.mkv', screeningOnly: false, ...patch,
  }
}

describe('fresh candidate sample packet collision telemetry', () => {
  it('reports only an exact same-family, same-window packet match and compares one pair per search', async () => {
    const probe = vi.fn(async () => ({ digest: 'same-packets', packetCount: 2 }))
    const { observeWindow: observe } = createCandidatePacketCollisionObserver(probe)
    await expect(observe(sample())).resolves.toBeUndefined()
    await expect(observe(sample({ quality: 14, samplePath: 'sample-14-0.mkv' }))).resolves.toEqual({
      quality: 14, equivalentQuality: 10, sampleIndex: 0, packetCount: 2,
    })
    await expect(observe(sample({ quality: 18, samplePath: 'sample-18-0.mkv' }))).resolves.toBeUndefined()
    expect(probe.mock.calls).toEqual([['sample-14-0.mkv'], ['sample-10-0.mkv']])
  })

  it.each([
    { gpuId: undefined }, { gpuId: 'other-gpu' }, { preset: 'p7' }, { sampleIndex: 1 },
    { screeningOnly: true }, { vmafScores: [91, 92] }, { cambiScores: [1, 3] },
  ])('does not compare non-equivalent score windows: %j', async patch => {
    const probe = vi.fn(async () => ({ digest: 'same-packets', packetCount: 2 }))
    const { observeWindow: observe } = createCandidatePacketCollisionObserver(probe)
    await observe(sample())
    await expect(observe(sample({ quality: 14, samplePath: 'different.mkv', ...patch }))).resolves.toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
  })

  it.each([undefined, { digest: 'other-packets', packetCount: 2 }, { digest: 'same-packets', packetCount: 3 }])(
    'never reports a collision for unavailable or conflicting packet evidence: %j', async other => {
      const probe = vi.fn().mockResolvedValueOnce({ digest: 'same-packets', packetCount: 2 }).mockResolvedValueOnce(other)
      const { observeWindow: observe } = createCandidatePacketCollisionObserver(probe)
      await observe(sample())
      await expect(observe(sample({ quality: 14, samplePath: 'sample-14-0.mkv' }))).resolves.toBeUndefined()
      await expect(observe(sample({ quality: 18, samplePath: 'sample-18-0.mkv' }))).resolves.toBeUndefined()
      expect(probe).toHaveBeenCalledTimes(2)
    },
  )
})

const { logs } = vi.hoisted(() => ({ logs: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('@main/services/LoggingService', () => ({ getLoggingService: () => logs }))

// This integration fixture builds an actual NVIDIA command. The observer's pure
// packet-evidence tests above and below remain platform-independent.
it.runIf(process.platform === 'win32' || process.platform === 'linux').each([{ complete: false, deadline: false, noFit: false }, { complete: true, deadline: false, noFit: false },
  { complete: false, deadline: true, noFit: false }, { complete: false, deadline: false, noFit: true }])(
  'preserves packet evidence and resumability (complete windows: $complete, deadline: $deadline, no fit: $noFit)', async ({ complete, deadline, noFit }) => {
  logs.info.mockClear()
  const { TranscodingService } = await import('@main/services/TranscodingService')
  const { getMediaFileAnalyzer } = await import('@main/services/MediaFileAnalyzer')
  const directory = await mkdtemp(path.join(tmpdir(), 'totality-packet-observer-test-'))
  const service = new TranscodingService()
  const fingerprint = vi.spyOn(service['measuredOptimizationService'], 'getMeasurementFingerprint').mockResolvedValue('fixture-measurement')
  const noise = vi.spyOn(noiseDetector, 'detectSourceNoise').mockResolvedValue({
    version: 3, estimator: 'ffmpeg-bitplanenoise', status: 'unavailable', bitDepth: null, windows: [], reason: 'fixture',
  })
  const probe = vi.spyOn(getMediaFileAnalyzer(), 'getGeneratedSampleVideoPacketIdentity')
    .mockResolvedValue({ digest: 'fixture-packets', packetCount: 2 })
  const fixture = 'synthetic optimization sample; no video is opened'
  const digest = createHash('sha256').update(fixture).digest('hex')
  const persisted = vi.fn(async () => digest)
  const checkpoint = vi.fn(async (_candidates: searchPolicy.MeasuredCandidate[], _complete: boolean) => {})
  const timer = new AbortController()
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal)
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => deadline &&
    ms === searchPolicy.OPTIMSTREAM_DEFAULT_SEARCH_BUDGET_MS - finalistValidationReserveMs(searchPolicy.OPTIMSTREAM_DEFAULT_SEARCH_BUDGET_MS) ? timer.signal : originalTimeout(ms))
  // Select exact legal coordinates to exercise packet evidence, independently of optimizer preference.
  const choose = vi.spyOn(searchPolicy, 'nextOptimStreamProbeAsync').mockImplementation(async (_, catalogue, measured, attempted, options) => {
    if (noFit && attempted.size) {
      options?.onDecision?.({ reason: 'objective-no-time-fit', pending: catalogue.length - attempted.size, observations: measured.length })
      return undefined
    }
    return catalogue.find(point => point.preset === 'p6' && point.quality === (attempted.size === 0 ? 18 : 10) &&
      point.measuredBitDepth === 8 && !point.measuredRateControlMode && !point.measuredEncoderControl)
  })
  try {
    const source = path.join(directory, 'fixture-input.mkv')
    const output = path.join(directory, 'samples')
    await writeFile(source, 'synthetic metadata fixture; no video is opened')
    vi.spyOn(service, 'getCapabilities').mockResolvedValue({
      gpus: [{ id: 'test-gpu', vendor: 'NVIDIA', encoderDeviceSelector: { kind: process.platform === 'win32' ? 'directx' : 'nvenc', index: 0 } }],
      deviceEncoders: { 'test-gpu': ['nvenc_h265'] }, selectedGpuId: 'test-gpu', snapshotFingerprint: 'synthetic-capability-fixture',
    } as Awaited<ReturnType<typeof service.getCapabilities>>)
    vi.spyOn(service, 'getPlanningAnalysis' as keyof TranscodingService).mockResolvedValue({
      success: true, filePath: source, durationMs: 120000, fileSizeBytes: 1000,
      video: { codec: 'h264', width: 1920, height: 1080, bitDepth: 8, frameRate: 24, hdrFormat: 'SDR', bitrateKbps: 4000 },
      audioTracks: [], subtitleTracks: [],
    } as never)
    const measure = vi.spyOn(service['measuredOptimizationService'], 'measure')
      .mockImplementation(async request => {
        if (deadline && persisted.mock.calls.length) {
          timer.abort(new DOMException('test search deadline', 'TimeoutError'))
          request.signal?.throwIfAborted()
        }
        const candidate = request.candidates[0]
        const timing = { frames: 2, timestamps: [0, 1], timestampPrecisionSeconds: 0.001 }
        request.sourcePreparation!.samples = [0, 1, 2].map(() => ({
          source: { ...timing, durationSeconds: 30 }, reference: timing,
          sourceSelfVmaf: 100, sourceCambiMean: 1,
        }))
        const samplePaths = []
        for (const sampleIndex of (complete ? [0, 1, 2] : [0])) {
          const samplePath = path.join(output, 'sample-' + candidate.quality + '-' + sampleIndex + '.mkv')
          await writeFile(samplePath, fixture)
          samplePaths.push(samplePath)
          await request.onSampleMeasured?.(sample({ ...candidate, vmafScores: [85, 85], samplePath, sampleIndex }))
        }
        return {
          candidates: [{ ...candidate, samplePaths, vmafMean: 85, vmafP5: 85, incompleteMeasurement: !complete, qualityRejectedReason: 'below gate' }],
          vmafAvailable: true, cambiAvailable: true,
        }
      })
    await expect(service.selectMeasuredParameters(source, {
      targetCodec: 'hevc', qualityProfile: 'balanced', encoderPolicy: 'automatic', measurementCandidateBudget: 2,
    }, output, undefined, undefined, checkpoint, [], false, [], persisted, undefined, undefined, {
      preflightId: 'preflight_fixture', batchId: 'batch_fixture', mediaItemId: 1, activeCalibration: [],
    }, createHash('sha256').update('synthetic metadata fixture; no video is opened').digest('hex'))).rejects.toMatchObject({ decisionStatus: 'quality_threshold_unmet' })
    expect(measure).toHaveBeenCalledTimes(noFit ? 1 : 2)
    if (deadline || noFit) {
      expect(checkpoint).toHaveBeenCalledTimes(1)
      expect(checkpoint.mock.calls[0][0]).toHaveLength(1)
      expect(checkpoint.mock.calls[0][1]).toBe(false)
      return
    }
    expect(persisted).toHaveBeenCalledTimes(complete ? 6 : 2)
    expect(probe).toHaveBeenCalledTimes(complete ? 8 : 2)
    expect(persisted.mock.invocationCallOrder[complete ? 3 : 1]).toBeLessThan(Math.min(...probe.mock.invocationCallOrder))
    expect(logs.info).toHaveBeenCalledWith('[TVOptimization]', 'Same video packets observed in one scored hardware window', expect.objectContaining({
      quality: 10, equivalentQuality: 18, sampleIndex: 0, packetCount: 2, scope: 'sample-window-only', fullPlanIdentity: 'unknown',
    }))
    const fullPlanLogs = logs.info.mock.calls.filter(([, , details]) => details?.event === 'candidate-search.full-plan-packet-identity')
    expect(fullPlanLogs).toHaveLength(complete ? 1 : 0)
    if (complete) expect(fullPlanLogs[0][2]).toMatchObject({ packetsPerWindow: [2, 2, 2], scope: 'all-planned-sample-windows' })
  } finally {
    fingerprint.mockRestore()
    noise.mockRestore()
    timeout.mockRestore()
    choose.mockRestore()
    probe.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})
function completeCandidate(quality: number) {
  return {
    encoder: 'nvenc_h265', gpuId: 'test-gpu', preset: 'p6', quality,
    outputBytes: 900, sampledDurationSeconds: 90, vmafMean: 95, vmafP5: 92,
    cambiMean: 1, incompleteMeasurement: false,
    samplePaths: [0, 1, 2].map(index => 'sample-' + quality + '-' + index + '.mkv'),
  }
}

describe('complete ordered hardware sample packet identity', () => {
  it.each(['matching', 'different final window', 'changed artifact', 'resumed window', 'missing checkpoint', 'partial scores'] as const)(
    'keeps coverage and integrity boundaries for %s evidence', async variant => {
      const first = completeCandidate(10)
      const second = completeCandidate(14)
      const probe = vi.fn(async (samplePath: string) => ({
        digest: variant === 'different final window' && samplePath === second.samplePaths[2] ? 'different' : 'same',
        packetCount: 2,
      }))
      const checkArtifacts = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(variant !== 'changed artifact')
      const observer = createCandidatePacketCollisionObserver(probe)
      for (const candidate of [first, second]) {
        for (const [sampleIndex, samplePath] of candidate.samplePaths.entries()) {
          if (variant === 'resumed window' && candidate === first && sampleIndex === 2) continue
          const checkpointHash = variant === 'missing checkpoint' && candidate === first && sampleIndex === 2
            ? undefined : 'a'.repeat(64)
          const vmafScores = variant === 'partial scores' && candidate === first && sampleIndex === 2 ? [90] : [90, 92]
          await observer.observeWindow(sample({ quality: candidate.quality, sampleIndex, samplePath, vmafScores }), checkpointHash)
        }
        const identity = await observer.observeCompleteCandidate(candidate, [2, 2, 2], checkArtifacts)
        expect(identity).toEqual(variant === 'matching' && candidate === second
          ? { quality: 14, equivalentQuality: 10, packetsPerWindow: [2, 2, 2] } : undefined)
      }
      if (['resumed window', 'missing checkpoint', 'partial scores'].includes(variant)) {
        expect(probe).toHaveBeenCalledTimes(2)
        expect(checkArtifacts).not.toHaveBeenCalled()
      } else {
        expect(probe).toHaveBeenCalledTimes(8)
        expect(checkArtifacts).toHaveBeenCalledTimes(variant === 'different final window' ? 1 : 2)
        expect(checkArtifacts).toHaveBeenCalledWith([...second.samplePaths, ...first.samplePaths].map(samplePath => ({ samplePath, sha256: 'a'.repeat(64) })))
      }
    },
  )
})

function hasTool(binary: string) {
  return spawnSync(binary, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0
}

it.skipIf(!hasTool('ffmpeg') || !hasTool('ffprobe'))('verifies all windows of generated packet-identical videos with real FFprobe', async () => {
  const { probeGeneratedVideoPacketIdentity } = await import('@main/services/utils/ffprobeVideoPacketIdentity')
  const directory = await mkdtemp(path.join(tmpdir(), 'totality-packet-identity-test-'))
  const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    timeout: 10000, windowsHide: true,
  })
  const hash = async (samplePath: string) => createHash('sha256').update(await readFile(samplePath)).digest('hex')
  const observer = createCandidatePacketCollisionObserver(samplePath => probeGeneratedVideoPacketIdentity('ffprobe', samplePath, directory))
  try {
    const earlier = completeCandidate(10), later = completeCandidate(14)
    earlier.samplePaths = earlier.samplePaths.map(samplePath => path.join(directory, samplePath))
    later.samplePaths = later.samplePaths.map(samplePath => path.join(directory, samplePath))
    for (let index = 0; index < 3; index++) {
      ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=96x72:rate=24:duration=0.5', '-c:v', 'ffv1', '-level', '3', '-threads', '1', earlier.samplePaths[index])
      ffmpeg('-i', earlier.samplePaths[index], '-map', '0:v:0', '-c', 'copy', '-metadata', 'title=container metadata differs', later.samplePaths[index])
    }
    const checkArtifacts = async (artifacts: ReadonlyArray<{ samplePath: string; sha256: string }>) =>
      (await Promise.all(artifacts.map(async artifact => await hash(artifact.samplePath) === artifact.sha256))).every(Boolean)
    for (const candidate of [earlier, later]) {
      for (const [sampleIndex, samplePath] of candidate.samplePaths.entries()) {
        await observer.observeWindow(sample({
          sampleIndex, samplePath, quality: candidate.quality, vmafScores: Array<number>(12).fill(100), cambiScores: Array<number>(12).fill(0),
        }), await hash(samplePath))
      }
      const identity = await observer.observeCompleteCandidate(candidate, [12, 12, 12], checkArtifacts)
      expect(identity).toEqual(candidate === later ? { quality: 14, equivalentQuality: 10, packetsPerWindow: [12, 12, 12] } : undefined)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)
