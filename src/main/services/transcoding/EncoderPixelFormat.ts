import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { TranscodeOptions } from './types'

export function getEncoderBitDepth(analysis: FileAnalysisResult, options: TranscodeOptions): 8 | 10 {
  const targetBitDepth = options.targetConversion?.bitDepth
  if (options.measuredBitDepth !== undefined && targetBitDepth !== undefined && options.measuredBitDepth !== targetBitDepth) {
    throw new Error('Measured bit depth conflicts with the playback target')
  }
  const bitDepth = targetBitDepth ?? options.measuredBitDepth ?? analysis.video?.bitDepth
  if (bitDepth !== 8 && bitDepth !== 10) {
    throw new Error(`Cannot select an encoder pixel format for ${bitDepth === undefined ? 'unknown' : `${bitDepth}-bit`} video`)
  }
  return bitDepth
}
