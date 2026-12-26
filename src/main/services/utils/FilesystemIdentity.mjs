import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { hostname } from 'node:os'

const identityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']

function requireRegularStat(value) {
  if (!value?.isFile?.() || identityFields.some(field => typeof value[field] !== 'bigint'))
    throw new Error('File identity requires a regular file with nanosecond stat evidence')
}

export function fileStatIdentity(value) {
  requireRegularStat(value)
  return Object.fromEntries(identityFields.map(field => [field, String(value[field])]))
}

export function sameHashFileStat(a, b) {
  requireRegularStat(a)
  return b?.isFile?.() === true && identityFields.every(field => a[field] === b[field])
}

/** Local metadata identity, not a digest of file contents. No media bytes are read. */
export async function resolveFilesystemIdentity(sourcePath, { expectedStat, expectedSourceKey, signal } = {}) {
  signal?.throwIfAborted()
  const actual = await lstat(sourcePath, { bigint: true })
  if (!sameHashFileStat(expectedStat ?? actual, actual))
    throw new Error('Source changed before identity resolution')
  if (actual.ino <= 0n) throw new Error('Filesystem does not provide a usable local file identifier')
  const filesystem = fileStatIdentity(actual)
  const key = createHash('sha256').update(JSON.stringify(['optimstream-local-source-v1', process.platform, hostname(), filesystem])).digest('hex')
  if (expectedSourceKey !== undefined && key !== expectedSourceKey)
    throw new Error('Source filesystem identity mismatch')
  const after = await lstat(sourcePath, { bigint: true })
  signal?.throwIfAborted()
  if (!sameHashFileStat(actual, after)) throw new Error('Source changed during identity resolution')
  return { kind: 'filesystem-v1', key, bytes: filesystem.size, filesystem }
}
