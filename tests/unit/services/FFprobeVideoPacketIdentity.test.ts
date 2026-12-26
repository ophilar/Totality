import { describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { parseVideoPacketIdentity, probeGeneratedVideoPacketIdentity } from '@main/services/utils/ffprobeVideoPacketIdentity'

const hash = (digit: string) => 'SHA256:' + digit.repeat(64)
const fixture = () => ({
  streams: [{ index: 0, codec_type: 'video', codec_name: 'hevc', time_base: '1/1000',
    extradata_size: 80, extradata_hash: hash('a') }],
  packets: [0, 42].map(pts => ({
    codec_type: 'video', stream_index: 0, pts, dts: pts - 42, duration: 42,
    size: '200', flags: '___', data_hash: hash('c'), pos: '37',
  })),
})

describe('generated video packet identity', () => {
  it('ignores container byte positions but preserves ordered packet and stream evidence', () => {
    const original = fixture()
    const copied = fixture()
    copied.packets[0].pos = '900'
    expect(parseVideoPacketIdentity(original)?.packetCount).toBe(2)
    expect(parseVideoPacketIdentity(original)).toStrictEqual(parseVideoPacketIdentity(copied))
    copied.packets.reverse()
    expect(parseVideoPacketIdentity(copied)?.digest).not.toBe(parseVideoPacketIdentity(original)?.digest)
  })

  it.each(['payload', 'timestamp', 'flags', 'codec-private data'] as const)('distinguishes a near miss in %s', field => {
    const changed = fixture()
    if (field === 'payload') changed.packets[0].data_hash = hash('d')
    if (field === 'timestamp') changed.packets[0].pts++
    if (field === 'flags') changed.packets[0].flags = 'K__'
    if (field === 'codec-private data') changed.streams[0].extradata_hash = hash('b')
    expect(parseVideoPacketIdentity(changed)?.digest).not.toBe(parseVideoPacketIdentity(fixture())?.digest)
  })

  it('returns unknown for missing timing, missing private data, unsupported side data, or too many packets', () => {
    const base = fixture()
    expect(parseVideoPacketIdentity({ ...base, packets: [{ ...base.packets[0], dts: undefined }] })).toBeUndefined()
    expect(parseVideoPacketIdentity({ ...base, streams: [{ ...base.streams[0], extradata_hash: undefined }] })).toBeUndefined()
    expect(parseVideoPacketIdentity({ ...base, packets: [{ ...base.packets[0], side_data_list: [{}] }] })).toBeUndefined()
    expect(parseVideoPacketIdentity({ ...base, packets: Array(10001).fill(base.packets[0]) })).toBeUndefined()
  })
})

const { execute, realpath, stat } = vi.hoisted(() => ({ execute: vi.fn(), realpath: vi.fn(), stat: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: execute }))
vi.mock('node:fs/promises', () => ({ realpath, stat }))

it('invokes a capped, cancellable file-only probe and rejects artifacts outside the sample directory', async () => {
  execute.mockClear()
  realpath.mockImplementation(async value => value)
  const fingerprint = { size: 400, mtimeMs: 2, ctimeMs: 1, ino: 123, isFile: () => true }
  stat.mockResolvedValue(fingerprint)
  execute.mockImplementation((_exe, _args, _opts, callback) => callback(null, { stdout: JSON.stringify(fixture()), stderr: '' }))
  const sampleDir = path.resolve('generated-samples')
  const samplePath = path.join(sampleDir, 'probe.mkv')
  const { signal } = new AbortController()
  expect(await probeGeneratedVideoPacketIdentity('ffprobe', samplePath, sampleDir, signal)).toStrictEqual(parseVideoPacketIdentity(fixture()))
  expect(execute).toHaveBeenCalledWith('ffprobe', expect.arrayContaining(['-protocol_whitelist', 'file', '-show_packets', 'SHA256', samplePath]),
    expect.objectContaining({ signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }), expect.any(Function))
  expect(await probeGeneratedVideoPacketIdentity('ffprobe', path.resolve('outside.mkv'), sampleDir, signal)).toBeUndefined()
  expect(execute).toHaveBeenCalledTimes(1)
  const stopped = new AbortController()
  stopped.abort()
  await expect(probeGeneratedVideoPacketIdentity('ffprobe', samplePath, sampleDir, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(execute).toHaveBeenCalledTimes(1)
})