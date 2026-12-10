import { describe, expect, it } from 'vitest'
import { EncoderCapabilityService } from '@main/services/transcoding/EncoderCapabilityService'
import { FfmpegEncoderCapabilityProbe } from '@main/services/transcoding/EncoderCapabilityProbe'
import { ENCODER_CAPABILITY_SNAPSHOT_KEY } from '@main/services/transcoding/EncoderCapabilitySnapshotStore'

describe('real FFmpeg capability adapter', () => {
  it.skipIf(process.env.TOTALITY_FFMPEG_SMOKE !== '1')('preserves verified software capabilities and isolates experimental snapshots', async () => {
    const storage = new Map<string, string>()
    const environment = {
      getFFmpegPath: () => 'ffmpeg',
      isFFmpegAvailable: async () => true,
      softwareOnly: true,
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: string) => { storage.set(key, value) },
      },
    }
    const native = new EncoderCapabilityService(environment)
    const experimental = new EncoderCapabilityService(environment, new FfmpegEncoderCapabilityProbe(environment))
    const baseline = await native.getCapabilities()
    const persisted = storage.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)
    expect(baseline.deviceEncoders.software).toContain('x265')
    expect(persisted).toBeDefined()
    const replacement = await experimental.getCapabilities()
    expect(replacement.deviceEncoders).toEqual(baseline.deviceEncoders)
    expect(replacement.encodingMatrix).toEqual(baseline.encodingMatrix)
    expect(experimental.getCapabilitySnapshotFingerprint(replacement)).not.toBe(native.getCapabilitySnapshotFingerprint(baseline))
    expect(storage.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)).toBe(persisted)
  }, 240_000)
})
