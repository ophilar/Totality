import type { AnalyzedAudioStream, AnalyzedSubtitleStream, AnalyzedVideoStream, EmbeddedMetadataTags, FileAnalysisResult } from '../MediaFileAnalyzer'
import { hasObjectAudio } from '../MediaNormalizer'
import { detectHdrFormat, estimateAudioBitrate, extractBitDepth, findDolbyVisionSideData, parseFrameRate } from './ffprobeMetadata'

// FFprobe JSON output types
interface FFprobeStream {
  index: number
  codec_name?: string
  codec_long_name?: string
  codec_type: 'video' | 'audio' | 'subtitle' | 'data'
  profile?: string
  level?: number
  width?: number
  height?: number
  coded_width?: number
  coded_height?: number
  pix_fmt?: string
  color_space?: string
  color_transfer?: string
  color_primaries?: string
  field_order?: string
  r_frame_rate?: string
  avg_frame_rate?: string
  bit_rate?: string
  bits_per_raw_sample?: string
  sample_rate?: string
  channels?: number
  channel_layout?: string
  sample_fmt?: string
  bits_per_sample?: number
  duration?: string
  time_base?: string
  tags?: {
    language?: string
    title?: string
    BPS?: string
    'BPS-eng'?: string
    NUMBER_OF_BYTES?: string
    'NUMBER_OF_BYTES-eng'?: string
    [key: string]: string | undefined
  }
  disposition?: {
    default: number
    dub: number
    original: number
    comment: number
    lyrics: number
    karaoke: number
    forced: number
    hearing_impaired: number
    visual_impaired: number
    clean_effects: number
    attached_pic: number
    timed_thumbnails: number
  }
  side_data_list?: Array<{
    side_data_type: string
    [key: string]: unknown
  }>
}

interface FFprobeFormat {
  filename: string
  nb_streams: number
  nb_programs: number
  format_name: string
  format_long_name: string
  start_time?: string
  duration?: string
  size?: string
  bit_rate?: string
  probe_score: number
  tags?: {
    [key: string]: string
  }
}

export interface FFprobeOutput {
  streams: FFprobeStream[]
  format: FFprobeFormat
}

export const FFPROBE_METADATA_VERSION = 1

