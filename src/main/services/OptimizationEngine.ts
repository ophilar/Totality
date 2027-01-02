/** A shared per-process device admission queue. CPU-only jobs run exclusively;
 * physical GPU ids (not encoder names) own lanes. No nested leases. */
export function createOptimizationDeviceScheduler() {
  const active = new Set<string | undefined>()
  type Pending = { gpuId?: string; signal?: AbortSignal; start: () => void; cancel: () => void }
  const waiting: Pending[] = []
  const pump = () => {
    for (let index = 0; index < waiting.length;) {
      const job = waiting[index]
      if (job.signal?.aborted) { waiting.splice(index, 1); job.cancel(); continue }
      const available = job.gpuId === undefined ? active.size === 0 :
        !active.has(undefined) && !active.has(job.gpuId)
      if (!available) {
        // Do not starve a CPU-only probe by admitting more GPU work ahead of it.
        if (job.gpuId === undefined) break
        index++
        continue
      }
      waiting.splice(index, 1)
      active.add(job.gpuId)
      job.start()
    }
  }
  return {
    async run<T>(gpuId: string | undefined, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
      signal?.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          const index = waiting.indexOf(job)
          if (index >= 0) waiting.splice(index, 1)
          signal?.removeEventListener('abort', cancel)
          reject(signal?.reason)
          if (index >= 0) pump()
        }
        const job: Pending = { gpuId, signal, cancel, start: () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        } }
        waiting.push(job)
        signal?.addEventListener('abort', cancel, { once: true })
        pump()
      })
      try {
        signal?.throwIfAborted()
        return await work()
      } finally {
        active.delete(gpuId)
        pump()
      }
    },
  }
}
