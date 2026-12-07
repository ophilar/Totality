import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileIdentity, matchesFileIdentity } from './FileIdentity'

const run = promisify(execFile)
const sha256 = /^SHA256:[0-9a-f]{64}$/i
const maxPackets = 10_000
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const hexHash = (value: unknown): value is string => typeof value === 'string' && sha256.test(value)

export interface VideoPacketIdentity {
  digest: string
  packetCount: number
}

/** Parse complete, ordered evidence. Unknown or side-data-bearing inputs are not equivalent. */
export function parseVideoPacketIdentity(value: unknown): VideoPacketIdentity | undefined {
  if (!object(value) || !Array.isArray(value.streams) || value.streams.length !== 1 ||
      !Array.isArray(value.packets) || value.packets.length === 0 || value.packets.length > maxPackets) return undefined
  const [stream] = value.streams
  if (!object(stream) || stream.codec_type !== 'video' || typeof stream.codec_name !== 'string' ||
      !Number.isSafeInteger(stream.index) || typeof stream.time_base !== 'string' ||
      !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(stream.time_base) ||
      typeof stream.extradata_size !== 'number' || !Number.isSafeInteger(stream.extradata_size) ||
      stream.extradata_size <= 0 || !hexHash(stream.extradata_hash) || stream.side_data_list !== undefined) return undefined

  const packets: unknown[] = []
  for (const packet of value.packets) {
    if (!object(packet) || packet.codec_type !== 'video' || packet.stream_index !== stream.index ||
        !Number.isSafeInteger(packet.pts) || !Number.isSafeInteger(packet.dts) ||
        !Number.isSafeInteger(packet.duration) || Number(packet.duration) <= 0 ||
        typeof packet.size !== 'string' || !/^[1-9][0-9]*$/.test(packet.size) ||
        typeof packet.flags !== 'string' || !hexHash(packet.data_hash) || packet.side_data_list !== undefined) return undefined
    packets.push([packet.pts, packet.dts, packet.duration, packet.size, packet.flags, packet.data_hash])
  }
  // Include reported codec/stream metadata conservatively. A metadata mismatch is
  // allowed to miss a duplicate; it must not create a false match.
  return {
    digest: createHash('sha256').update(JSON.stringify([stream, packets])).digest('hex'),
    packetCount: packets.length,
  }
}

/** Only call for a generated sample inside its own output directory, never a source file. */
export async function probeGeneratedVideoPacketIdentity(
  executable: string, samplePath: string, sampleDirectory: string, signal?: AbortSignal,
): Promise<VideoPacketIdentity | undefined> {
  try {
    signal?.throwIfAborted()
    const directory = await realpath(sampleDirectory)
    const artifact = await realpath(samplePath)
    if (path.relative(directory, path.dirname(artifact)) !== '') return undefined
    const before = await stat(artifact)
    if (!before.isFile()) return undefined
    const result = await run(executable, [
      '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0', '-show_streams', '-show_packets',
      '-show_data_hash', 'SHA256', '-of', 'json', artifact,
    ], { signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
    signal?.throwIfAborted()
    if (result.stderr.trim() || !matchesFileIdentity(fileIdentity(before), await stat(artifact))) return undefined
    return parseVideoPacketIdentity(JSON.parse(result.stdout))
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}
