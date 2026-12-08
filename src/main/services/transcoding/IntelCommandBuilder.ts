
import type { ITranscodeCommandBuilder, TranscodeOptions } from './types'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import { buildHdrMetadataArgs } from './HdrTranscodingPolicy'
import { appendStreamMappingArgs } from './StreamSelectionPlan'
import { applyTargetTranscodePlan } from './TargetTranscodePlan'
import { APP_CONFIG } from '@main/config'
import { getEncoderBitDepth } from './EncoderPixelFormat'
import { grainPolicy } from './GrainPolicy'

export class IntelCommandBuilder implements ITranscodeCommandBuilder {
  buildFFmpegArgs(input: string, output: string, options: TranscodeOptions, analysis: FileAnalysisResult): string[] {
    if (process.platform === 'win32' && options.gpuDeviceSelector?.kind !== 'directx') throw new Error('The selected Intel adapter could not be mapped to a DirectX device.')
    if (process.platform === 'linux' && options.gpuDeviceSelector?.kind !== 'drm') throw new Error('The selected Intel adapter has no DRM render device.')
    if (process.platform !== 'win32' && process.platform !== 'linux') throw new Error('Per-device Intel QSV encoding is unavailable on this platform.')
    const hdrArgs = buildHdrMetadataArgs(analysis, options)
    const bitDepth = getEncoderBitDepth(analysis, options)
    const codec = options.targetCodec === 'av1' ? 'av1_qsv' : 'hevc_qsv'
    const quality = (options.crf ?? APP_CONFIG.transcoding.defaultIntelQuality).toString()
    const surfaceFormat = bitDepth === 10 ? 'p010le' : 'nv12'
    const windowsHardwareDecode = process.platform === 'win32'
    const removeGrain = grainPolicy(options) === 'remove'
    const windowsGrainUpload = windowsHardwareDecode && removeGrain
    const adapterIndex = options.gpuDeviceSelector?.kind === 'directx' ? options.gpuDeviceSelector.index : ''
    const renderPath = options.gpuDeviceSelector?.kind === 'drm' ? options.gpuDeviceSelector.path : ''
    // Windows D3D11 can reject a fixed upload texture array. Upload dynamically
    // on the selected physical adapter and derive QSV from those same frames.
    const removeGrainFilter = windowsGrainUpload
      ? `format=${surfaceFormat},hwupload,hwmap=derive_device=qsv,format=qsv`
      : `format=${surfaceFormat},hwupload=extra_hw_frames=64,format=qsv`

    const args: string[] = [
      '-y',
      '-init_hw_device', windowsGrainUpload ? `d3d11va=selected:${adapterIndex}` : windowsHardwareDecode
        ? `qsv=selected:hw,child_device=${adapterIndex},child_device_type=d3d11va`
        : `qsv=selected:hw,child_device=${renderPath}`,
      '-filter_hw_device', 'selected',
      ...(removeGrain ? [] : windowsHardwareDecode ? ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11'] : ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-hwaccel_device', 'selected']),
      '-i', input,
      '-fps_mode', 'passthrough',
      '-vf', removeGrain ? removeGrainFilter
        : windowsHardwareDecode ? 'hwmap=derive_device=qsv,format=qsv' : `vpp_qsv=format=${surfaceFormat}`,
      '-c:v', codec,
      '-preset', options.preset || APP_CONFIG.transcoding.defaultIntelPreset,
      '-global_quality', quality,
    ]

    appendStreamMappingArgs(args, analysis, options)
    args.push(...hdrArgs)
    if (!options.targetConversion && output.toLowerCase().endsWith('.mp4')) {
      args.push('-movflags', '+faststart')
    }
    args.push(output)
    applyTargetTranscodePlan(args, options)
    return args
  }
}
