import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// Only directories created by this helper are eligible for pruning. A live
// owner (or an inaccessible PID) is always protected. A grace period protects
// recently abandoned jobs and their potentially still-terminating children.
const prefix = 'totality-optimstream-scratch-'
const graceMs = 24 * 60 * 60 * 1000
const pattern = /^totality-optimstream-scratch-([1-9]\d*)-[A-Za-z0-9]{6}$/
let lastPruned = 0

export async function pruneOptimStreamScratch(root = os.tmpdir(), now = Date.now()) {
  let removed = 0
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = pattern.exec(entry.name)
    if (!match || !entry.isDirectory()) continue
    const directory = path.join(root, entry.name)
    const owner = Number(match[1])
    if (!Number.isSafeInteger(owner) || owner === process.pid) continue
    try {
      process.kill(owner, 0)
      continue
    } catch (error) {
      if (error?.code !== 'ESRCH') continue
    }
    const info = await lstat(directory).catch(error => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (!info?.isDirectory() || now - info.mtimeMs < graceMs) continue
    await rm(directory, { recursive: true, force: true })
    removed++
  }
  return removed
}

export async function createOptimStreamScratch() {
  const now = Date.now()
  if (now - lastPruned >= graceMs) {
    await pruneOptimStreamScratch()
    lastPruned = now
  }
  return mkdtemp(path.join(os.tmpdir(), prefix + process.pid + '-'))
}

export async function cleanOptimStreamScratch(directory) {
  await rm(directory, { recursive: true, force: true })
}
