import { SETTING_KEYS } from '@shared/settingKeys'
import { createHash } from 'node:crypto'
import { OPTIMIZATION_VIDEO_CODECS } from './OptimizationCodecPolicy'
import { ENCODER_CAPABILITY_SNAPSHOT_KEY } from './EncoderCapabilitySnapshotStore'
import { FfmpegEncoderCapabilityProbe, type EncoderCapabilityProbe } from './EncoderCapabilityProbe'
import { buildTranscodingCapabilities, ENCODER_PROBES, resolveSelectedGpuId, type TranscodingCapabilities } from '../TranscodingCapabilities'
import type { OptimStreamCapabilitiesReport } from './OptimStreamVerificationProcess.mjs'

interface TranscodingCapabilitiesCacheRecord {
  fingerprint: string
  detectedAt: string
  deviceEncoders: Record<string, string[]>
}

export interface EncoderCapabilityEnvironment {
  getFFmpegPath(): string | null
  isFFmpegAvailable(): Promise<boolean>
  storage?: {
    get(key: string): Promise<string | null | undefined>
    set(key: string, value: string): Promise<void>
  }
  log?: (level: 'info' | 'debug' | 'warn', category: string, message: string) => void
  softwareOnly?: boolean
  getOptimStreamCapabilities?(options: { refresh?: boolean }): Promise<OptimStreamCapabilitiesReport | undefined>
}
export class EncoderCapabilityService {
  private capabilitiesPromise: Promise<TranscodingCapabilities> | null = null
  private capabilitiesCachedAt = 0

  private readonly probe: EncoderCapabilityProbe
  private readonly experimentalProbe: boolean

  constructor(private readonly environment: EncoderCapabilityEnvironment, probe?: EncoderCapabilityProbe) {
    this.probe = probe ?? new FfmpegEncoderCapabilityProbe(environment)
    this.experimentalProbe = probe !== undefined
  }

  async checkAvailability(): Promise<{ ffmpeg: boolean }> {
    return { ffmpeg: await this.environment.isFFmpegAvailable() }
  }

  invalidate(): void {
    this.capabilitiesPromise = null
    this.capabilitiesCachedAt = 0
  }