export function parseFFprobeOutput(filePath: string, output: FFprobeOutput, log?: (message: string) => void): FileAnalysisResult {
  const result: FileAnalysisResult = {
    success: true,
    metadataProbeVersion: FFPROBE_METADATA_VERSION,
    filePath,
    audioTracks: [],
    subtitleTracks: [],
  }

  // Parse format info
  if (output.format) {
    result.container = output.format.format_name
    result.fileSizeBytes = output.format.size ? parseInt(output.format.size, 10) : undefined
    result.durationMs = output.format.duration
      ? Math.round(parseFloat(output.format.duration) * 1000)
      : undefined
    result.overallBitrateKbps = output.format.bit_rate
      ? Math.round(parseInt(output.format.bit_rate, 10) / 1000)
      : undefined

    // Extract embedded metadata tags from container
    if (output.format.tags) {
      const tags = output.format.tags
      const embeddedMetadata: EmbeddedMetadataTags = {}

      // Title - try multiple common tag names
      const titleTag = tags.title || tags.TITLE
      if (titleTag && titleTag.trim()) {
        embeddedMetadata.title = titleTag.trim()
      }

      // Year - from date, year, or DATE tags
      const dateTag = tags.date || tags.DATE || tags.year || tags.YEAR || tags.creation_time
      if (dateTag) {
        // Extract year from various formats: "2020", "2020-01-15", "2020-01-15T00:00:00Z"
        const yearMatch = dateTag.match(/^(\d{4})/)
        if (yearMatch) {
          embeddedMetadata.year = parseInt(yearMatch[1], 10)
        }
      }

      // Description/synopsis
      const descriptionTag = tags.description || tags.DESCRIPTION || tags.synopsis || tags.SYNOPSIS || tags.comment || tags.COMMENT
      if (descriptionTag && descriptionTag.trim()) {
        embeddedMetadata.description = descriptionTag.trim()
      }

      // TV show specific tags (common in MKV)
      const showTag = tags.show || tags.SHOW || tags['WM/WMCollectionGroupID'] || tags.album // album used for show in some cases
      if (showTag && showTag.trim()) {
        embeddedMetadata.showName = showTag.trim()
      }

      // Season number
      const seasonTag = tags.season_number || tags.SEASON_NUMBER || tags['WM/MediaClassSeasonNumber'] || tags.season || tags.SEASON
      if (seasonTag) {
        const seasonNum = parseInt(seasonTag, 10)
        if (!isNaN(seasonNum) && seasonNum > 0) {
          embeddedMetadata.seasonNumber = seasonNum
        }
      }

      // Episode number (sort order)
      const episodeTag = tags.episode_sort || tags.EPISODE_SORT || tags.episode || tags.EPISODE ||
                        tags['WM/MediaClassTrackNumber'] || tags.track || tags.TRACK
      if (episodeTag) {
        const episodeNum = parseInt(episodeTag, 10)
        if (!isNaN(episodeNum) && episodeNum > 0) {
          embeddedMetadata.episodeNumber = episodeNum
        }
      }

      // Episode title (might be different from main title for TV)
      const episodeTitleTag = tags.episode_id || tags.EPISODE_ID
      if (episodeTitleTag && episodeTitleTag.trim()) {
        embeddedMetadata.episodeTitle = episodeTitleTag.trim()
      }

      // Only add if we found any metadata
      if (Object.keys(embeddedMetadata).length > 0) {
        result.embeddedMetadata = embeddedMetadata
      }
    }
  }

  // Parse streams
  for (const stream of output.streams) {
    // Check for embedded artwork (attached picture)
    if (stream.disposition?.attached_pic === 1) {
      result.embeddedArtwork = {
        hasArtwork: true,
        mimeType: getArtworkMimeType(stream.codec_name),
        streamIndex: stream.index,
      }
      continue // Skip adding as video stream
    }

    switch (stream.codec_type) {
      case 'video':
        // Only use first video stream (and not attached pictures)
        if (!result.video) {
          result.video = parseVideoStream(stream, result.durationMs, log)
        }
        break
      case 'audio':
        result.audioTracks.push(parseAudioStream(stream, result.durationMs, log))
        break
      case 'subtitle':
        result.subtitleTracks.push(parseSubtitleStream(stream))
        break
    }
  }

  // Calculate video bitrate from file size and duration (more accurate than metadata)
  // MKV files frequently have inaccurate bitrate values in their metadata tags
  if (result.video && result.fileSizeBytes && result.durationMs) {
    const durationSeconds = result.durationMs / 1000

    // Calculate total bitrate from file: (bytes * 8) / seconds / 1000 = kbps
    const calculatedTotalBitrate = Math.round((result.fileSizeBytes * 8) / durationSeconds / 1000)

    // Sum audio bitrates (from metadata or estimates)
    let totalAudioBitrate = result.audioTracks.reduce((sum, t) => sum + (t.bitrateKbps || 0), 0)

    // Cap audio at 30% of total - audio can't exceed this in a typical video file
    // This prevents over-estimated lossless audio (TrueHD/DTS-HD MA) from inflating audio total
    const maxAudioBitrate = Math.round(calculatedTotalBitrate * 0.30)
    if (totalAudioBitrate > maxAudioBitrate) {
      log?.(`[MediaFileAnalyzer] Audio estimate (${totalAudioBitrate} kbps) exceeds 30% of total (${calculatedTotalBitrate} kbps). Capping at ${maxAudioBitrate} kbps.`)
      totalAudioBitrate = maxAudioBitrate
    }

    const calculatedVideoBitrate = Math.max(0, calculatedTotalBitrate - totalAudioBitrate)

    const metadataBitrate = result.video.bitrateKbps
    if (metadataBitrate) {
      // If stream metadata bitrate differs significantly from calculated (< 50% or > 150%), use calculated
      const ratio = metadataBitrate / calculatedVideoBitrate
      if (ratio < 0.5 || ratio > 1.5) {
        log?.(`[MediaFileAnalyzer] Stream bitrate (${metadataBitrate} kbps) differs significantly from calculated (${calculatedVideoBitrate} kbps). Using calculated.`)
        result.video.bitrateKbps = calculatedVideoBitrate
      } else {
        log?.(`[MediaFileAnalyzer] Stream bitrate (${metadataBitrate} kbps) matches calculated (${calculatedVideoBitrate} kbps). Using metadata.`)
      }
    } else {
      // No metadata bitrate, use calculated
      result.video.bitrateKbps = calculatedVideoBitrate
      log?.(`[MediaFileAnalyzer] Video bitrate: ${calculatedVideoBitrate} kbps (total: ${calculatedTotalBitrate} - audio: ${totalAudioBitrate})`)
    }
  } else if (result.video && result.overallBitrateKbps && !result.video.bitrateKbps) {
    // Fallback: use overall bitrate from format if no file size available
    let totalAudioBitrate = result.audioTracks.reduce((sum, t) => sum + (t.bitrateKbps || 0), 0)
    // Cap audio at 30% of overall bitrate
    const maxAudioBitrate = Math.round(result.overallBitrateKbps * 0.30)
    if (totalAudioBitrate > maxAudioBitrate) {
      totalAudioBitrate = maxAudioBitrate
    }
    result.video.bitrateKbps = Math.max(0, result.overallBitrateKbps - totalAudioBitrate)
    log?.(`[MediaFileAnalyzer] Using format bitrate fallback: ${result.video.bitrateKbps} kbps (overall: ${result.overallBitrateKbps} - audio: ${totalAudioBitrate})`)
  }

  return result
}

/**
 * Get MIME type for artwork based on codec name
 */
function getArtworkMimeType(codecName?: string): string {
  if (!codecName) return 'image/jpeg'
  const codec = codecName.toLowerCase()
  if (codec === 'png') return 'image/png'
  if (codec === 'bmp') return 'image/bmp'
  if (codec === 'gif') return 'image/gif'
  if (codec === 'webp') return 'image/webp'
  return 'image/jpeg' // Default to JPEG (most common for album art)
}

