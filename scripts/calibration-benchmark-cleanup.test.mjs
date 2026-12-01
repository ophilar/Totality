import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { reclaimBenchmarkInputCopies } from './calibration-benchmark-cleanup.mjs'
const hashFile = async file => createHash('sha256').update(await readFile(file)).digest('hex')
test('reclaims only exact disposable copies; preserves original and output', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'totality-test-'))
  try {
    const root = await mkdtemp(path.join(parent, 'calibration-benchmark-'))
    const library = path.join(root, 'Movies')
    await mkdir(library)
    const file = path.join(parent, 'original.mkv'), copy = path.join(library, 'copy.mkv'), output = path.join(root, 'output.mkv')
    await writeFile(file, 'source')
    await copyFile(file, copy)
    await writeFile(output, 'output')
    const entry = { file, name: 'copy.mkv', bytes: 6, sha256: await hashFile(file) }
    assert.deepEqual(await reclaimBenchmarkInputCopies(root, [entry], hashFile), { removed: 1, reclaimedBytes: 6 })
    await assert.rejects(readFile(copy), { code: 'ENOENT' })
    assert.equal(await readFile(file, 'utf8'), 'source')
    assert.equal(await readFile(output, 'utf8'), 'output')
  } finally { await rm(parent, { recursive: true, force: true }) }
})
test('changed copies, links and original-in-library prevent cleanup', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'totality-test-'))
  try {
    const root = await mkdtemp(path.join(parent, 'calibration-benchmark-'))
    const library = path.join(root, 'Movies')
    await mkdir(library)
    const file = path.join(parent, 'original.mkv'), copy = path.join(library, 'copy.mkv')
    await writeFile(file, 'source')
    const entry = { file, name: 'copy.mkv', bytes: 6, sha256: await hashFile(file) }
    await writeFile(copy, 'change')
    await assert.rejects(reclaimBenchmarkInputCopies(root, [entry], hashFile), /copy changed/)
    await rm(copy)
    await symlink(file, copy)
    await assert.rejects(reclaimBenchmarkInputCopies(root, [entry], hashFile), /identity changed/)
    await rm(copy)
    await link(file, copy)
    await assert.rejects(reclaimBenchmarkInputCopies(root, [entry], hashFile), /identity changed/)
    await rm(copy)
    await copyFile(file, copy)
    await assert.rejects(reclaimBenchmarkInputCopies(root, [{ ...entry, file: copy }], hashFile), /original belongs/)
    assert.equal(await readFile(file, 'utf8'), 'source')
    assert.equal(await readFile(copy, 'utf8'), 'source')
  } finally { await rm(parent, { recursive: true, force: true }) }
})
