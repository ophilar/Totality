import { access, lstat, mkdtemp, readdir, realpath, rm, stat, statfs } from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { configuredOptimStreamDataDirectory } from './OptimStreamDataDirectory.mjs'

// Only directories created by this helper are eligible for pruning. A live
// owner (or an inaccessible PID) is always protected. A grace period protects
// recently abandoned jobs and their potentially still-terminating children.
const prefix = 'totality-optimstream-scratch-'
const graceMs = 24 * 60 * 60 * 1000
const pattern = /^totality-optimstream-scratch-([1-9]\d*)-[A-Za-z0-9]{6}$/
const lastPruned = new Map()
const execute = promisify(execFile)
const nativeTimeoutMs = 3000
let inventory

async function command(binary, args) {
  try {
    const { stdout } = await execute(binary, args, { encoding: 'utf8', windowsHide: true,
      timeout: nativeTimeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } })
    return stdout
  } catch { return undefined }
}

/** Conservative SSD identification, never inferred from a drive letter or
 * filename. Unknown mappings (RAID, network, virtual storage) use system temp. */
async function discoverSolidStateMounts() {
  if (process.platform === 'linux') {
    const output = await command('lsblk', ['--json', '--output', 'NAME,TYPE,ROTA,RM,TRAN,MOUNTPOINTS'])
    if (!output) return []
    const mounts = new Set()
    const walk = (row, eligible = false) => {
      // Only directly mapped local nonrotational disks and their partitions.
      const local = row.type === 'disk' ? row.rota === false && row.rm === false &&
        ['nvme', 'sata', 'ata', 'sas'].includes(row.tran) : eligible && row.type === 'part' && row.rota === false
      if (local) for (const mount of row.mountpoints ?? []) if (typeof mount === 'string' && path.isAbsolute(mount)) mounts.add(mount)
      for (const child of row.children ?? []) walk(child, local)
    }
    try { for (const row of JSON.parse(output).blockdevices ?? []) walk(row) } catch { return [] }
    return [...mounts]
  }
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !path.isAbsolute(root)) return []
    const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      "$ErrorActionPreference='Stop'",
      "$physical=@(Get-PhysicalDisk -ErrorAction SilentlyContinue)",
      "$roots=@(foreach($disk in Get-Disk) {",
      "if($disk.BusType -notin @('NVMe','SATA','ATA','SAS')) { continue }",
      "$serial=([string]$disk.SerialNumber).Trim()",
      "$matching=@($physical | Where-Object { $serial -ne '' -and ([string]$_.SerialNumber).Trim() -eq $serial })",
      "if($disk.BusType -ne 'NVMe' -and ($matching.Count -ne 1 -or $matching[0].MediaType -ne 'SSD')) { continue }",
      "foreach($partition in Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue) {",
      "if($partition.DriveLetter -and (Get-Volume -DriveLetter $partition.DriveLetter -ErrorAction SilentlyContinue).DriveType -eq 'Fixed') {",
      "([string]$partition.DriveLetter)+':\\' } } })",
      "ConvertTo-Json -InputObject @($roots) -Compress",
    ].join('\n')
    const output = await command(shell, ['-NoProfile', '-NonInteractive', '-Command', script])
    try { return (JSON.parse(output) ?? []).filter(root => typeof root === 'string' && /^[A-Za-z]:\\$/.test(root)) } catch { return [] }
  }
  if (process.platform === 'darwin') {
    // Resolve actual mounted filesystems through df, then query diskutil.
    // Limit discovery to existing user/system temp and local /Volumes mounts.
    const candidates = [os.tmpdir()]
    try { for (const entry of await readdir('/Volumes', { withFileTypes: true }))
      if (entry.isDirectory()) candidates.push(path.join('/Volumes', entry.name)) } catch {}
    const mounts = new Set()
    for (const candidate of candidates) {
      const output = await command('/bin/df', ['-P', candidate])
      const line = output?.trimEnd().split('\n').at(-1)
      const match = line?.match(/^(\/dev\/disk\S+)\s+\d+\s+\d+\s+\d+\s+\d+%\s+(\/.*)$/)
      if (!match || mounts.has(match[2])) continue
      const info = await command('/usr/sbin/diskutil', ['info', match[1]])
      if (/^\s*Solid State:\s*Yes\s*$/m.test(info ?? '') &&
          /^\s*Device Location:\s*Internal\s*$/m.test(info ?? '')) mounts.add(match[2])
    }
    return [...mounts]
  }
  return []
}

