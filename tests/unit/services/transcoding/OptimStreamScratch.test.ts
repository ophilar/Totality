import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { cleanOptimStreamScratch, createOptimStreamScratch, pruneOptimStreamScratch, selectOptimStreamScratchRoot } from '@main/services/transcoding/OptimStreamScratch.mjs'

describe('OptimStream disposable scratch', () => {
  it('creates OS temporary scratch and removes nested outputs', async () => {
    const directory = await createOptimStreamScratch({ mode: 'system' })
    try {
      expect(path.dirname(directory)).toBe(os.tmpdir())
      await mkdir(path.join(directory, 'nested'))
      await writeFile(path.join(directory, 'nested', 'sample'), 'data')
    } finally {
      await cleanOptimStreamScratch(directory)
    }
    expect(await readdir(os.tmpdir())).not.toContain(path.basename(directory))
  })
  it('automatically selects a usable scratch root and removes its own files', async () => {
    const directory = await createOptimStreamScratch()
    try {
      await writeFile(path.join(directory, 'measurement'), 'data')
      expect(await readdir(directory)).toEqual(['measurement'])
    } finally {
      await cleanOptimStreamScratch(directory)
    }
    expect(await readdir(path.dirname(directory))).not.toContain(path.basename(directory))
  }, 30000)
  it('uses the dedicated data root for normal scratch and refuses to scatter if it is unavailable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'optimstream-configured-test-'))
    try {
      vi.stubEnv('TOTALITY_OPTIMSTREAM_DATA_DIR', root)
      await expect(createOptimStreamScratch()).rejects.toThrow('Configured OptimStream scratch')
      await mkdir(path.join(root, 'scratch'))
      const directory = await createOptimStreamScratch()
      try {
        expect(path.basename(path.dirname(directory))).toBe('scratch')
      } finally {
        await cleanOptimStreamScratch(directory)
      }
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })
  it('rejects invalid capacity and root inputs', async () => {
    await expect(selectOptimStreamScratchRoot({ minimumFreeBytes: -1 })).rejects.toThrow('Invalid')
    await expect(selectOptimStreamScratchRoot({ candidateRoots: ['relative'] })).rejects.toThrow('Invalid')
  })
  it('prunes only aged owned directories whose process is no longer alive', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'totality-scratch-test-'))
    try {
      const dead = 'totality-optimstream-scratch-2147483647-Abc123'
      const active = 'totality-optimstream-scratch-' + process.pid + '-Def456'
      const fresh = 'totality-optimstream-scratch-2147483647-Ghi789'
      const unrelated = 'unrelated'
      for (const name of [dead, active, fresh, unrelated]) await mkdir(path.join(root, name))
      const age = new Date(Date.now() - 48 * 60 * 60 * 1000)
      for (const name of [dead, active, unrelated]) await utimes(path.join(root, name), age, age)
      expect(await pruneOptimStreamScratch(root)).toBe(1)
      expect((await readdir(root)).sort()).toEqual([active, fresh, unrelated].sort())
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
