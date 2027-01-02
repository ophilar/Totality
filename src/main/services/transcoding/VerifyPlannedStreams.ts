import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { TranscodingParams } from '../TranscodingService'
import type { TranscodeOptions } from './types'
import { normalizeLanguage } from '../../constants/languages'
import { normalizeVideoCodec } from '../MediaNormalizer'
import { isSameVideoCodec } from './OptimizationCodecPolicy'
import { buildStreamSelectionPlan, type StreamSelectionPlan } from './StreamSelectionPlan'
import { validateTargetTranscodeBitrate } from './TargetTranscodePlan'

export interface MeasurementProcessRunner {
  run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<string>
}

export function verifyPlannedVideo(outputAnalysis: FileAnalysisResult, options: TranscodeOptions): void {
    if (!outputAnalysis.success || !outputAnalysis.video) throw new Error(outputAnalysis.error || 'Verified output has no video stream')
    const conversion = options.targetConversion
    if (conversion) validateTargetTranscodeBitrate(conversion, outputAnalysis)
    if (conversion && (outputAnalysis.video.codec !== options.targetCodec || outputAnalysis.video.width !== conversion.width || outputAnalysis.video.height !== conversion.height || outputAnalysis.video.bitDepth !== conversion.bitDepth || outputAnalysis.video.hdrFormat !== conversion.hdrFormat)) throw new Error('Verified output does not match the approved video conversion')
    if (!conversion && options.optimizationMode === 'transcode' && options.targetCodec && normalizeVideoCodec(outputAnalysis.video.codec) !== normalizeVideoCodec(options.targetCodec)) throw new Error('Verified output codec does not match the approved video codec')
  }

export function verifyPlannedStreams(sourceAnalysis: FileAnalysisResult, outputAnalysis: FileAnalysisResult, options: TranscodeOptions, params: Pick<TranscodingParams, 'encoder' | 'expectedAudioCount' | 'expectedSubtitleCount' | 'audioTracks' | 'subtitleTracks'>, codecDecision?: 'optimstream-receipt'): StreamSelectionPlan {
    if (!outputAnalysis.success || !outputAnalysis.video) throw new Error(outputAnalysis.error || 'Verified output has no video stream')
    const expectedAudioCount = params.expectedAudioCount !== undefined ? params.expectedAudioCount : params.audioTracks?.length
    const expectedSubtitleCount = params.expectedSubtitleCount !== undefined ? params.expectedSubtitleCount : params.subtitleTracks?.length
    if (expectedAudioCount !== undefined && outputAnalysis.audioTracks.length !== expectedAudioCount) {
      throw new Error(`Transcoded output verification failed: expected ${expectedAudioCount} audio streams, found ${outputAnalysis.audioTracks.length}`)
    }
    if (expectedSubtitleCount !== undefined && outputAnalysis.subtitleTracks.length !== expectedSubtitleCount) {
      throw new Error(`Transcoded output verification failed: expected ${expectedSubtitleCount} subtitle streams, found ${outputAnalysis.subtitleTracks.length}`)
    }
    verifyPlannedVideo(outputAnalysis, options)
    if (params.encoder === 'copy' && !isSameVideoCodec(sourceAnalysis.video?.codec, outputAnalysis.video.codec)) throw new Error('Stream-copy output changed the video codec')
    if (!(codecDecision === 'optimstream-receipt' && params.encoder === 'optimstream') && params.encoder !== 'copy' && isSameVideoCodec(sourceAnalysis.video?.codec, outputAnalysis.video.codec)) throw new Error('Same-codec video recompression is prohibited')
    const streamPlan = buildStreamSelectionPlan(sourceAnalysis, options)
    for (const [index, sourceIndex] of streamPlan.audioStreamIndexes.entries()) {
      const source = sourceAnalysis.audioTracks.find(track => track.index === sourceIndex)!
      const output = outputAnalysis.audioTracks[index]
      const conversion = options.targetConversion?.audio.find(track => track.sourceIndex === sourceIndex) ?? options.audioConversions?.find(track => track.sourceIndex === sourceIndex)
      if (output.codec !== (conversion?.codec ?? source.codec) || output.channels !== (conversion?.channels ?? source.channels) || normalizeLanguage(output.language) !== normalizeLanguage(source.language) || output.title !== source.title || output.hasObjectAudio !== source.hasObjectAudio) {
        throw new Error(`Retained audio stream ${sourceIndex} changed unexpectedly: ${JSON.stringify({ expected: { ...source, codec: conversion?.codec ?? source.codec, channels: conversion?.channels ?? source.channels }, actual: output })}`)
      }
    }
    for (const [index, sourceIndex] of streamPlan.subtitleStreamIndexes.entries()) {
      const source = sourceAnalysis.subtitleTracks.find(track => track.index === sourceIndex)!, output = outputAnalysis.subtitleTracks[index]
      const expectedDefault = streamPlan.defaultSubtitle === 'preserve' ? source.isDefault : sourceIndex === streamPlan.defaultSubtitle
      if (output.isDefault !== expectedDefault) throw new Error(`Retained subtitle stream ${sourceIndex} default disposition does not match the approved plan`)
      if (output.codec !== source.codec || normalizeLanguage(output.language) !== normalizeLanguage(source.language) || output.title !== source.title || output.isForced !== source.isForced) {
        throw new Error(`Retained subtitle stream ${sourceIndex} changed unexpectedly: ${JSON.stringify({ expected: source, actual: output })}`)
      }
    }
    return streamPlan
  }

