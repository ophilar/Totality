import { describe, expect, it } from 'vitest'
import { APP_CONFIG } from '@main/config'
import { ENCODER_PROBES, encoderDeviceInitializationArgs } from '@main/services/TranscodingCapabilities'
import { EncoderCapabilityService } from '@main/services/transcoding/EncoderCapabilityService'
import { FfmpegEncoderCapabilityProbe, buildEncoderCapabilityProbeArgs } from '@main/services/transcoding/EncoderCapabilityProbe'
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

describe('synthetic encoder capability command parity', () => {
  const input = ['-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`]
  it('preserves the one-frame software command and registry arguments', () => {
    expect(buildEncoderCapabilityProbeArgs(ENCODER_PROBES.libaom_av1)).toEqual([
      '-v', 'error', ...input, '-frames:v', '1', '-c:v', 'libaom-av1',
      '-cpu-used', '8', '-crf', '32', '-b:v', '0', '-f', 'null', '-',
    ])
  })
  it('preserves the adapter initialization and hardware upload order', () => {
    const initialization = encoderDeviceInitializationArgs('Intel', { kind: 'directx', index: 2 }, 'win32')!
    expect(buildEncoderCapabilityProbeArgs(ENCODER_PROBES.qsv_h265, initialization, ['-vf', 'format=nv12,hwupload'])).toEqual([
      '-v', 'error', '-init_hw_device', 'd3d11va=intel:2', '-init_hw_device', 'qsv=selected@intel', '-filter_hw_device', 'selected',
      ...input, '-frames:v', '1', '-c:v', 'hevc_qsv', '-vf', 'format=nv12,hwupload', '-f', 'null', '-',
    ])
    expect(buildEncoderCapabilityProbeArgs(ENCODER_PROBES.nvenc_av1, [], ['-gpu', '1', '-vf', 'format=nv12'])).toEqual([
      '-v', 'error', ...input, '-frames:v', '1', '-c:v', 'av1_nvenc', '-gpu', '1', '-vf', 'format=nv12', '-f', 'null', '-',
    ])
  })
})
