
import type { TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import { StreamRemuxCommandBuilder } from './StreamRemuxCommandBuilder'

export class TranscodeCommandFactory {
  static resolveOutputMode(
    requestedOutputMode: TranscodeOptions['outputMode'] | null | undefined,
    _encoder?: string,
    _hasCustomArgs = false
  ): NonNullable<TranscodeOptions['outputMode']> {
    if (!requestedOutputMode) throw new Error('Transcode output mode must be explicitly selected.')
    return requestedOutputMode
  }

  /** Build the local stream-copy command used by remux and audio operations. */
  static buildCommandTemplate(_vendor: string | undefined, options: TranscodeOptions, analysis: FileAnalysisResult, outputExtension: string): string[] {
    if (options.optimizationMode !== 'remux_only' && options.encoder !== 'remux' && options.encoder !== 'copy') {
      throw new Error('Local FFmpeg execution supports remux, stream copy, and audio conversion only')
    }
    if (options.customArgs?.trim()) throw new Error('Custom FFmpeg arguments are not supported for local stream-copy operations')
    return new StreamRemuxCommandBuilder().buildFFmpegArgs('<input>', `<output>${outputExtension}`, options, analysis)
  }


}
