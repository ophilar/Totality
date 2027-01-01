import { describe, expect, it, vi } from 'vitest'
import { EncoderCapabilityService } from '@main/services/transcoding/EncoderCapabilityService'
import { FfmpegEncoderCapabilityProbe } from '@main/services/transcoding/EncoderCapabilityProbe'
import { MediaProcessExitError, OptimStreamTerminationError, runOptimStreamMediaProcess } from '@main/services/transcoding/OptimStreamMediaProcess'
import { ENCODER_CAPABILITY_SNAPSHOT_KEY } from '@main/services/transcoding/EncoderCapabilitySnapshotStore'
import { SETTING_KEYS } from '@shared/settingKeys'

vi.mock('@main/services/transcoding/OptimStreamMediaProcess', async importOriginal => ({
  ...await importOriginal<typeof import('@main/services/transcoding/OptimStreamMediaProcess')>(),
  runOptimStreamMediaProcess: vi.fn(),
}))

// Test the capability cache independently from OS device discovery and adapter mapping.
const gpu = { id: 'gpu', name: 'Test GPU', vendor: 'NVIDIA', encoderDeviceSelector: process.platform === 'win32' ? { kind: 'directx', index: 1 } : { kind: 'nvenc', index: 1 } } as const
function mappedService(service: EncoderCapabilityService) {
  const seam = (service as unknown as { probe: {
    detectGpus: () => Promise<Array<typeof gpu>>
    resolveGpuEncoderDevices: () => Promise<Array<typeof gpu>>
    getEncoderDeviceInitializationArgs: () => string[] | undefined
  } }).probe
  vi.spyOn(seam, 'detectGpus').mockResolvedValue([gpu])
  vi.spyOn(seam, 'resolveGpuEncoderDevices').mockResolvedValue([gpu])
  // macOS does not support NVENC; this suite exercises cache behavior for an already mapped device.
  if (process.platform !== 'win32' && process.platform !== 'linux') vi.spyOn(seam, 'getEncoderDeviceInitializationArgs').mockReturnValue([])
  return service
}

