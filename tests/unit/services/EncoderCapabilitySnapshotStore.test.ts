import { mkdtemp, readFile, readdir, rm, rmdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createEncoderCapabilitySnapshotStore, ENCODER_CAPABILITY_SNAPSHOT_KEY } from '@main/services/transcoding/EncoderCapabilitySnapshotStore'

describe('shared persisted encoder capability snapshot', () => {
  it('retains a single complete record across independent store instances and replaces it atomically', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-capability-store-'))
    const file = path.join(directory, ENCODER_CAPABILITY_SNAPSHOT_KEY + '.json')
    vi.stubEnv('TOTALITY_OPTIMSTREAM_DATA_DIR', directory)
    try {
      const application = createEncoderCapabilitySnapshotStore(directory)
      const cli = createEncoderCapabilitySnapshotStore(directory)
      expect(await application.read()).toBeUndefined()
      await application.write('{"fingerprint":"original","deviceEncoders":{"software":["x265"]}}')
      expect(JSON.parse((await cli.read())!).fingerprint).toBe('original')
      await cli.write('{"fingerprint":"changed","deviceEncoders":{"software":["svt_av1"]}}')
      expect(JSON.parse((await application.read())!).fingerprint).toBe('changed')
      expect(JSON.parse(await readFile(file, 'utf8')).deviceEncoders).toEqual({ software: ['svt_av1'] })
      expect(await readdir(directory)).toEqual([path.basename(file)])
    } finally {
      vi.unstubAllEnvs()
      await rm(file, { force: true })
      await rmdir(directory)
    }
  })
})