/** Check Totality's approved stream and timing policy without decoding again. */
export function verifyCompletedOutputMetadata(request: {
  sourceAnalysis: FileAnalysisResult
  timingAnalysis: FileAnalysisResult
  outputAnalysis: FileAnalysisResult
  options: TranscodeOptions
  codecDecision?: 'optimstream-receipt'
  params: Pick<TranscodingParams, 'encoder' | 'expectedAudioCount' | 'expectedSubtitleCount' | 'audioTracks' | 'subtitleTracks' | 'sourceHdrFormat'>
}): { sourceVideoDurationMs: number } {
  const { sourceAnalysis, timingAnalysis, outputAnalysis, options, params } = request
  const streamPlan = verifyPlannedStreams(sourceAnalysis, outputAnalysis, options, params, request.codecDecision)
  if (!options.targetConversion && (params.sourceHdrFormat ?? sourceAnalysis.video?.hdrFormat)?.toLowerCase() === 'hdr10' &&
      outputAnalysis.video?.hdrFormat?.toLowerCase() !== 'hdr10') {
    throw new Error('Transcoded output verification failed: HDR10 metadata was not preserved')
  }
  const sourceVideo = timingAnalysis.video, outputVideo = outputAnalysis.video!
  if (!sourceVideo || sourceVideo.durationMs === undefined || outputVideo.durationMs === undefined || sourceVideo.timestampPrecisionMs === undefined || outputVideo.timestampPrecisionMs === undefined) throw new Error('Complete video stream timestamps are required before activation')
  const precisionMs = Math.max(sourceVideo.timestampPrecisionMs, outputVideo.timestampPrecisionMs)
  if (Math.abs(sourceVideo.durationMs - outputVideo.durationMs) > precisionMs) throw new Error('Output video duration does not match the source within stream timestamp precision')
  for (const [index, sourceIndex] of streamPlan.audioStreamIndexes.entries()) {
    const source = timingAnalysis.audioTracks.find(track => track.index === sourceIndex), output = outputAnalysis.audioTracks[index]
    if (!source || source.durationMs === undefined || output.durationMs === undefined || source.timestampPrecisionMs === undefined || output.timestampPrecisionMs === undefined) throw new Error(`Audio stream ${sourceIndex} has no complete duration evidence`)
    const converted = (options.targetConversion?.audio.find(track => track.sourceIndex === sourceIndex)?.bitrateKbps ?? options.audioConversions?.find(track => track.sourceIndex === sourceIndex)?.bitrateKbps) !== undefined
    if (converted && (!output.sampleRate || output.sampleRate <= 0)) throw new Error(`Converted audio stream ${sourceIndex} has no sample-rate evidence`)
    const toleranceMs = converted ? 2 * (output.codec === 'aac' ? 1024 : 1536) * 1000 / output.sampleRate! : Math.max(source.timestampPrecisionMs, output.timestampPrecisionMs)
    if (Math.abs(source.durationMs - output.durationMs) > toleranceMs) throw new Error(`Audio stream ${sourceIndex} duration changed beyond its timestamp or coded sample precision`)
  }
  return { sourceVideoDurationMs: sourceVideo.durationMs }
}

/** Local transcodes and remuxes still require their own strict decode. */
export async function verifyCompletedOutputStreams(request: Omit<Parameters<typeof verifyCompletedOutputMetadata>[0], 'codecDecision'> & {
  runner: MeasurementProcessRunner
  binary: string
  outputPath: string
  signal?: AbortSignal
}): Promise<{ sourceVideoDurationMs: number }> {
  const metadata = verifyCompletedOutputMetadata(request)
  await request.runner.run(request.binary, ['-v', 'error', '-xerror', '-err_detect', 'explode', '-i', request.outputPath,
    '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'], request.signal)
  return metadata
}
