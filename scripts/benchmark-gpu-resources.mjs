import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdir, readFile } from 'node:fs/promises'
const execute = promisify(execFile)

const number = (value, maximum = Infinity) => {
  if (!/^\d+(?:\.\d+)?$/.test(value ?? '')) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed <= maximum ? parsed : null
}

/** Device-wide counters are explicitly distinct from benchmark process activity. */
export function parseNvidiaDevices(stdout) {
  return stdout.trim().split('\n').filter(Boolean).map(line => {
    const [uuid, pci, gpu, encoder, decoder, memory] = line.split(',').map(value => value.trim())
    if (!uuid?.startsWith('GPU-') || !pci) throw new Error('Invalid NVIDIA device identity')
    return { uuid, pci, gpuPercent: number(gpu, 100), encoderPercent: number(encoder, 100), decoderPercent: number(decoder, 100),
      usedMemoryMiB: number(memory) }
  })
}

export function parseNvidiaProcesses(stdout, pids) {
  return stdout.trim().split('\n').filter(Boolean).flatMap(line => {
    const [uuid, rawPid, memory] = line.split(',').map(value => value.trim())
    const pid = number(rawPid)
    return uuid?.startsWith('GPU-') && Number.isSafeInteger(pid) && pids.has(pid) ? [{ uuid, pid, usedMemoryMiB: number(memory) }] : []
  })
}

/** Standard DRM fdinfo exposes cumulative engine time per client, not global
 * utilization. Shared file descriptors must be deduplicated by device/client. */
export function parseDrmClient(raw) {
  const fields = Object.fromEntries(raw.split('\n').flatMap(line => {
    const index = line.indexOf(':')
    return index > 0 ? [[line.slice(0, index).trim(), line.slice(index + 1).trim()]] : []
  }))
  const device = fields['drm-pdev'], client = fields['drm-client-id'], driver = fields['drm-driver']
  if (!device || !client || !driver) return null
  const engines = {}, memory = {}
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith('drm-engine-') && /^\d+ ns$/.test(value)) engines[key.slice(11)] = Number(value.slice(0, -3))
    if (key.startsWith('drm-resident-') && /^\d+ KiB$/.test(value)) memory[key.slice(13)] = Number(value.slice(0, -4)) * 1024
  }
  return { device, client, driver, engines, residentBytes: memory }
}

async function drmClients(pids) {
  const clients = new Map()
  let unreadable = 0
  for (const pid of pids) {
    let files
    try { files = await readdir('/proc/' + pid + '/fdinfo') }
    catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) unreadable++; continue }
    for (const fd of files) {
      try {
        const client = parseDrmClient(await readFile('/proc/' + pid + '/fdinfo/' + fd, 'utf8'))
        if (client) clients.set(client.device + ':' + client.client, client)
      } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) unreadable++ }
    }
  }
  return { clients: [...clients.values()], unreadable }
}

