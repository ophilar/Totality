import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { copyFile, lstat, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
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


test('NTFS locked-handle digest candidates agree with independent SHA-256', { skip: process.platform !== 'win32' }, async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-ntfs-evidence-'))
  try {
    const file = join(dir, 'bytes.bin')
    await writeFile(file, 'abcdefgh')
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = fileURLToPath(new URL('./file-hash-ntfs-evidence.ps1', import.meta.url))
    const execute = promisify(execFile)
    const probe = async (prior) => {
      const args = ['-NoProfile', '-NonInteractive', '-File', script, '-Source', file, '-LockedHash']
      if (prior) args.push('-Prior', Buffer.from(JSON.stringify(prior)).toString('base64'))
      return JSON.parse((await execute(shell, args,
        { windowsHide: true, timeout: 15000, maxBuffer: 16384 })).stdout)
    }
    const before = await probe()
    assert.ok(['observed', 'unavailable'].includes(before.status))
    context.diagnostic('Initial NTFS locked hash: ' + JSON.stringify(before))
    if (before.status === 'observed') {
      const first = before.lockedHash
      assert.equal(first.Method, 'full-sha256')
      assert.equal(first.Bytes, '8')
      assert.equal(first.Sha256, await sha256File(file))
      const receipt = first.CandidateReceipt ? { evidence: first.After, sha256: first.Sha256 } : undefined
      const unchanged = await probe(receipt)
      context.diagnostic('Unchanged NTFS locked hash: ' + JSON.stringify(unchanged))
      assert.ok(['observed', 'unavailable'].includes(unchanged.status))
      if (unchanged.status === 'observed') {
        assert.equal(unchanged.lockedHash.Sha256, first.Sha256)
        if (!receipt) assert.equal(unchanged.lockedHash.Method, 'full-sha256')
      }
      const original = await stat(file)
      await writeFile(file, 'abcdXXXX')
      await utimes(file, original.atime, original.mtime)
      const changed = await probe(receipt)
      context.diagnostic('Modified NTFS locked hash (restored mtime): ' + JSON.stringify(changed))
      if (changed.status === 'observed') {
        assert.equal(changed.lockedHash.Method, 'full-sha256')
        assert.notEqual(changed.lockedHash.Sha256, first.Sha256)
        assert.equal(changed.lockedHash.Sha256, await sha256File(file))
      }
    }
    assert.equal(await sha256File(file), createHash('sha256').update(await readFile(file)).digest('hex'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('APFS generation evidence records real mapping behavior without authorizing reuse', { skip: process.platform !== 'darwin' }, async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-apfs-evidence-'))
  try {
    const file = join(dir, 'bytes.bin')
    const executable = join(dir, 'apfs-evidence')
    const source = fileURLToPath(new URL('./file-hash-apfs-evidence.c', import.meta.url))
    const execute = promisify(execFile)
    await execute('/usr/bin/cc', ['-Wall', '-Wextra', '-Werror', '-O2', '-DTOTALITY_APFS_QUALIFICATION_TEST', source, '-o', executable], { timeout: 30000 })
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
      // macOS 15 Intel CI returned a nonzero counter during a read-only map.
      // Record the native observation; it is not proof of hash eligibility.
      assert.ok(['observed', 'unavailable'].includes(mapped.status))
      if (mapped.status === 'observed') assert.equal(mapped.evidence.inode, before.evidence.inode)
      context.diagnostic('Read-only mapped APFS evidence: ' + JSON.stringify(mapped))
      assert.equal(await sha256File(file), first)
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
    // Real shared writable mapping of a disposable eight-byte fixture.
    await writeFile(file, 'abcdefgh')
    const writableBefore = await probe()
    const mappedResult = await execute(executable, ['--test-writable-map', file], { timeout: 5000, maxBuffer: 4096 })
    const states = mappedResult.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(states.length, 3)
    assert.ok(states.every(state => ['observed', 'unavailable'].includes(state.status)))
    assert.equal(await readFile(file, 'utf8'), 'abcdXXXX')
    const verified = await hashFileIdentity(file, { apfsEvidenceExecutable: executable })
    assert.equal(verified.method, 'full-sha256')
    assert.equal(verified.sha256, createHash('sha256').update('abcdXXXX').digest('hex'))
    context.diagnostic('Writable APFS mapping evidence (before/map/map-dirty/unmapped): ' +
      JSON.stringify([writableBefore, ...states]))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('historical and descriptor-bound benchmark readers agree on exact bytes in alternating order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-hash-reader-benchmark-'))
  try {
    const file = join(dir, 'bytes.bin'), manifest = join(dir, 'manifest.json')
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 163)
    await writeFile(file, bytes)
    await writeFile(manifest, JSON.stringify({ source: file, trials: 2, compareHistoricalStream: true }))
    const script = fileURLToPath(new URL('./file-hash-benchmark.mjs', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, [script, manifest], { timeout: 30000 })
    const { results } = JSON.parse(stdout)
    assert.deepEqual(results.map(row => row.readOrder), ['stream-first', 'descriptor-first'])
    for (const row of results) {
      assert.equal(row.exact.sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.equal(row.historicalStream.sha256, row.exact.sha256)
      assert.equal(row.historicalStream.bytes, String(bytes.length))
      assert.ok(row.historicalStream.wallMs >= 0 && row.exactWallMs >= 0)
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

import { resolveOptimStreamSourceIdentity, optimStreamSourceKey } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'

test('local source key follows OptimStream protocol 2 and rejects stale bindings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'totality-local-source-'))
  try {
    const file = join(dir, 'source.bin'), copy = join(dir, 'copy.bin')
    await writeFile(file, 'source')
    const before = await lstat(file, { bigint: true })
    const expected = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(field => [field, String(before[field])]))
    const key = createHash('sha256').update(JSON.stringify(['optimstream-local-source-v1', process.platform, hostname(), expected])).digest('hex')
    const local = await resolveOptimStreamSourceIdentity(file, { expectedStat: before })
    assert.deepEqual(local, { kind: 'filesystem-v1', key, bytes: '6', filesystem: expected })
    assert.equal(optimStreamSourceKey(local), key)
    assert.deepEqual(await resolveOptimStreamSourceIdentity(file, { expectedSourceKey: key }), local)
    await copyFile(file, copy)
    assert.notEqual(optimStreamSourceKey(await resolveOptimStreamSourceIdentity(copy)), key)
    await assert.rejects(resolveOptimStreamSourceIdentity(file, { expectedSha256: await sha256File(file) }), /restricted to research/)
    assert.equal(optimStreamSourceKey(await resolveOptimStreamSourceIdentity(file, { identityMode: 'content' })), await sha256File(file))
    await writeFile(file, 'changed size')
    await assert.rejects(resolveOptimStreamSourceIdentity(file, { expectedStat: before }), /Source changed/)
    await assert.rejects(resolveOptimStreamSourceIdentity(file, { expectedSourceKey: key }), /identity mismatch/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
