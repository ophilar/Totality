import { describe, expect, it, vi } from 'vitest'
import { EncoderCapabilityService } from '@main/services/transcoding/EncoderCapabilityService'
import { GpuDetector } from '@main/services/utils/GpuDetector'
import { MediaProcessExitError, OptimStreamTerminationError, runOptimStreamMediaProcess } from '@main/services/transcoding/OptimStreamMediaProcess'
import { ENCODER_CAPABILITY_SNAPSHOT_KEY } from '@main/services/transcoding/EncoderCapabilitySnapshotStore'

vi.mock('@main/services/transcoding/OptimStreamMediaProcess', async importOriginal => ({
  ...await importOriginal<typeof import('@main/services/transcoding/OptimStreamMediaProcess')>(),
  runOptimStreamMediaProcess: vi.fn(),
}))

describe('persisted OptimStream GPU probing', () => {
  it('retains verified hardware after a sibling timeout without caching the partial result', async () => {
    const gpu = { id: 'gpu', name: 'Test GPU', vendor: 'NVIDIA', encoderDeviceSelector: { kind: 'directx', index: 1 } } as const
    const detect = vi.spyOn(GpuDetector, 'detectGpus').mockResolvedValue([gpu])
    const run = vi.mocked(runOptimStreamMediaProcess)
    const stored = new Map<string, string>()
    let failure: Error | undefined = new DOMException('deadline', 'TimeoutError')
    run.mockImplementation(async (_binary, args) => {
      if (args.includes('-version')) return { stdout: 'fixture-ffmpeg', stderr: '' }
      if (args.includes('-encoders')) return { stdout: ' V..... hevc_nvenc\n V..... av1_nvenc\n', stderr: '' }
      if (args.includes('av1_nvenc') && failure) throw failure
      return { stdout: '', stderr: '' }
    })
    const service = new EncoderCapabilityService({
      getFFmpegPath: () => 'ffmpeg', isFFmpegAvailable: async () => true,
      storage: { get: async key => stored.get(key), set: async (key, value) => { stored.set(key, value) } },
    })
    vi.spyOn(service as unknown as { resolveGpuEncoderDevices: () => Promise<typeof gpu[]> },
      'resolveGpuEncoderDevices').mockResolvedValue([gpu])
    try {
      expect((await service.getCapabilities()).deviceEncoders.gpu).toEqual(['nvenc_h265'])
      expect(stored.has(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(false)
      failure = new OptimStreamTerminationError('unconfirmed')
      await expect(service.getCapabilities()).rejects.toBe(failure)
      failure = undefined
      expect((await service.getCapabilities()).deviceEncoders.gpu).toEqual(['nvenc_h265', 'nvenc_av1'])
      expect(stored.has(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(true)
    } finally {
      detect.mockRestore()
      run.mockReset()
    }
  })

  it('reprobes a matching snapshot with no target GPU encoder when a mapped GPU is present', async () => {
    const gpu = { id: 'gpu', name: 'Test GPU', vendor: 'NVIDIA', encoderDeviceSelector: { kind: 'directx', index: 1 } } as const
    const detect = vi.spyOn(GpuDetector, 'detectGpus').mockResolvedValue([gpu])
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
        const service = makeService()
        vi.spyOn(service as unknown as { resolveGpuEncoderDevices: () => Promise<typeof gpu[]> },
          'resolveGpuEncoderDevices').mockResolvedValue([gpu])
        return service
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
      detect.mockRestore()
      run.mockReset()
    }
  })
})
