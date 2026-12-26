
import type { TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'

export function hdrLabel(analysis: FileAnalysisResult): string {
  const format = analysis.video?.hdrFormat || 'SDR'
  return format
}

/** Profile 5 may only be kept or stream-copied. Unknown profiles cannot encode. */
export function assertDolbyVisionVideoEncodingAllowed(analysis: FileAnalysisResult): void {
  if (analysis.video?.hdrFormat?.toLowerCase() !== 'dolby vision') return
  const profile = analysis.video.dolbyVisionProfile
  if (profile === 5) throw new Error('Dolby Vision Profile 5 transcoding is not supported; keep it or use verified stream copy.')
  if (!Number.isInteger(profile) || !profile || profile < 0) {
    throw new Error('Dolby Vision transcoding is not supported without a verified source profile.')
  }
}

export function validateHdrTranscode(analysis: FileAnalysisResult, options: TranscodeOptions = {}): void {
  if (options.optimizationMode === 'remux_only' || options.encoder === 'remux' || options.encoder === 'copy') return
  assertDolbyVisionVideoEncodingAllowed(analysis)
  if (options.targetConversion) return
  const hdrFormat = analysis.video?.hdrFormat?.toLowerCase()
  if (hdrFormat === 'dolby vision' || hdrFormat === 'hdr10+') {
    throw new Error(`${analysis.video?.hdrFormat} transcoding is not supported because dynamic HDR metadata cannot be preserved unless converted or remuxed.`)
  }
}

export function buildHdrMetadataArgs(analysis: FileAnalysisResult, options: TranscodeOptions = {}): string[] {
  validateHdrTranscode(analysis, options)
  const targetConversion = options.targetConversion
  if (targetConversion) {
    if ((!analysis.video?.hdrFormat || analysis.video.hdrFormat === 'SDR') && targetConversion.hdrFormat === 'SDR') return []
    const sdr = targetConversion.hdrFormat === 'SDR'
    return [
      '-colorspace', sdr ? 'bt709' : 'bt2020nc',
      '-color_primaries', sdr ? 'bt709' : 'bt2020',
      '-color_trc', sdr ? 'bt709' : targetConversion.hdrFormat === 'HLG' ? 'arib-std-b67' : 'smpte2084'
    ]
  }
  const hdrFormat = analysis.video?.hdrFormat?.toLowerCase()
  if (hdrFormat !== 'hdr10' && hdrFormat !== 'hlg') return []
  return [
    '-colorspace', analysis.video?.colorSpace || 'bt2020nc',
    '-color_primaries', analysis.video?.colorPrimaries || 'bt2020',
    '-color_trc', analysis.video?.colorTransfer || (hdrFormat === 'hlg' ? 'arib-std-b67' : 'smpte2084')
  ]
}
