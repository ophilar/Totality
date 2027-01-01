import { lstat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { MediaRemuxJob } from '../../database/repositories/MediaRemuxJobRepository'
import type { PublicationJournal } from './ActivationJournal'
import type { OptimStreamSelectedExecutionReport } from './OptimStreamVerificationProcess.mjs'

/** Absence is recoverable; other filesystem failures and aliases are not. */
export async function readOrdinaryPublicationFile(filePath: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(filePath)
    if (!stat.isFile()) throw new Error(`Activation path is not an ordinary file: ${filePath}`)
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Compare the native producer receipt to the digest already needed by the
 * activation journal. The transport validates receipt shape; this is the one
 * content admission check before any output can become a verified job. */
export function assertSelectedExecutionOutputFingerprint(
  encoding: OptimStreamSelectedExecutionReport['encoding'],
  actual: NonNullable<FileAnalysisResult['sourceFingerprint']>,
): void {
  if (encoding?.status !== 'verified-output' || encoding.outputBytes !== actual.size || encoding.outputSha256 !== actual.sha256)
    throw new Error('Staged output differs from the OptimStream verified content receipt')
}

/** Both publication modes persist the same verified output evidence and accounting. */
export function buildPublishedJobUpdate(journal: PublicationJournal, job: MediaRemuxJob): Partial<MediaRemuxJob> {
  const analysis = journal.outputStats
  if (!analysis.success || !analysis.sourceFingerprint || !job.outputAnalysis) throw new Error('Publication requires verified output evidence')
  const { qualityVerification, selectedExecutionReport, playbackVerification } = JSON.parse(job.outputAnalysis) as { qualityVerification?: unknown; selectedExecutionReport?: unknown; playbackVerification?: unknown }
  const size = analysis.sourceFingerprint.size
  const encodedReductionBytes = job.sourceSize - size
  const replacesOriginal = journal.mode === 'replace'
  return {
    status: 'promoted',
    error: null,
    actualOutputBytes: size,
    bytesSaved: encodedReductionBytes,
    outputDurationMs: analysis.durationMs,
    outputAnalysis: JSON.stringify({
      ...analysis,
      filePath: journal.targetPath,
      encodedReductionBytes,
      retainedOriginalBytes: replacesOriginal ? 0 : job.sourceSize,
      physicallyReclaimedBytes: replacesOriginal ? encodedReductionBytes : 0,
      qualityVerification,
      selectedExecutionReport,
      playbackVerification,
    }),
  }
}


/** One metadata projection for scoring and durable parent/edition publication. */
export function buildPublishedMediaMetadata(filePath: string, analysis: FileAnalysisResult) {
  const size = analysis.sourceFingerprint?.size ?? analysis.fileSizeBytes
  if (!analysis.success || size === undefined || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Media publication requires successful analysis and a valid file size')
  }
  const video = analysis.video
  const audio = analysis.audioTracks[0]
  const audioTracks = analysis.audioTracks.map(track => ({ ...track, streamIndex: track.index, bitrate: track.bitrateKbps ?? 0 }))
  return {
    file_path: filePath,
    file_size_bytes: size,
    duration_ms: analysis.durationMs ?? 0,
    resolution: video?.width && video.height ? `${video.width}x${video.height}` : 'unknown',
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    video_codec: video?.codec ?? 'unknown',
    video_bitrate_kbps: video?.bitrateKbps ?? 0,
    audio_codec: audio?.codec ?? 'unknown',
    audio_channels: audio?.channels ?? 0,
    audio_bitrate_kbps: audio?.bitrateKbps ?? 0,
    video_frame_rate: video?.frameRate,
    color_bit_depth: video?.bitDepth,
    hdr_format: video?.hdrFormat,
    color_space: video?.colorSpace,
    video_profile: video?.profile,
    video_level: video?.level,
    dolby_vision_profile: video?.dolbyVisionProfile ?? null,
    audio_profile: audio?.profile,
    audio_sample_rate: audio?.sampleRate,
    has_object_audio: analysis.audioTracks.some(track => track.hasObjectAudio),
    audio_tracks: JSON.stringify(audioTracks),
    subtitle_tracks: JSON.stringify(analysis.subtitleTracks),
    container: analysis.container,
    file_mtime: analysis.sourceFingerprint?.mtimeMs,
  }
}
