import { lstat, realpath, unlink } from 'node:fs/promises'
import assert from 'node:assert/strict'
import path from 'node:path'

/** Remove only verified disposable input copies, never manifest originals or outputs. */
export async function reclaimBenchmarkInputCopies(root, entries, hashFile) {
  const library = path.join(root, 'Movies')
  assert.ok(path.basename(root).startsWith('calibration-benchmark-') && (await lstat(root)).isDirectory() && (await lstat(library)).isDirectory(),
    'Benchmark fixture root must be an ordinary generated directory')
  const libraryPath = await realpath(library)
  const copies = []
  const names = new Set()
  for (const entry of entries) {
    assert.ok(entry.name === path.basename(entry.name) && /\.(mkv|mp4|m4v|mov)$/i.test(entry.name) && !names.has(entry.name.toLowerCase()), 'Invalid benchmark fixture name')
    names.add(entry.name.toLowerCase())
    const original = await realpath(entry.file)
    const relative = path.relative(libraryPath, original)
    assert.ok(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative), 'Manifest original belongs to the disposable library')
    const copy = path.join(library, entry.name)
    const [originalStat, copyStat] = await Promise.all([lstat(original), lstat(copy)])
    assert.ok(originalStat.isFile() && copyStat.isFile() && originalStat.size === entry.bytes && copyStat.size === entry.bytes &&
      (originalStat.dev !== copyStat.dev || originalStat.ino !== copyStat.ino), 'Benchmark input copy identity changed')
    assert.equal(await hashFile(original), entry.sha256, 'Manifest original changed')
    assert.equal(await hashFile(copy), entry.sha256, 'Benchmark input copy changed')
    copies.push({ copy, bytes: copyStat.size })
  }
  let reclaimedBytes = 0
  for (const { copy, bytes } of copies) {
    await unlink(copy)
    reclaimedBytes += bytes
  }
  return { removed: copies.length, reclaimedBytes }
}
