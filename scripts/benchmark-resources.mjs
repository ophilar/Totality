import { readdir, readFile, lstat } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { createGpuSampler } from './benchmark-gpu-resources.mjs'

/** /proc stat comm may include spaces and parentheses. Fields begin after its final ')'. */
export function parseProcessStat(raw) {
  const close = raw.lastIndexOf(')')
  const pid = Number(raw.slice(0, raw.indexOf(' ')))
  const fields = raw.slice(close + 2).trim().split(/\s+/)
  const result = { pid, parent: Number(fields[1]), ticks: Number(fields[11]) + Number(fields[12]), start: fields[19], rssPages: Number(fields[21]) }
  if (close < 0 || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(result.parent) ||
      !Number.isSafeInteger(result.ticks) || result.ticks < 0 || !/^\d+$/.test(result.start ?? '') ||
      !Number.isSafeInteger(result.rssPages) || result.rssPages < 0) throw new Error('Invalid Linux process stat')
  return result
}

export function processTree(records, rootPid) {
  const children = new Map()
  for (const record of records) {
    const group = children.get(record.parent) ?? []
    group.push(record)
    children.set(record.parent, group)
  }
  const root = records.find(record => record.pid === rootPid)
  if (!root) return []
  const result = [root], seen = new Set([rootPid])
  for (let i = 0; i < result.length; i++) {
    for (const child of children.get(result[i].pid) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      result.push(child)
    }
  }
  return result
}

async function readTree(rootPid) {
  const records = []
  let vanished = 0, unreadable = 0
  // Sequential directory reads avoid an unbounded file-descriptor fanout.
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try { records.push(parseProcessStat(await readFile('/proc/' + name + '/stat', 'utf8'))) }
    catch (error) {
      if (['ENOENT', 'ESRCH'].includes(error.code)) vanished++
      else unreadable++
    }
  }
  return { records: processTree(records, rootPid), vanished, unreadable }
}

async function directoryUsage(root) {
  let logical = 0, allocated = 0, vanished = 0
  const seen = new Set()
  async function visit(file) {
    let info
    try { info = await lstat(file) } catch (error) {
      if (error.code === 'ENOENT') { vanished++; return }
      throw error
    }
    if (info.isSymbolicLink()) return
    const key = info.dev + ':' + info.ino
    if (seen.has(key)) return
    seen.add(key)
    if (info.isDirectory()) {
      let entries
      try { entries = await readdir(file) } catch (error) {
        if (error.code === 'ENOENT') { vanished++; return }
        throw error
      }
      for (const name of entries) await visit(path.join(file, name))
    } else if (info.isFile()) {
      logical += info.size
      allocated += info.blocks * 512
    }
  }
  await visit(root)
  return { logical, allocated, vanished }
}

/** Sample the harness and descendant processes (Electron and FFmpeg), plus
 * disposable-run files. CPU ticks are a lower bound; short-lived children can
 * escape observation. RSS is summed, not unique physical memory. */
export async function startResourceSampler(root, intervalMs = 2000) {
  if (process.platform !== 'linux') throw new Error('Resource sampling requires Linux /proc')
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new Error('Invalid resource sampling interval')
  const getconf = key => Number(execFileSync('getconf', [key], { encoding: 'utf8' }).trim())
  const ticksPerSecond = getconf('CLK_TCK'), pageBytes = getconf('PAGESIZE')
  if (!(ticksPerSecond > 0 && pageBytes > 0)) throw new Error('Missing Linux process accounting units')
  const started = performance.now()
  const previous = new Map()
  const gpu = createGpuSampler()
  let stopped = false, pending, timer, last, ticks = 0, samples = 0, vanished = 0, unreadable = 0, diskVanished = 0
  let peakRssBytes = 0, peakProcesses = 0, peakLogicalBytes = 0, peakAllocatedBytes = 0, baseline
  const errors = []
  async function sample() {
    const tree = await readTree(process.pid)
    if (!tree.records.length) throw new Error('Benchmark process tree disappeared')
    const now = performance.now()
    for (const record of tree.records) {
      const key = record.pid + ':' + record.start
      const before = previous.get(key)
      if (before !== undefined) ticks += Math.max(0, record.ticks - before)
      // No preexisting CPU is assigned to a newly observed process. This is a
      // conservative delta and deliberately excludes its unobserved lifetime.
      previous.set(key, record.ticks)
    }
    const [disk] = await Promise.all([directoryUsage(root), gpu.sample(new Set(tree.records.map(record => record.pid)))])
    const rssBytes = tree.records.reduce((sum, record) => sum + record.rssPages * pageBytes, 0)
    last = { elapsedMs: Math.round(now - started), rssBytes, processes: tree.records.length, logicalBytes: disk.logical, allocatedBytes: disk.allocated }
    baseline ??= last
    samples++
    vanished += tree.vanished
    unreadable += tree.unreadable
    diskVanished += disk.vanished
    peakRssBytes = Math.max(peakRssBytes, rssBytes)
    peakProcesses = Math.max(peakProcesses, tree.records.length)
    peakLogicalBytes = Math.max(peakLogicalBytes, disk.logical)
    peakAllocatedBytes = Math.max(peakAllocatedBytes, disk.allocated)
  }
  const collect = () => sample().catch(error => { errors.push(String(error)) })
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(() => {
      pending = collect().finally(schedule)
    }, intervalMs)
  }
  await collect()
  schedule()
  return {
    async stop() {
      stopped = true
      clearTimeout(timer)
      await pending
      await collect()
      return {
        status: errors.length || unreadable || samples < 2 ? 'partial' : 'sampled',
        intervalMs, samples, elapsedMs: Math.round(performance.now() - started),
        observedCpuSecondsLowerBound: ticks / ticksPerSecond, peakSummedRssBytes: peakRssBytes,
        peakProcesses, peakLogicalBytes, peakAllocatedBytes,
        additionalPeakLogicalBytes: baseline ? peakLogicalBytes - baseline.logicalBytes : null,
        additionalPeakAllocatedBytes: baseline ? peakAllocatedBytes - baseline.allocatedBytes : null,
        baseline, last, vanishedProcEntries: vanished, unreadableProcEntries: unreadable, vanishedDiskEntries: diskVanished, errors,
        gpu: gpu.result(),
      }
    },
  }
}