export function createGpuSampler() {
  const devices = new Map(), compute = new Map(), drm = new Map(), previous = new Map()
  const errors = new Set()
  let nvidiaSamples = 0, computeSamples = 0, drmSamples = 0, drmUnreadable = 0, nvidiaAbsent = false
  function peak(target, field, value) {
    if (value !== null) target[field] = Math.max(target[field] ?? 0, value)
  }
  const query = fields => execute('nvidia-smi', [fields, '--format=csv,noheader,nounits'], { timeout: 3000, maxBuffer: 1024 * 1024 })
  return {
    async sample(pids) {
      const reads = [drmClients(pids)]
      if (!nvidiaAbsent) reads.push(query('--query-gpu=uuid,pci.bus_id,utilization.gpu,utilization.encoder,utilization.decoder,memory.used'),
        query('--query-compute-apps=gpu_uuid,pid,used_gpu_memory'))
      const [drmResult, nvidia, processes] = await Promise.allSettled(reads)
      if (drmResult.status === 'fulfilled') {
        const { clients, unreadable } = drmResult.value
        drmUnreadable += unreadable
        if (clients.length) drmSamples++
        const resident = new Map()
        for (const client of clients) {
          const key = client.device + ':' + client.client
          const target = drm.get(client.device) ?? { device: client.device, driver: client.driver, observedEngineNs: {}, peakSummedResidentBytes: {} }
          const before = previous.get(key)
          for (const [engine, value] of Object.entries(client.engines)) {
            if (before?.engines[engine] !== undefined) target.observedEngineNs[engine] = (target.observedEngineNs[engine] ?? 0) + Math.max(0, value - before.engines[engine])
          }
          previous.set(key, client)
          drm.set(client.device, target)
          const totals = resident.get(client.device) ?? {}
          for (const [region, bytes] of Object.entries(client.residentBytes)) totals[region] = (totals[region] ?? 0) + bytes
          resident.set(client.device, totals)
        }
        for (const [device, totals] of resident) for (const [region, bytes] of Object.entries(totals)) peak(drm.get(device).peakSummedResidentBytes, region, bytes)
      } else errors.add('DRM: ' + String(drmResult.reason))
      if (nvidia?.status === 'fulfilled') {
        try {
          const values = parseNvidiaDevices(nvidia.value.stdout)
          if (values.length) nvidiaSamples++
          for (const value of values) {
            const target = devices.get(value.uuid) ?? { uuid: value.uuid, pci: value.pci, samples: 0 }
            target.samples++
            for (const [field, metric] of [['peakGpuPercent', 'gpuPercent'], ['peakEncoderPercent', 'encoderPercent'], ['peakDecoderPercent', 'decoderPercent'], ['peakUsedMemoryMiB', 'usedMemoryMiB']]) peak(target, field, value[metric])
            devices.set(value.uuid, target)
          }
        } catch (error) { errors.add('NVIDIA device parse: ' + String(error)) }
      } else if (nvidia) {
        if (nvidia.reason?.code === 'ENOENT') nvidiaAbsent = true
        errors.add('NVIDIA device query: ' + String(nvidia.reason))
      }
      if (processes?.status === 'fulfilled') {
        computeSamples++
        const totals = new Map()
        for (const row of parseNvidiaProcesses(processes.value.stdout, pids)) {
          const total = totals.get(row.uuid) ?? { knownMiB: 0, unknown: 0, processes: 0 }
          total.processes++
          if (row.usedMemoryMiB === null) total.unknown++
          else total.knownMiB += row.usedMemoryMiB
          totals.set(row.uuid, total)
        }
        for (const [uuid, value] of totals) {
          const target = compute.get(uuid) ?? { uuid, samples: 0, incompleteSamples: 0 }
          target.samples++
          if (value.unknown) target.incompleteSamples++
          peak(target, 'peakKnownComputeMemoryMiB', value.knownMiB)
          peak(target, 'peakComputeProcesses', value.processes)
          compute.set(uuid, target)
        }
      } else if (processes && !nvidiaAbsent) errors.add('NVIDIA compute query: ' + String(processes.reason))
    },
    result() {
      return {
        status: nvidiaSamples || drmSamples ? errors.size || drmUnreadable ? 'partial' : 'sampled' : 'unavailable',
        nvidia: { deviceWideSamples: nvidiaSamples, computeQuerySamples: computeSamples, deviceWide: [...devices.values()], benchmarkComputeProcesses: [...compute.values()] },
        drm: { clientSamples: drmSamples, unreadableFdinfo: drmUnreadable, benchmarkClients: [...drm.values()] },
        errors: [...errors], limitations: ['NVIDIA utilization and total device memory include unrelated workloads; compute process memory excludes graphics-only clients.',
          'DRM engine time is a sampled lower bound; summed client resident memory can double-count shared allocations.',
          'Unsupported counters are absent, not zero. Short-lived processes can escape sampling.'],
      }
    },
  }
}
