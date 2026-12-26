import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNvidiaDevices, parseNvidiaProcesses, parseDrmClient } from './benchmark-gpu-resources.mjs'
test('NVIDIA unsupported values stay unknown', () => {
  assert.deepEqual(parseNvidiaDevices('GPU-a, 00000000:01:00.0, 42, 95, [N/A], 2048'), [{ uuid: 'GPU-a', pci: '00000000:01:00.0', gpuPercent: 42, encoderPercent: 95, decoderPercent: null, usedMemoryMiB: 2048 }])
})
test('NVIDIA compute memory only includes observed benchmark PIDs', () => {
  assert.deepEqual(parseNvidiaProcesses('GPU-a, 42, 128\nGPU-a, 99, 512\nGPU-b, 43, [N/A]', new Set([42, 43])), [{ uuid: 'GPU-a', pid: 42, usedMemoryMiB: 128 }, { uuid: 'GPU-b', pid: 43, usedMemoryMiB: null }])
})
test('DRM client counters preserve units and distinguish resident memory', () => {
  const raw = 'drm-driver: i915\ndrm-pdev: 0000:00:02.0\ndrm-client-id: 7\ndrm-engine-video: 123 ns\ndrm-resident-local: 16 KiB\ndrm-total-local: 32 KiB'
  assert.deepEqual(parseDrmClient(raw), { device: '0000:00:02.0', client: '7', driver: 'i915', engines: { video: 123 }, residentBytes: { local: 16384 } })
  assert.equal(parseDrmClient('pos: 0'), null)
})
