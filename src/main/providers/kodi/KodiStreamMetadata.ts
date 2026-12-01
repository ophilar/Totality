import type { AudioStreamInfo } from '../base/MediaProvider'
import { hasObjectAudio, normalizeAudioCodec, normalizeAudioChannels } from '../../services/MediaNormalizer'
import { calculateAudioBitrateFromFile, estimateAudioBitrate, selectBestAudioTrack } from '../utils/ProviderUtils'

interface KodiStreamAudio {
  codec?: string | null
  channels?: number | null
  language?: string | null
}

/** Shared Kodi bitrate arithmetic; the provider retains its missing-size policy. */
export function calculateKodiFileBitrate(fileSizeBytes: number, durationSeconds: number): number {
  if (!fileSizeBytes || !durationSeconds || durationSeconds <= 0) return 0
  return Math.round((fileSizeBytes * 8) / durationSeconds / 1000)
}

/** Shared stream projection; preserve raw RPC and normalized database codec/channel semantics. */
export function summarizeKodiAudio(
  streams: readonly KodiStreamAudio[] | undefined,
  title: string | undefined,
  totalBitrate: number,
  videoBitrate: number,
  representation: 'rpc' | 'database',
) {
  const source = streams ?? []
  const calculatedBitrate = calculateAudioBitrateFromFile(totalBitrate, videoBitrate, source.length)
  const audioTracks: AudioStreamInfo[] = source.map((stream, index) => ({
    codec: (representation === 'database' ? normalizeAudioCodec(stream.codec) : stream.codec) || 'Unknown',
    channels: (representation === 'database' ? normalizeAudioChannels(stream.channels, undefined) : stream.channels) || 2,
    language: stream.language || undefined,
    isDefault: index === 0,
    bitrate: calculatedBitrate > 0 && calculatedBitrate <= 20000
      ? calculatedBitrate : estimateAudioBitrate(stream.codec, stream.channels),
    hasObjectAudio: hasObjectAudio(stream.codec, null, title, null),
  }))
  const bestAudio = selectBestAudioTrack(audioTracks.map((track, index) => ({ ...track, index: track.index ?? index, bitrate: track.bitrate ?? 0 })))
  return { audioTracks, bestAudio, hasAnyObjectAudio: audioTracks.some(track => track.hasObjectAudio) }
}
