
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { TranscodeOptions } from './types'
import type { PlaybackTargetProfile } from '@main/types/playbackTarget'
import { getPlaybackTargetContainers } from '@main/types/playbackTarget'
import { buildStreamSelectionPlan } from './StreamSelectionPlan'
import { APP_CONFIG } from '@main/config'
import { normalizeAudioCodec, normalizeSubtitleFormat, normalizeVideoCodec } from '../MediaNormalizer'
import { assertVideoCodecConversion } from './OptimizationCodecPolicy'
import { assertDolbyVisionVideoEncodingAllowed } from './HdrTranscodingPolicy'

// Main-tier bitrate limits in bits/s: ITU-T H.265 Annex A and AV1 Annex A.
const MAIN_TIER_BITRATE_LIMITS: Record<string, Record<number, number>> = {
  hevc: { 10: 128000, 20: 1500000, 21: 3000000, 30: 6000000, 31: 10000000, 40: 12000000, 41: 20000000, 50: 25000000, 51: 40000000, 52: 60000000, 60: 60000000, 61: 120000000, 62: 240000000 },
  av1: { 20: 1500000, 21: 3000000, 30: 6000000, 31: 10000000, 40: 12000000, 41: 20000000, 50: 30000000, 51: 40000000, 52: 60000000, 53: 60000000, 60: 60000000, 61: 100000000, 62: 160000000, 63: 160000000 },
}

export interface TargetTranscodePlan {
  container: 'mkv' | 'mp4'
  width: number
  height: number
  bitDepth: number
  profile: string
  level: number
  hdrFormat: string
  videoFilter: string
  inputArgs: string[]
  maximumVideoBitrate: number
  audio: Array<{ sourceIndex: number; codec: string; bitrateKbps?: number; channels: number }>
  changes: string[]
}

export function validateTargetTranscodeBitrate(plan: TargetTranscodePlan, analysis: FileAnalysisResult): void {
  const peakBitrate = analysis.deepAnalysis?.peakBitrate
  if (peakBitrate === undefined) throw new Error('Measured peak video bitrate is required to verify the playback limit')
  if (peakBitrate * 1000 > plan.maximumVideoBitrate) throw new Error(`Measured peak video bitrate ${peakBitrate * 1000} bits/s exceeds the playback limit of ${plan.maximumVideoBitrate} bits/s`)
}