async function solidStateMounts() {
  // One discovery per short-lived process, with a bounded refresh for the app.
  const now = Date.now()
  if (!inventory || now - inventory.at >= 60_000) inventory = { at: now, result: discoverSolidStateMounts() }
  return inventory.result
}

async function writableRoot(candidate, minimumFreeBytes) {
  try {
    const root = await realpath(candidate)
    const info = await stat(root, { bigint: true })
    if (!info.isDirectory()) return undefined
    await access(root, constants.W_OK | (process.platform === 'win32' ? 0 : constants.X_OK))
    const fs = await statfs(root, { bigint: true })
    const available = fs.bavail * fs.bsize
    if (available <= 0n || available < BigInt(minimumFreeBytes)) return undefined
    return { root, dev: info.dev, available }
  } catch { return undefined }
}

/** Select only writable, space-qualified local SSD roots. Prefer the ordinary
 * per-user temp when it already qualifies; otherwise existing app roots,
 * then writable SSD volume roots. No test writes to unselected volumes. */
export async function selectOptimStreamScratchRoot({ mode = 'auto', candidateRoots = [], minimumFreeBytes = 0 } = {}) {
  if (!['auto', 'system'].includes(mode) || !Number.isSafeInteger(minimumFreeBytes) || minimumFreeBytes < 0 ||
      !Array.isArray(candidateRoots) || candidateRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root)))
    throw new Error('Invalid OptimStream scratch selection options')
  const system = os.tmpdir()
  if (mode === 'system') return system
  const configured = configuredOptimStreamDataDirectory()
  if (configured) {
    const candidate = await writableRoot(path.join(configured, 'scratch'), minimumFreeBytes)
    if (!candidate) throw new Error('Configured OptimStream scratch must exist, be writable, and have enough free space')
    return candidate.root
  }
  const mounts = await solidStateMounts()
  const ssdDevices = new Set()
  for (const mount of mounts) {
    try { ssdDevices.add((await stat(mount, { bigint: true })).dev) } catch {}
  }
  const knownSSD = candidate => candidate && ssdDevices.has(candidate.dev)
  const ordinary = await writableRoot(system, minimumFreeBytes)
  if (knownSSD(ordinary)) return system
  const suitable = []
  for (const root of new Set(candidateRoots)) {
    const candidate = await writableRoot(root, minimumFreeBytes)
    if (knownSSD(candidate)) return candidate.root
  }
  for (const root of new Set(mounts)) {
    // Never place disposable files on the Unix root mount itself.
    if (process.platform !== 'win32' && path.resolve(root) === '/') continue
    const candidate = await writableRoot(root, minimumFreeBytes)
    if (knownSSD(candidate)) suitable.push(candidate)
  }
  suitable.sort((a,b) => a.available === b.available ? a.root.localeCompare(b.root) : a.available > b.available ? -1 : 1)
  if (suitable.length) return suitable[0].root
  if (ordinary || minimumFreeBytes === 0) return system
  throw new Error('No writable scratch root meets the requested free-space requirement')
}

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

export async function createOptimStreamScratch(options) {
  const root = await selectOptimStreamScratchRoot(options)
  const create = async directory => {
    const now = Date.now()
    if (now - (lastPruned.get(directory) ?? 0) >= graceMs) {
      await pruneOptimStreamScratch(directory)
      lastPruned.set(directory, now)
    }
    return mkdtemp(path.join(directory, prefix + process.pid + '-'))
  }
  try { return await create(root) }
  catch (error) {
    if (configuredOptimStreamDataDirectory() || root === os.tmpdir() || !['EACCES', 'EPERM', 'ENOSPC', 'ENOENT', 'EROFS'].includes(error?.code)) throw error
    if (options?.minimumFreeBytes && !await writableRoot(os.tmpdir(), options.minimumFreeBytes)) throw error
    return create(os.tmpdir())
  }
}

export async function cleanOptimStreamScratch(directory) {
  await rm(directory, { recursive: true, force: true })
}
