import type { StreamSelectionPolicy } from './StreamSelectionPlan'
export class OptimStreamProcessUnconfirmedError extends Error {}

/** The opaque selection receipt is returned to the producer unchanged. */
export type OptimStreamSelectionReceipt = Readonly<Record<string, unknown> & {
  version: 1
  sourceKey: string
  candidateKey: string
  qualification: 'audited-staging-recommendation' | 'calibrated-full-file-recommendation'
  streamSelection?: StreamSelectionPolicy
  audioConversions?: ReadonlyArray<{ sourceIndex: number; codec: 'aac' | 'ac3' | 'eac3'; bitrateKbps: number; channels: number }>
}>
export type OptimStreamSealedEvidence = Readonly<{
  qualification: 'audited-staging-recommendation'
  selectionReceipts: OptimStreamSelectionReceipt[]
  optimalityCertified: false
  publicationQualified: false
}>
export type OptimStreamProgressEvent = Readonly<{
  phase: string
  sealedEvidence?: OptimStreamSealedEvidence
}>
export function mergeOptimStreamSealedEvidenceBySource(
  existing: readonly OptimStreamSealedEvidence[],
  incoming: OptimStreamSealedEvidence,
): OptimStreamSealedEvidence[]
export interface OptimStreamDiscoveryRequest {
  protocolVersion: 2
  sourcePath: string
  expectedSourceKey?: string
  streamSelection?: StreamSelectionPolicy
  audioConversions?: ReadonlyArray<{ sourceIndex: number; codec: 'aac' | 'ac3' | 'eac3'; bitrateKbps: number; channels: number }>
  targetCodec?: 'hevc' | 'av1'
  encoderPolicy?: 'automatic' | 'hardware' | 'software'
  gpuId?: string
  qualityProfile?: 'transparent' | 'balanced' | 'maximum_savings'
  grainPolicy?: 'preserve' | 'remove'
  outputContainer?: 'mkv' | 'mp4'
  ffmpegPath?: string
  ffprobePath?: string
  timeoutSeconds?: number
}
export interface OptimStreamPreviewSelection extends OptimStreamSelectionReceipt {
  outputContainer: 'mkv' | 'mp4'
  commandFingerprint: string
  measurementScope: string
  auditScope: string
  auditResponseFingerprint: string
  auditPlan: { independent: true; windows: ReadonlyArray<{ startSeconds: number; durationSeconds: number }> }
}
export interface OptimStreamSelectedPreviewRequest {
  protocolVersion: 2
  operation: 'preview-selection'
  sourcePath: string
  outputPath: string
  expectedSourceKey: string
  selection: OptimStreamPreviewSelection
  sampleIndex: number
  timeoutSeconds: number
}
export interface OptimStreamSelectedPreviewReport {
  evidenceKind: 'selection-preview-v1'
  sourceIdentity: OptimStreamDiscoveryReport['sourceIdentity']
  preview: {
    status: 'decoded-sample'; output: string; outputBytes: number; sha256: string
    candidateKey: string; sampleIndex: number; window: { startSeconds: number; durationSeconds: number }
    measurementScope: string; auditScope: string; auditResponseFingerprint: string; commandFingerprint: string
    encodingDurationMs: number; publicationQualified: false; qualityMeasured: false
  }
}
export function resolveOptimStreamPreviewSelection(report: OptimStreamDiscoveryReport, candidateKey: string, sampleIndex: number):
  { selection: OptimStreamPreviewSelection; window: { startSeconds: number; durationSeconds: number } }
export function validOptimStreamPreviewReport(report: unknown, request: OptimStreamSelectedPreviewRequest): report is OptimStreamSelectedPreviewReport
export function runOptimStreamSelectedPreview(executable: string, request: OptimStreamSelectedPreviewRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamSelectedPreviewReport>>
export interface OptimStreamSelectedExecutionRequest {
  protocolVersion: 2
  operation: 'encode-selection'
  sourcePath: string
  outputPath: string
  expectedSourceKey: string
  selection: OptimStreamSelectionReceipt
  ffmpegPath?: string
  ffprobePath?: string
}
export interface OptimStreamCapabilitiesRequest {
  protocolVersion: 2
  operation: 'capabilities'
  refreshCapabilities?: boolean
  ffmpegPath?: string
  ffprobePath?: string
}
export type OptimStreamProtocol2Error = {
  protocolVersion: 2
  operation: 'request' | 'discover' | 'encode-selection' | 'preview-selection' | 'capabilities'
  error: { kind: 'invalid-request' | 'request-failed' | 'verification-failed' | 'quality-regression' | 'cancelled' | 'termination-unconfirmed'; message: string }
  report?: never
}
export type OptimStreamDiscoveryReport = Record<string, unknown> & {
  sourceIdentity: { kind: 'filesystem-v1'; key: string; bytes: string }
  sourceBytes: number
  decision: string
  recommendations: Array<Record<string, unknown> & { candidateKey: string; qualification: string; selectionReceipt?: OptimStreamSelectionReceipt }>
  selectionReceipts?: OptimStreamSelectionReceipt[]
}
export type OptimStreamSelectedExecutionReport = Record<string, unknown> & {
  sourceIdentity: OptimStreamDiscoveryReport['sourceIdentity']
  encoding?: ({ status: 'verified-output'; output: string; outputBytes: number; outputSha256: string; bytesSaved: number } |
    { status: 'not-qualified' | 'encoding-incomplete' | 'verification-incomplete' | 'no-verified-output'; reason?: string })
}
export interface OptimStreamCapabilitiesReport {
  fingerprint: string
  detectedAt: string
  ffmpeg: boolean
  engines: Array<'ffmpeg'>
  gpus: Array<{ id: string; name: string; vendor: 'NVIDIA' | 'Intel' | 'AMD' | 'Apple' | 'Unknown'; driverVersion?: string; renderDevicePath?: string; encoderDeviceSelector?:
    { kind: 'directx'; index: number; vendorId: string; deviceId: string } | { kind: 'nvenc'; index: number } | { kind: 'drm'; path: string } }>
  deviceEncoders: Record<string, string[]>
  encodingMatrix: { devices: Array<{ id: string; name: string; kind: 'software' | 'hardware' }>; codecs: Array<{ codec: 'h264' | 'hevc' | 'av1'; capabilities: boolean[] }> }
}
type Protocol2Result<Report> = { protocolVersion: 2; operation?: 'encode-selection' | 'preview-selection' | 'capabilities'; report: Report; error?: never } | OptimStreamProtocol2Error
type Protocol2Options = { runtimeBinding?: { entry:string; nodeExecutable:string|null; ffmpegPath:string; ffprobePath:string; childEnv:Record<string,string> }; signal?: AbortSignal; onProgress?: (event: OptimStreamProgressEvent) => void | Promise<void> }
export function boundedOptimStreamDiscoveryRequest(
  request: Omit<OptimStreamDiscoveryRequest, 'timeoutSeconds'>, timeoutSeconds: number,
): OptimStreamDiscoveryRequest
export function runOptimStreamDiscovery(executable: string, request: OptimStreamDiscoveryRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamDiscoveryReport>>
export function runOptimStreamSelectedExecution(executable: string, request: OptimStreamSelectedExecutionRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamSelectedExecutionReport>>
export function runOptimStreamCapabilities(executable: string, request: OptimStreamCapabilitiesRequest, requestDirectory: string,
  options?: Protocol2Options): Promise<Protocol2Result<OptimStreamCapabilitiesReport>>