export function buildTargetTranscodePlan(analysis: FileAnalysisResult, profile: PlaybackTargetProfile, options: TranscodeOptions): TargetTranscodePlan {
  const video = analysis.video!
  assertDolbyVisionVideoEncodingAllowed(analysis)
  assertVideoCodecConversion(video?.codec, options.targetCodec)
  const definition = profile.definition
  const streams = buildStreamSelectionPlan(analysis, options)
  if (!definition.video.codecs.some(codec => normalizeVideoCodec(codec) === normalizeVideoCodec(options.targetCodec))) throw new Error(`Select a video codec supported by ${profile.name}`)
  const container = options.targetContainer
  const allowedContainers = getPlaybackTargetContainers(profile, video).map(candidate => candidate.toLowerCase())
  const requestedContainer = container === 'mkv' ? 'matroska' : container ?? ''
  if (!container || !allowedContainers.includes(requestedContainer)) throw new Error(`Container ${container || 'unspecified'} is not supported for this video by ${profile.name}`)
  const scale = Math.min(1, definition.video.maxWidth / video.width, definition.video.maxHeight / video.height)
  const width = Math.floor(video.width * scale / 2) * 2, height = Math.floor(video.height * scale / 2) * 2
  const bitDepth = definition.video.bitDepths.includes(video.bitDepth!) ? video.bitDepth! : definition.video.bitDepths.includes(10) ? 10 : 8
  const outputProfile = options.targetCodec === 'hevc' ? (bitDepth === 10 ? 'Main 10' : 'Main') : 'Main'
  if (!definition.video.profiles.includes(outputProfile)) throw new Error(`The target does not support ${outputProfile}`)
  const level = Math.max(...definition.video.levels)
  const sourceHdr = video.hdrFormat || 'SDR'
  const hdrFormat = sourceHdr === 'SDR' ? 'SDR' : options.targetHdrFormat ?? (definition.hdr.formats.includes(sourceHdr) ? sourceHdr : undefined)
  if (!hdrFormat || (hdrFormat !== 'SDR' && !definition.hdr.formats.includes(hdrFormat))) throw new Error('Select a supported output color format')
  const changes: string[] = []
  if (scale < 1) changes.push(`Resize ${video.width}×${video.height} to ${width}×${height}`)
  if (hdrFormat !== sourceHdr) changes.push(`Convert ${sourceHdr} to ${hdrFormat}${sourceHdr === 'Dolby Vision' || sourceHdr === 'HDR10+' ? '; dynamic HDR metadata will not be retained' : ''}`)
  const audio = analysis.audioTracks.filter(track => streams.audioStreamIndexes.includes(track.index)).map(track => {
    if (track.channels > definition.audio.maxChannels || (track.hasObjectAudio && !definition.audio.objectAudio)) throw new Error(`Audio stream ${track.index} is incompatible; channel count and object audio must be preserved`)
    const protectedTrack = track.hasObjectAudio || track.isCommentary || track.isAudioDescription || track.isAccessibility
    const requestedCodec = options.targetAudioCodec
    if (requestedCodec && !protectedTrack && normalizeAudioCodec(requestedCodec) !== normalizeAudioCodec(track.codec, track.profile)) {
      if (!definition.audio.codecs.some(codec => normalizeAudioCodec(codec) === normalizeAudioCodec(requestedCodec))) throw new Error(`Audio codec ${requestedCodec} is not supported by ${profile.name}`)
      const bitrateKbps = track.channels >= 6 ? APP_CONFIG.transcoding.audioSurroundTargetBitrateKbps : APP_CONFIG.transcoding.audioStereoTargetBitrateKbps
      changes.push(`Convert audio stream ${track.index} from ${track.codec} to ${requestedCodec}, preserving ${track.channels} channels`)
      return { sourceIndex: track.index, codec: requestedCodec, bitrateKbps, channels: track.channels }
    }
    if (definition.audio.codecs.some(codec => normalizeAudioCodec(codec) === normalizeAudioCodec(track.codec, track.profile))) return { sourceIndex: track.index, codec: track.codec, channels: track.channels }
    if (protectedTrack) throw new Error(`Protected audio stream ${track.index} requires codec preservation`)
    const codec = requestedCodec
    if (!codec || !definition.audio.codecs.some(supportedCodec => normalizeAudioCodec(supportedCodec) === normalizeAudioCodec(codec)) || !['aac', 'ac3', 'eac3'].includes(codec)) throw new Error(`Select a supported audio codec for stream ${track.index}`)
    const bitrateKbps = track.channels >= 6 ? APP_CONFIG.transcoding.audioSurroundTargetBitrateKbps : APP_CONFIG.transcoding.audioStereoTargetBitrateKbps
    changes.push(`Convert audio stream ${track.index} from ${track.codec} to ${codec}, preserving ${track.channels} channels`)
    return { sourceIndex: track.index, codec, bitrateKbps, channels: track.channels }
  })
  for (const track of analysis.subtitleTracks.filter(track => streams.subtitleStreamIndexes.includes(track.index))) {
    const codec = normalizeSubtitleFormat(track.codec)
    if (!definition.subtitles.embedded || !definition.subtitles.formats.includes(codec) || (container === 'mp4' && codec !== 'mov_text')) {
      throw new Error(`Subtitle stream ${track.index} (${codec}) is incompatible with ${profile.name} in ${container}; remove it with the subtitle policy or choose a target profile/container that supports ${codec}.`)
    }
  }
  const retainedBitrate = audio.reduce((sum, item) => sum + (item.bitrateKbps ?? analysis.audioTracks.find(track => track.index === item.sourceIndex)?.bitrateKbps ?? 0) * 1000, 0)
  const outputCeiling = options.maxOutputBytes ?? analysis.fileSizeBytes!
  const levelBitrateLimit = MAIN_TIER_BITRATE_LIMITS[options.targetCodec!]?.[level]
  if (levelBitrateLimit === undefined) throw new Error(`No verified main-tier bitrate limit for ${options.targetCodec} level ${level / 10}`)
  const maximumVideoBitrate = Math.floor(Math.min(levelBitrateLimit, Math.min(definition.network.sustainableBitrate, outputCeiling * 8 / (analysis.durationMs! / 1000)) - retainedBitrate))
  if (maximumVideoBitrate <= 0) throw new Error('Retained audio exhausts the configured target bitrate')
  const convertHdr = sourceHdr !== 'SDR' && hdrFormat !== sourceHdr
  if (convertHdr && hdrFormat !== 'SDR' && hdrFormat !== 'HDR10') throw new Error(`Conversion to ${hdrFormat} is not verified; select SDR or HDR10`)
  if ((sourceHdr === 'Dolby Vision' || sourceHdr === 'HDR10+') && !convertHdr) throw new Error('Dynamic HDR transcoding requires an explicitly selected HDR10 or SDR conversion')
  const pixelFormat = bitDepth === 10 ? 'yuv420p10le' : 'yuv420p'
  const videoFilter = convertHdr
    ? `format=yuv420p10le,hwupload,libplacebo=w=${width}:h=${height}:colorspace=${hdrFormat === 'SDR' ? 'bt709' : 'bt2020nc'}:color_primaries=${hdrFormat === 'SDR' ? 'bt709' : 'bt2020'}:color_trc=${hdrFormat === 'SDR' ? 'bt709' : 'smpte2084'}:apply_dolbyvision=true:tonemapping=bt.2390:format=${pixelFormat},hwdownload,format=${pixelFormat}`
    : `scale=${width}:${height},format=${pixelFormat}`
  return { container, width, height, bitDepth, profile: outputProfile, level, hdrFormat, videoFilter, inputArgs: convertHdr ? ['-init_hw_device', 'vulkan=target', '-filter_hw_device', 'target'] : [], maximumVideoBitrate, audio, changes }
}