describe('persisted OptimStream GPU probing', () => {
  it('retains verified hardware after a sibling timeout without caching the partial result', async () => {
    const run = vi.mocked(runOptimStreamMediaProcess)
    const stored = new Map<string, string>()
    let failure: Error | undefined = new DOMException('deadline', 'TimeoutError')
    run.mockImplementation(async (_binary, args) => {
      if (args.includes('-version')) return { stdout: 'fixture-ffmpeg', stderr: '' }
      if (args.includes('-encoders')) return { stdout: ' V..... hevc_nvenc\n V..... av1_nvenc\n', stderr: '' }
      if (args.includes('av1_nvenc') && failure) throw failure
      return { stdout: '', stderr: '' }
    })
    const service = mappedService(new EncoderCapabilityService({
      getFFmpegPath: () => 'ffmpeg', isFFmpegAvailable: async () => true,
      storage: { get: async key => stored.get(key), set: async (key, value) => { stored.set(key, value) } },
    }))
    try {
      expect((await service.getCapabilities()).deviceEncoders.gpu).toEqual(['nvenc_h265'])
      expect(stored.has(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(false)
      failure = new OptimStreamTerminationError('unconfirmed')
      await expect(service.getCapabilities()).rejects.toBe(failure)
      failure = undefined
      expect((await service.getCapabilities()).deviceEncoders.gpu).toEqual(['nvenc_h265', 'nvenc_av1'])
      expect(stored.has(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(true)
    } finally {
      run.mockReset()
    }
  })

  it('reprobes a matching snapshot with no target GPU encoder when a mapped GPU is present', async () => {
    const run = vi.mocked(runOptimStreamMediaProcess)
    const storage = new Map<string, string>()
    const version = vi.fn().mockResolvedValue({ stdout: 'fixture-ffmpeg', stderr: '' })
    let available = false
    run.mockImplementation(async (_binary, args) => {
      if (args.includes('-version')) return version()
      if (args.includes('-encoders')) return { stdout: ' V..... av1_nvenc\n V..... h264_nvenc\n V..... libx264\n', stderr: '' }
      if (args.includes('av1_nvenc') && !available) throw new MediaProcessExitError(1, null, '', 'Device unavailable')
      return { stdout: '', stderr: 'Using device 10de:0001 (Test GPU).' }
    })
    const makeService = () => new EncoderCapabilityService({
      getFFmpegPath: () => 'ffmpeg', isFFmpegAvailable: async () => true,
      storage: { get: async key => storage.get(key), set: async (key, value) => { storage.set(key, value) } },
    })
    try {
      // Inject the same already-mapped device independent of the test host's operating system.
      const withMappedGpu = () => {
        return mappedService(makeService())
      }
      const service = withMappedGpu()
      const [first, concurrent] = await Promise.all([service.getCapabilities(), service.getCapabilities()])
      expect(first).toBe(concurrent)
      expect(run.mock.calls.filter(([, args]) => args.includes('-encoders'))).toHaveLength(1)
      expect(first.deviceEncoders.gpu).toEqual(['nvenc_h264'])
      expect(storage.has(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(false)
      storage.set(ENCODER_CAPABILITY_SNAPSHOT_KEY, JSON.stringify({
        fingerprint: first.snapshotFingerprint, detectedAt: first.detectedAt, deviceEncoders: first.deviceEncoders,
      }))
      available = true
      // A desktop retries even when the earlier failed promise is still recent.
      const recovered = await service.getCapabilities()
      expect(recovered.deviceEncoders.gpu).toEqual(['nvenc_av1', 'nvenc_h264'])
      expect(JSON.parse(storage.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)!).deviceEncoders.gpu).toEqual(['nvenc_av1', 'nvenc_h264'])
      run.mockClear()
      expect((await withMappedGpu().getCapabilities()).deviceEncoders.gpu).toEqual(['nvenc_av1', 'nvenc_h264'])
      expect(run.mock.calls.some(([, args]) => args.includes('-encoders'))).toBe(false)
    } finally {
      run.mockReset()
    }
  })
})

describe('canonical OptimStream capability snapshots', () => {
  const report = {
    fingerprint: 'a'.repeat(64), detectedAt: '2027-01-01T21:53:00.000Z', ffmpeg: true, engines: ['ffmpeg'] as Array<'ffmpeg'>,
    gpus: [{ id: 'win-d3d11-0-10de-2684', name: 'NVIDIA Test GPU', vendor: 'NVIDIA' as const,
      encoderDeviceSelector: { kind: 'directx' as const, index: 0, vendorId: '10de', deviceId: '2684' } }],
    deviceEncoders: { software: ['libx264'], 'win-d3d11-0-10de-2684': ['nvenc_h265'] },
    encodingMatrix: { devices: [
      { id: 'software', name: 'Software', kind: 'software' as const },
      { id: 'win-d3d11-0-10de-2684', name: 'NVIDIA Test GPU', kind: 'hardware' as const },
    ], codecs: [{ codec: 'h264' as const, capabilities: [true, false] }, { codec: 'hevc' as const, capabilities: [false, true] }] },
  }

  it('uses the external snapshot and retains only an exact local GPU selection', async () => {
    const stored = new Map([[SETTING_KEYS.selected_transcoding_gpu_id, report.gpus[0].id]])
    const environment = {
      getFFmpegPath: () => { throw new Error('standalone FFmpeg route must not run') },
      isFFmpegAvailable: async () => { throw new Error('standalone FFmpeg route must not run') },
      storage: { get: async (key: string) => stored.get(key), set: async (key: string, value: string) => { stored.set(key, value) } },
      getOptimStreamCapabilities: async () => report,
    }
    const refreshes: Array<boolean | undefined> = []
    const service = new EncoderCapabilityService({ ...environment, getOptimStreamCapabilities: async ({ refresh }) => { refreshes.push(refresh); return report } })
    const capabilities = await service.getCapabilities()
    await service.getCapabilities({ verifyEnvironment: true })
    expect(refreshes).toEqual([undefined, undefined])
    await service.getCapabilities({ refresh: true })
    expect(refreshes).toEqual([undefined, undefined, true])
    expect(capabilities).toMatchObject({
      snapshotFingerprint: report.fingerprint, snapshotFingerprintAuthority: 'optimstream', detectedAt: report.detectedAt, gpus: report.gpus,
      deviceEncoders: report.deviceEncoders, encodingMatrix: report.encodingMatrix, selectedGpuId: report.gpus[0].id,
    })
    expect(service.getCapabilitySnapshotFingerprint(capabilities)).toBe(report.fingerprint)
    await expect(service.setSelectedGpu('win-pnp-device-id')).rejects.toThrow('not available')
    const mismatched = new EncoderCapabilityService({
      ...environment,
      storage: { get: async () => 'old-win-pnp-device-id', set: async () => undefined },
    })
    expect((await mismatched.getCapabilities()).selectedGpuId).toBeNull()
    await expect(mismatched.setSelectedGpu(report.gpus[0].id)).resolves.toMatchObject({ selectedGpuId: report.gpus[0].id })
  })

  it('keeps standalone operation on its existing FFmpeg route when no OptimStream binding is available', async () => {
    const service = new EncoderCapabilityService({
      getFFmpegPath: () => null,
      isFFmpegAvailable: async () => false,
      getOptimStreamCapabilities: async () => undefined,
    })
    await expect(service.getCapabilities()).resolves.toMatchObject({ ffmpeg: false, gpus: [], selectedGpuId: null })
  })
})

it('keeps explicitly injected capability evidence out of the native persisted snapshot', async () => {
  const run = vi.mocked(runOptimStreamMediaProcess)
  const stored = new Map<string, string>()
  run.mockImplementation(async (_binary, args) => {
    if (args.includes('-version')) return { stdout: 'fixture-ffmpeg', stderr: '' }
    if (args.includes('-encoders')) return { stdout: ' V..... libx264\n V..... libx265\n', stderr: '' }
    return { stdout: '', stderr: '' }
  })
  const environment = {
    getFFmpegPath: () => 'ffmpeg', isFFmpegAvailable: async () => true, softwareOnly: true,
    storage: { get: async (key: string) => stored.get(key), set: async (key: string, value: string) => { stored.set(key, value) } },
  }
  try {
    const native = new EncoderCapabilityService(environment)
    const baseline = await native.getCapabilities()
    const original = stored.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)
    expect(original).toBeDefined()
    const alternative = new EncoderCapabilityService(environment, new FfmpegEncoderCapabilityProbe(environment))
    run.mockClear()
    const experimental = await alternative.getCapabilities()
    expect(run.mock.calls.some(([, args]) => args.includes('-encoders'))).toBe(true)
    expect(experimental.deviceEncoders).toEqual(baseline.deviceEncoders)
    expect(alternative.getCapabilitySnapshotFingerprint(experimental)).not.toBe(native.getCapabilitySnapshotFingerprint(baseline))
    expect(stored.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(original)
  } finally {
    run.mockReset()
  }
})


it.runIf(process.platform === 'win32')('uses one DirectX enumeration and retains distinct FFmpeg indices for same-name adapters', async () => {
  const run = vi.mocked(runOptimStreamMediaProcess)
  run.mockImplementation(async (_binary, args) => {
    const index = args.find(arg => arg.startsWith('d3d11va=adapter:'))
    if (index === 'd3d11va=adapter:0' || index === 'd3d11va=adapter:1') {
      return { stdout: '', stderr: 'Using device 10de:1234 (NVIDIA GeForce Test GPU).' }
    }
    if (index === 'd3d11va=adapter:2') throw new MediaProcessExitError(1, null, '', 'No adapter')
    throw new Error('Unexpected FFmpeg discovery command')
  })
  try {
    const probe = new FfmpegEncoderCapabilityProbe({
      getFFmpegPath: () => 'ffmpeg', isFFmpegAvailable: async () => true,
    })
    const gpus = await probe.discover({ refresh: true }, false)
    expect(gpus.map(gpu => ({ id: gpu.id, selector: gpu.encoderDeviceSelector }))).toEqual([
      { id: 'win-d3d11-0-10de-1234', selector: { kind: 'directx', index: 0 } },
      { id: 'win-d3d11-1-10de-1234', selector: { kind: 'directx', index: 1 } },
    ])
    expect(run.mock.calls.map(([, args]) => args.find(arg => arg.startsWith('d3d11va=adapter:'))))
      .toEqual(['d3d11va=adapter:0', 'd3d11va=adapter:1', 'd3d11va=adapter:2'])
  } finally {
    run.mockReset()
  }
})