function parseStreamTimestampPrecision(stream: FFprobeStream): { timestampPrecisionMs?: number } {
  const parts = stream.time_base?.match(/^(\d+)\/(\d+)$/)
  if (!parts) return {}
  const precision = Number(parts[1]) * 1000 / Number(parts[2])
  return Number.isFinite(precision) && precision > 0 ? { timestampPrecisionMs: precision } : {}
}

function parseVideoStream(stream: FFprobeStream, durationMs?: number, log?: (message: string) => void): AnalyzedVideoStream {
  const bitrate = extractBitrate(stream, durationMs, log)
  const frameRate = parseFrameRate(stream.avg_frame_rate || stream.r_frame_rate)
  const bitDepth = extractBitDepth(stream)
  const hdrFormat = detectHdrFormat(stream)
  const dvProfile = findDolbyVisionSideData(stream.side_data_list)?.dv_profile
  const dolbyVisionProfile = typeof dvProfile === 'number' ? dvProfile : typeof dvProfile === 'string' && /^\d+$/.test(dvProfile) ? Number(dvProfile) : undefined

  return {
    index: stream.index,
    ...parseStreamTimestampPrecision(stream),
    codec: stream.codec_name || 'unknown',
    profile: stream.profile,
    level: stream.level,
    width: stream.width || stream.coded_width || 0,
    height: stream.height || stream.coded_height || 0,
    bitrateKbps: bitrate,
    frameRate,
    bitDepth,
    pixelFormat: stream.pix_fmt,
    colorSpace: stream.color_space,
    colorTransfer: stream.color_transfer,
    colorPrimaries: stream.color_primaries,
    hdrFormat,
    dolbyVisionProfile,
  }
}

function parseAudioStream(stream: FFprobeStream, durationMs?: number, log?: (message: string) => void): AnalyzedAudioStream {
  let bitrate = extractBitrate(stream, durationMs, log)
  const objectAudio = hasObjectAudio(stream.codec_name, stream.profile, stream.tags?.title, stream.channel_layout)
  const codec = stream.codec_name?.toLowerCase() || 'unknown'
  const channels = stream.channels || 2

  // Estimate bitrate for codecs that don't report it
  if (!bitrate) {
    bitrate = estimateAudioBitrate(codec, channels, stream.profile, stream.sample_rate)
  }

  return {
    index: stream.index,
    ...parseStreamTimestampPrecision(stream),
    codec: stream.codec_name || 'unknown',
    profile: stream.profile,
    channels,
    channelLayout: stream.channel_layout,
    bitrateKbps: bitrate,
    sampleRate: stream.sample_rate ? parseInt(stream.sample_rate, 10) : undefined,
    bitDepth: stream.bits_per_sample || (stream.bits_per_raw_sample ? parseInt(stream.bits_per_raw_sample, 10) : undefined),
    language: stream.tags?.language,
    title: stream.tags?.title,
    isDefault: stream.disposition?.default === 1,
    hasObjectAudio: objectAudio,
  }
}

function parseSubtitleStream(stream: FFprobeStream): AnalyzedSubtitleStream {
  return {
    index: stream.index,
    codec: stream.codec_name || 'unknown',
    language: stream.tags?.language,
    title: stream.tags?.title,
    isDefault: stream.disposition?.default === 1,
    isForced: stream.disposition?.forced === 1,
  }
}

function extractBitrate(stream: FFprobeStream, durationMs?: number, log?: (message: string) => void): number | undefined {
  // Try stream bit_rate first
  if (stream.bit_rate) {
    const bitrate = Math.round(parseInt(stream.bit_rate, 10) / 1000)
    log?.(`[MediaFileAnalyzer] Bitrate from stream.bit_rate: ${bitrate} kbps`)
    return bitrate
  }

  // Try BPS tag (common in MKV statistics tags)
  const bps = stream.tags?.BPS || stream.tags?.['BPS-eng']
  if (bps) {
    const bitrate = Math.round(parseInt(bps, 10) / 1000)
    log?.(`[MediaFileAnalyzer] Bitrate from BPS tag: ${bitrate} kbps`)
    return bitrate
  }

  // Try calculating from NUMBER_OF_BYTES (MKV statistics tag)
  const numBytes = stream.tags?.NUMBER_OF_BYTES || stream.tags?.['NUMBER_OF_BYTES-eng']
  const streamDuration = stream.duration ? parseFloat(stream.duration) * 1000 : durationMs
  if (numBytes && streamDuration && streamDuration > 0) {
    const bytes = parseInt(numBytes, 10)
    const durationSec = streamDuration / 1000
    const bitrate = Math.round((bytes * 8) / durationSec / 1000)
    log?.(`[MediaFileAnalyzer] Bitrate from NUMBER_OF_BYTES: ${bitrate} kbps (${bytes} bytes / ${durationSec.toFixed(1)}s)`)
    return bitrate
  }

  log?.(`[MediaFileAnalyzer] No bitrate found in stream metadata`)
  return undefined
}
