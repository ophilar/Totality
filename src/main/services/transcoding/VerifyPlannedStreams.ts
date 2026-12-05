import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { TranscodingParams } from '../TranscodingService'
import type { TranscodeOptions } from './types'
import { normalizeLanguage } from '../../constants/languages'
import { normalizeVideoCodec } from '../MediaNormalizer'
import { isSameVideoCodec } from './OptimizationCodecPolicy'
import { buildStreamSelectionPlan } from './StreamSelectionPlan'
import { validateTargetTranscodeBitrate } from './TargetTranscodePlan'

export function verifyPlannedVideo(outputAnalysis: FileAnalysisResult, options: TranscodeOptions): void {
    if (!outputAnalysis.success || !outputAnalysis.video) throw new Error(outputAnalysis.error || 'Verified output has no video stream')
    const conversion = options.targetConversion
    if (conversion) validateTargetTranscodeBitrate(conversion, outputAnalysis)
    if (conversion && (outputAnalysis.video.codec !== options.targetCodec || outputAnalysis.video.width !== conversion.width || outputAnalysis.video.height !== conversion.height || outputAnalysis.video.bitDepth !== conversion.bitDepth || outputAnalysis.video.hdrFormat !== conversion.hdrFormat)) throw new Error('Verified output does not match the approved video conversion')
    if (!conversion && options.optimizationMode === 'transcode' && options.targetCodec && normalizeVideoCodec(outputAnalysis.video.codec) !== normalizeVideoCodec(options.targetCodec)) throw new Error('Verified output codec does not match the approved video codec')
  }

export function verifyPlannedStreams(sourceAnalysis: FileAnalysisResult, outputAnalysis: FileAnalysisResult, options: TranscodeOptions, params: Pick<TranscodingParams, 'encoder' | 'expectedAudioCount' | 'expectedSubtitleCount' | 'audioTracks' | 'subtitleTracks'>): void {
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
    if (params.encoder !== 'copy' && isSameVideoCodec(sourceAnalysis.video?.codec, outputAnalysis.video.codec)) throw new Error('Same-codec video recompression is prohibited')
    const streamPlan = buildStreamSelectionPlan(sourceAnalysis, options)
    for (const [index, sourceIndex] of streamPlan.audioStreamIndexes.entries()) {
      const source = sourceAnalysis.audioTracks.find(track => track.index === sourceIndex)!
      const output = outputAnalysis.audioTracks[index]
      const conversion = options.targetConversion?.audio.find(track => track.sourceIndex === sourceIndex) ?? options.audioConversions?.find(track => track.sourceIndex === sourceIndex)
      if (output.codec !== (conversion?.codec ?? source.codec) || output.channels !== source.channels || normalizeLanguage(output.language) !== normalizeLanguage(source.language) || output.title !== source.title || output.hasObjectAudio !== source.hasObjectAudio) {
        throw new Error(`Retained audio stream ${sourceIndex} changed unexpectedly: ${JSON.stringify({ expected: { ...source, codec: conversion?.codec ?? source.codec }, actual: output })}`)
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
  }