export function applyTargetTranscodePlan(args: string[], options: Pick<TranscodeOptions, 'targetConversion' | 'targetCodec' | 'encoder'>): void {
  const plan = options.targetConversion
  if (!plan) return
  // Target conversion uses software decoding before explicit filter/encoder transfers.
  for (const flag of ['-hwaccel', '-hwaccel_output_format', '-hwaccel_device', '-extra_hw_frames', ...(options.encoder?.startsWith('qsv') ? [] : ['-init_hw_device']), '-filter_hw_device', '-vf', '-maxrate', '-bufsize', '-pix_fmt']) {
    let index: number
    while ((index = args.indexOf(flag)) >= 0) args.splice(index, 2)
  }
  args.unshift(...plan.inputArgs)
  const bufferSize = Math.min(plan.maximumVideoBitrate * 2, MAIN_TIER_BITRATE_LIMITS[options.targetCodec!][plan.level])
  args.splice(args.length - 1, 0, '-vf', plan.videoFilter, '-pix_fmt', plan.bitDepth === 10 ? 'yuv420p10le' : 'yuv420p', ...(options.encoder?.startsWith('qsv') ? [] : ['-maxrate', String(plan.maximumVideoBitrate), '-bufsize', String(bufferSize)]))
  if (options.targetCodec === 'hevc') args.splice(args.length - 1, 0, '-profile:v', plan.profile === 'Main 10' ? 'main10' : 'main')
  const encoderLevel = options.targetCodec === 'av1' && options.encoder?.startsWith('nvenc') ? (Math.floor(plan.level / 10) - 2) * 4 + plan.level % 10 : options.encoder?.startsWith('qsv') || options.encoder === 'svt_av1' ? plan.level : plan.level / 10
  args.splice(args.length - 1, 0, '-level:v', String(encoderLevel))
  for (const [index, track] of plan.audio.entries()) {
    if (track.bitrateKbps !== undefined) args.splice(args.length - 1, 0, `-c:a:${index}`, track.codec, `-b:a:${index}`, `${track.bitrateKbps}k`)
  }
  if (plan.container === 'mp4') args.splice(args.length - 1, 0, '-movflags', '+faststart')
}

/** Finish a video encode command after encoder-specific options and stream mapping. */
export function finalizeVideoTranscodeArgs(args: string[], output: string, options: TranscodeOptions): string[] {
  if (!options.targetConversion && output.toLowerCase().endsWith('.mp4')) {
    args.push('-movflags', '+faststart')
  }
  args.push(output)
  applyTargetTranscodePlan(args, options)
  return args
}
