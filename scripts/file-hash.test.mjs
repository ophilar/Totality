import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sha256File } from '../src/main/services/utils/FileHash.mjs'

test('hashes exact file bytes across stream chunks, including empty files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-file-hash-'))
  try {
    const file = join(dir, 'bytes.bin')
    for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.alloc(2 * 1024 * 1024 + 1, 163)]) {
      await writeFile(file, bytes)
      assert.equal(await sha256File(file), createHash('sha256').update(bytes).digest('hex'))
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('propagates missing file errors and cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-file-hash-'))
  try {
    const file = join(dir, 'bytes.bin')
    await assert.rejects(sha256File(file), { code: 'ENOENT' })
    await writeFile(file, 'data')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(sha256File(file, controller.signal), { name: 'AbortError' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
