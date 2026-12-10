import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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


test('NTFS qualification helper reports native evidence or an explicit unavailable result', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-ntfs-evidence-'))
  try {
    const file = join(dir, 'bytes.bin')
    await writeFile(file, 'abcdefgh')
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = fileURLToPath(new URL('./file-hash-ntfs-evidence.ps1', import.meta.url))
    const execute = promisify(execFile)
    const probe = async () => JSON.parse((await execute(shell, ['-NoProfile', '-NonInteractive', '-File', script, '-Source', file],
      { windowsHide: true, timeout: 15000, maxBuffer: 16384 })).stdout)
    const before = await probe()
    assert.ok(['observed', 'unavailable'].includes(before.status))
    if (before.status === 'observed') {
      assert.equal(before.evidence.Bytes, '8')
      assert.match(before.evidence.FileId, /^\d+$/)
      assert.match(before.evidence.JournalId, /^\d+$/)
      assert.equal(typeof before.evidence.CloseRecord, 'boolean')
      await writeFile(file, 'abcdXXXX')
      const after = await probe()
      if (after.status === 'observed' && before.evidence.CloseRecord)
        assert.notEqual(after.evidence.Usn, before.evidence.Usn)
    }
    assert.equal(await sha256File(file), createHash('sha256').update(await readFile(file)).digest('hex'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('APFS generation evidence is read-only and rejects unsupported or invalid counters', { skip: process.platform !== 'darwin' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-apfs-evidence-'))
  try {
    const file = join(dir, 'bytes.bin')
    const executable = join(dir, 'apfs-evidence')
    const source = fileURLToPath(new URL('./file-hash-apfs-evidence.c', import.meta.url))
    const execute = promisify(execFile)
    await execute('/usr/bin/cc', ['-Wall', '-Wextra', '-Werror', '-O2', source, '-o', executable], { timeout: 30000 })
    const probe = async () => JSON.parse((await execute(executable, [file], { timeout: 5000, maxBuffer: 4096 })).stdout)
    await writeFile(file, 'abcdefgh')
    const before = await probe()
    assert.ok(['observed', 'unavailable'].includes(before.status))
    const exact = await hashFileIdentity(file, { apfsEvidenceExecutable: executable })
    const first = exact.sha256
    assert.equal(exact.method, 'full-sha256')
    assert.ok(exact.nativeEvidence)
    if (before.status === 'observed') {
      assert.equal(exact.nativeEvidence.sameDescriptorGeneration, true)
      assert.deepEqual(exact.nativeEvidence.before.evidence, before.evidence)
      const mapped = JSON.parse((await execute(executable, ['--mapped-readonly', file], { timeout: 5000 })).stdout)
      assert.equal(mapped.status, 'unavailable')
      assert.equal(before.evidence.bytes, '8')
      assert.ok(Number.isSafeInteger(before.evidence.generation) && before.evidence.generation > 0)
      const unchanged = await probe()
      assert.deepEqual(unchanged, before)
      await writeFile(file, 'abcdXXXX')
      const after = await probe()
      if (after.status === 'observed') {
        assert.equal(after.evidence.inode, before.evidence.inode)
        assert.notEqual(after.evidence.generation, before.evidence.generation)
      }
    } else {
      await writeFile(file, 'abcdXXXX')
    }
    assert.notEqual(await sha256File(file), first)
    assert.equal(await sha256File(file), createHash('sha256').update('abcdXXXX').digest('hex'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