  async getCapabilities(options: { refresh?: boolean; verifyEnvironment?: boolean } = {}): Promise<TranscodingCapabilities> {
    const cacheFresh = Date.now() - this.capabilitiesCachedAt < 10 * 60 * 1000
    if (this.capabilitiesPromise && !options.refresh && !options.verifyEnvironment && cacheFresh) return this.capabilitiesPromise
    this.capabilitiesCachedAt = Date.now()
    let reusable = false
    const promise = (async () => {
      const optimStream = await this.environment.getOptimStreamCapabilities?.({ refresh: options.refresh })
      if (optimStream) {
        const persistedSelection = await this.environment.storage?.get(SETTING_KEYS.selected_transcoding_gpu_id)
        const selectedGpuId = resolveSelectedGpuId(optimStream.gpus, persistedSelection)
        const capabilities: TranscodingCapabilities = {
          ffmpeg: optimStream.ffmpeg,
          engines: optimStream.engines,
          detectedAt: optimStream.detectedAt,
          snapshotFingerprint: optimStream.fingerprint,
          snapshotFingerprintAuthority: 'optimstream',
          gpus: optimStream.gpus,
          selectedGpuId,
          deviceEncoders: optimStream.deviceEncoders,
          encodingMatrix: optimStream.encodingMatrix,
        }
        reusable = capabilities.ffmpeg && (!capabilities.gpus.length || capabilities.gpus.some(gpu =>
          gpu.encoderDeviceSelector !== undefined && capabilities.deviceEncoders[gpu.id]?.some(encoder =>
            OPTIMIZATION_VIDEO_CODECS.some(codec => codec.value === ENCODER_PROBES[encoder]?.codec))))
        return capabilities
      }
      const discoveryStartedAt = performance.now()
      const availability = await this.checkAvailability()
      const gpus = this.environment.softwareOnly || !availability.ffmpeg ? [] : await this.probe.discover(options, cacheFresh)
      this.environment.log?.('debug', '[TranscodingService]', 'Device discovery timing: ' + JSON.stringify({
        wallMs: Math.round(performance.now() - discoveryStartedAt), devices: gpus.length,
      }))
      const mappedGpus = gpus.filter(gpu => gpu.encoderDeviceSelector !== undefined)
      // H.264 alone does not give OptimStream a verified target encoder.
      const hasDurableEncoderEvidence = (encoders: Record<string, string[]>) =>
        !gpus.length || mappedGpus.some(gpu => encoders[gpu.id]?.some(encoder =>
          OPTIMIZATION_VIDEO_CODECS.some(codec => codec.value === ENCODER_PROBES[encoder]?.codec)))
      const persistedSelection = await this.environment.storage?.get(SETTING_KEYS.selected_transcoding_gpu_id)
      const selectedGpuId = resolveSelectedGpuId(gpus, persistedSelection)
      const fingerprintStartedAt = performance.now()
      const probeFingerprint = await this.probe.fingerprint(availability.ffmpeg, gpus)
      this.environment.log?.('debug', '[TranscodingService]', 'Capability fingerprint timing: ' + JSON.stringify({
        wallMs: Math.round(performance.now() - fingerprintStartedAt),
      }))
      if (!probeFingerprint.trim()) throw new Error('Encoder capability probe requires an environment fingerprint')
      const fingerprint = this.experimentalProbe ? createHash('sha256').update(JSON.stringify(['experimental-capability-probe', probeFingerprint])).digest('hex') : probeFingerprint
      if (!availability.ffmpeg) {
        this.environment.log?.('warn', '[TranscodingService]', 'FFmpeg is unavailable; no encoders were probed')
        return { ...buildTranscodingCapabilities(availability, gpus, selectedGpuId, { software: [] }), snapshotFingerprint: fingerprint }
      }
      if (!options.refresh && !this.experimentalProbe) {
        const cachedSnapshot = await this.environment.storage?.get(ENCODER_CAPABILITY_SNAPSHOT_KEY)
        if (cachedSnapshot) {
          const cached = JSON.parse(cachedSnapshot) as TranscodingCapabilitiesCacheRecord
          if (cached.fingerprint === fingerprint && hasDurableEncoderEvidence(cached.deviceEncoders)) {
            this.environment.log?.('info', '[TranscodingService]', `Reusing verified encoder capabilities captured at ${cached.detectedAt}`)
            reusable = true
            const capabilities = buildTranscodingCapabilities(availability, gpus, selectedGpuId, cached.deviceEncoders)
            return { ...capabilities, detectedAt: cached.detectedAt, snapshotFingerprint: fingerprint }
          }
          this.environment.log?.('info', '[TranscodingService]', 'Encoder capability environment changed or prior hardware probe found no target encoders; probing again')
        }
      } else if (options.refresh) {
        this.environment.log?.('info', '[TranscodingService]', 'Refreshing encoder capability snapshot by request')
      }
      const probeStartedAt = performance.now()
      const encoderProbe = await this.probe.probe(gpus)
      this.environment.log?.('debug', '[TranscodingService]', 'Capability matrix timing: ' + JSON.stringify({
        wallMs: Math.round(performance.now() - probeStartedAt), hardwareTimedOut: encoderProbe.hardwareTimedOut,
      }))
      if (encoderProbe.failures.length > 0) {
        this.environment.log?.('warn', '[TranscodingService]', `FFmpeg capability detection: ${encoderProbe.failures.join('; ')}`)
      }
      const capabilities = buildTranscodingCapabilities(availability, gpus, selectedGpuId, encoderProbe.deviceEncoders)
      const durable = !encoderProbe.hardwareTimedOut && hasDurableEncoderEvidence(capabilities.deviceEncoders)
      if (durable && !this.experimentalProbe) {
        await this.environment.storage?.set(ENCODER_CAPABILITY_SNAPSHOT_KEY, JSON.stringify({ fingerprint, detectedAt: capabilities.detectedAt, deviceEncoders: capabilities.deviceEncoders } satisfies TranscodingCapabilitiesCacheRecord))
      }
      reusable = durable
      this.environment.log?.('info', '[TranscodingService]', `Hardware snapshot captured at ${capabilities.detectedAt}: ${gpus.length} GPU(s), device encoders=${JSON.stringify(capabilities.deviceEncoders)}`)
      return { ...capabilities, snapshotFingerprint: fingerprint }
    })().catch(error => {
      reusable = false
      throw error
    }).finally(() => {
      // Coalesce in-flight callers but never reuse an inconclusive result or a rejection.
      if (!reusable && this.capabilitiesPromise === promise) this.invalidate()
    })
    this.capabilitiesPromise = promise
    return promise
  }

  /** Shared applicability check; consumers may explicitly recheck the environment. */
  async getCurrentCapabilityFingerprint(options: { verifyEnvironment?: boolean } = {}): Promise<string> {
    return this.getCapabilitySnapshotFingerprint(await this.getCapabilities(options))
  }

  getCapabilitySnapshotFingerprint(capabilities: TranscodingCapabilities): string {
    if (!capabilities.snapshotFingerprint) throw new Error('Transcoding capability snapshot has no environment fingerprint')
    if (capabilities.snapshotFingerprintAuthority === 'optimstream') return capabilities.snapshotFingerprint
    const deviceEncoders = Object.entries(capabilities.deviceEncoders).sort(([a], [b]) => a.localeCompare(b)).map(([id, encoders]) => [id, [...encoders].sort()])
    return createHash('sha256').update(JSON.stringify({ environment: capabilities.snapshotFingerprint, deviceEncoders })).digest('hex')
  }

  async setSelectedGpu(gpuId: string | null): Promise<TranscodingCapabilities> {
    const capabilities = await this.getCapabilities()
    if (gpuId !== null && !capabilities.gpus.some(gpu => gpu.id === gpuId)) {
      throw new Error(`Requested GPU ID "${gpuId}" is not available.`)
    }
    if (!this.experimentalProbe) await this.environment.storage?.set(SETTING_KEYS.selected_transcoding_gpu_id, gpuId || '')
    this.capabilitiesPromise = Promise.resolve({ ...capabilities, selectedGpuId: gpuId })
    return this.capabilitiesPromise
  }
}
