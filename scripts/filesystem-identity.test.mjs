import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveFilesystemIdentity } from '../src/main/services/utils/FilesystemIdentity.mjs'

test('local identity preserves the protocol key and rejects copies and changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-identity-'))
  try {
    const source = join(dir, 'source'), copy = join(dir, 'copy')
    await writeFile(source, 'abcdef')
    const stat = await lstat(source, { bigint: true })
    const filesystem = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(field => [field, String(stat[field])]))
    const key = createHash('sha256').update(JSON.stringify(['optimstream-local-source-v1', process.platform, hostname(), filesystem])).digest('hex')
    assert.deepEqual(await resolveFilesystemIdentity(source, { expectedStat: stat }), { kind: 'filesystem-v1', key, bytes: '6', filesystem })
    assert.equal((await resolveFilesystemIdentity(source, { expectedSourceKey: key })).key, key)
    await copyFile(source, copy)
    await assert.rejects(resolveFilesystemIdentity(copy, { expectedSourceKey: key }), /identity mismatch/)
    await writeFile(source, 'new bytes')
    await assert.rejects(resolveFilesystemIdentity(source, { expectedStat: stat }), /Source changed/)
    await assert.rejects(resolveFilesystemIdentity(source, { expectedSourceKey: key }), /identity mismatch/)
    await assert.rejects(resolveFilesystemIdentity(dir), /regular file/)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(resolveFilesystemIdentity(source, { signal: controller.signal }), { name: 'AbortError' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
