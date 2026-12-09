import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cleanOptimStreamScratch, createOptimStreamScratch, pruneOptimStreamScratch } from '@main/services/transcoding/OptimStreamScratch.mjs'

describe('OptimStream disposable scratch', () => {
  it('creates OS temporary scratch and removes nested outputs', async () => {
    const directory = await createOptimStreamScratch()
    try {
      expect(path.dirname(directory)).toBe(os.tmpdir())
      await mkdir(path.join(directory, 'nested'))
      await writeFile(path.join(directory, 'nested', 'sample'), 'data')
    } finally {
      await cleanOptimStreamScratch(directory)
    }
    expect(await readdir(os.tmpdir())).not.toContain(path.basename(directory))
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
