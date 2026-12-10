import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashFileIdentity, sha256File, sparseFileFingerprint } from '../src/main/services/utils/FileHash.mjs'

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


test('a sparse match and an unsupported native proof cannot authorize exact reuse', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-file-hash-'))
  try {
    const file = join(dir, 'bytes.bin')
    const ranges = [{ offset: 0, length: 2 }, { offset: 6, length: 2 }]
    await writeFile(file, 'abcdefgh')
    const first = await hashFileIdentity(file)
    const hint = await sparseFileFingerprint(file, ranges)
    await writeFile(file, 'abXXXXgh')
    assert.deepEqual(await sparseFileFingerprint(file, ranges), hint)
    const next = await hashFileIdentity(file, { fsverityExecutable: join(dir, 'missing-fsverity'),
      priorReceipt: { kind: 'linux-fs-verity-v1', verityDigest: 'sha256:' + 'a'.repeat(64), bytes: '8', sha256: first.sha256 } })
    assert.equal(next.method, 'full-sha256')
    assert.equal(next.receipt, undefined)
    assert.notEqual(next.sha256, first.sha256)
    assert.equal(next.sha256, createHash('sha256').update('abXXXXgh').digest('hex'))
    await assert.rejects(sparseFileFingerprint(file, [{ offset: 0, length: 3 }, { offset: 2, length: 3 }]), /non-overlapping/)
    await assert.rejects(sparseFileFingerprint(file, [{ offset: 7, length: 2 }]), /in-file ranges/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shared hashing rejects a stale expected file identity before reading', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-file-hash-'))
  try {
    const file = join(dir, 'bytes.bin')
    await writeFile(file, 'first')
    const expected = await stat(file, { bigint: true })
    await writeFile(file, 'longer replacement')
    await assert.rejects(hashFileIdentity(file, { expected }), /Source changed before content hashing/)
    assert.equal((await hashFileIdentity(file)).bytes, '18')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
