
import type { ITranscodeCommandBuilder, TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import { buildHdrMetadataArgs } from './HdrTranscodingPolicy'
import { appendStreamMappingArgs } from './StreamSelectionPlan'
import { finalizeVideoTranscodeArgs } from './TargetTranscodePlan'
import { APP_CONFIG } from '@main/config'
import { requireHardwareEncoderName, encoderDeviceInitializationArgs } from '../TranscodingCapabilities'
import { getEncoderBitDepth } from './EncoderPixelFormat'
import { grainPolicy } from './GrainPolicy'

export class IntelCommandBuilder implements ITranscodeCommandBuilder {
  buildFFmpegArgs(input: string, output: string, options: TranscodeOptions, analysis: FileAnalysisResult): string[] {
    if (process.platform === 'win32' && options.gpuDeviceSelector?.kind !== 'directx') throw new Error('The selected Intel adapter could not be mapped to a DirectX device.')
    if (process.platform === 'linux' && options.gpuDeviceSelector?.kind !== 'drm') throw new Error('The selected Intel adapter has no DRM render device.')
    if (process.platform !== 'win32' && process.platform !== 'linux') throw new Error('Per-device Intel QSV encoding is unavailable on this platform.')
    const hdrArgs = buildHdrMetadataArgs(analysis, options)
    const bitDepth = getEncoderBitDepth(analysis, options)
    const codec = requireHardwareEncoderName('Intel', options.targetCodec === 'av1' ? 'av1' : 'hevc')
    const quality = (options.crf ?? APP_CONFIG.transcoding.defaultIntelQuality).toString()
    const surfaceFormat = bitDepth === 10 ? 'p010le' : 'nv12'
    const windowsHardwareDecode = process.platform === 'win32'
    const removeGrain = grainPolicy(options) === 'remove'
    const softwareUpload = removeGrain || options.qsvDiagnosticSoftwareDecode === true
    const windowsGrainUpload = windowsHardwareDecode && softwareUpload
    // Windows D3D11 can reject a fixed upload texture array. Upload dynamically
    // on the selected physical adapter and derive QSV from those same frames.
    const softwareUploadFilter = windowsGrainUpload
      ? `format=${surfaceFormat},hwupload,hwmap=derive_device=qsv,format=qsv`
      : `format=${surfaceFormat},hwupload=extra_hw_frames=64,format=qsv`

    const args: string[] = [
      '-y',
      ...encoderDeviceInitializationArgs('Intel', options.gpuDeviceSelector, process.platform, windowsGrainUpload)!,
      ...(softwareUpload ? [] : ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-hwaccel_device', 'selected']),
      '-i', input,
      '-fps_mode', 'passthrough',
      '-vf', softwareUpload ? softwareUploadFilter : `vpp_qsv=format=${surfaceFormat}`,
      '-c:v', codec,
      '-preset', options.preset || APP_CONFIG.transcoding.defaultIntelPreset,
      '-global_quality', quality,
    ]

    appendStreamMappingArgs(args, analysis, options)
    args.push(...hdrArgs)
    return finalizeVideoTranscodeArgs(args, output, options)
  }
}
