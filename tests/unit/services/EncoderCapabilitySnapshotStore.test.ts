import { mkdtemp, readFile, readdir, rm, rmdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createEncoderCapabilitySnapshotStore, createEncoderSearchCatalogueStore, ENCODER_CAPABILITY_SNAPSHOT_KEY } from '@main/services/transcoding/EncoderCapabilitySnapshotStore'

describe('shared persisted encoder capability snapshot', () => {
  it('retains a single complete record across independent store instances and replaces it atomically', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-capability-store-'))
    const file = path.join(directory, ENCODER_CAPABILITY_SNAPSHOT_KEY + '.json')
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
      await rm(file, { force: true })
      await rmdir(directory)
    }
  })
})

describe('persisted encoder search catalogue', () => {
  it('reuses legal points across instances and invalidates the codec entry when the fingerprint changes', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'totality-catalogue-store-'))
    try {
      const initial = await createEncoderSearchCatalogueStore(directory).getOrBuild('hevc', 'device-and-policy-1', () => [10, 11])
      expect(initial).toEqual({ points: [10, 11], cache: 'built' })
      const reopened = createEncoderSearchCatalogueStore(directory)
      expect(await reopened.getOrBuild('hevc', 'device-and-policy-1', () => { throw new Error('Cached points must be reused') }))
        .toEqual({ points: [10, 11], cache: 'hit' })
      expect(await reopened.getOrBuild('av1', 'device-and-policy-1', () => [26])).toEqual({ points: [26], cache: 'built' })
      expect(await reopened.getOrBuild('hevc', 'device-and-policy-2', () => [12])).toEqual({ points: [12], cache: 'built' })
      expect(await reopened.getOrBuild('av1', 'device-and-policy-1', () => [])).toEqual({ points: [26], cache: 'hit' })
    } finally {
      for (const entry of await readdir(directory)) await rm(path.join(directory, entry), { force: true })
      await rmdir(directory)
    }
  })
})
