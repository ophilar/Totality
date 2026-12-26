import { normalizeVideoCodec } from '../MediaNormalizer'

/**
 * Supported *output* codecs for measured optimization.
 * A codec is not offered merely because FFmpeg can decode it: it needs a
 * verified encoder, quality-search domain, and output validation.
 * Keep UI labels and encoder selection in the same small registry.
 */
export const OPTIMIZATION_VIDEO_CODECS = [
  {
    value: 'hevc',
    label: 'HEVC (H.265)',
    shortLabel: 'H.265',
    description: 'Smaller files with broad device support.',
    softwareEncoder: 'x265',
    normalizedCodec: 'HEVC',
  },
  {
    value: 'av1',
    label: 'AV1',
    shortLabel: 'AV1',
    description: 'Smaller files; newer devices may be needed.',
    softwareEncoder: 'svt_av1',
    normalizedCodec: 'AV1',
  },
] as const

export type OptimizationVideoCodec = (typeof OPTIMIZATION_VIDEO_CODECS)[number]['value']
export const DEFAULT_OPTIMIZATION_VIDEO_CODEC: OptimizationVideoCodec = OPTIMIZATION_VIDEO_CODECS[0].value

export function getOptimizationVideoCodec(codec: OptimizationVideoCodec) {
  const definition = OPTIMIZATION_VIDEO_CODECS.find(item => item.value === codec)
  if (!definition) throw new Error(`Unsupported optimization target codec: ${codec}`)
  return definition
}

/** Do not silently change a user's output codec when preferences are refreshed. */
export function chooseOptimizationVideoCodec(
  selected: OptimizationVideoCodec | '',
  supported: readonly OptimizationVideoCodec[],
): OptimizationVideoCodec | '' {
  if (selected && supported.includes(selected)) return selected
  return OPTIMIZATION_VIDEO_CODECS.find(item => supported.includes(item.value))?.value ?? ''
}

export function playbackProfileSupportsOptimizationCodec(
  codec: OptimizationVideoCodec,
  playbackCodecs?: readonly string[],
): boolean {
  return !playbackCodecs || playbackCodecs.some(value =>
    normalizeVideoCodec(value) === getOptimizationVideoCodec(codec).normalizedCodec)
}

/** Video recompression into the same normalized codec is forbidden. */
export function isSameVideoCodec(source: string | null | undefined, target: string | null | undefined): boolean {
  const normalized = normalizeVideoCodec(source)
  return Boolean(normalized && normalized === normalizeVideoCodec(target))
}

/** Storage-saving advice must preserve AV1 rather than suggest a codec downgrade.
 * Explicit compatibility conversions remain subject to execution validation.
 */
export function preservesVideoForSavings(source: string | null | undefined, target: string | null | undefined): boolean {
  return isSameVideoCodec(source, target) ||
    (normalizeVideoCodec(source) === 'AV1' && normalizeVideoCodec(target) === 'HEVC')
}

export function assertVideoCodecConversion(source: string | null | undefined, target: OptimizationVideoCodec | undefined): void {
  if (!target) throw new Error('Target video codec must be explicitly selected.')
  if (!normalizeVideoCodec(source)) throw new Error('A verified source video codec is required for encoding')
  if (isSameVideoCodec(source, target)) throw new Error('Same-codec video recompression is prohibited; select a different video codec or remux')
}

/** Calibration covers forward codec conversions only.
 * AV1 coverage is opt-in and includes both eligible source codecs. */
const CALIBRATION_CODEC_STAGES = [
  { sourceCodec: 'H.264', targetCodec: 'hevc', stage: 'measuring-h264-to-hevc' },
  { sourceCodec: 'H.264', targetCodec: 'av1', stage: 'measuring-h264-to-av1' },
  { sourceCodec: 'HEVC', targetCodec: 'av1', stage: 'measuring-hevc-to-av1' },
] as const satisfies readonly { sourceCodec: string; targetCodec: OptimizationVideoCodec; stage: string }[]

export function calibrationCodecStages(includeAv1: boolean) {
  return CALIBRATION_CODEC_STAGES.filter(stage => includeAv1 || stage.targetCodec !== 'av1')
}

export function calibrationStagesForSource(sourceCodec: string | undefined, includeAv1: boolean) {
  return calibrationCodecStages(includeAv1).filter(stage => stage.sourceCodec === normalizeVideoCodec(sourceCodec))
}
