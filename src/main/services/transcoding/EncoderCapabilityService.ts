import { SETTING_KEYS } from '@shared/settingKeys'
import { MediaProcessExitError, runOptimStreamMediaProcess } from './OptimStreamMediaProcess'
import { createHash } from 'node:crypto'
import * as os from 'node:os'
import { APP_CONFIG } from '@main/config'
import { PathUtils } from '../utils/PathUtils'
import { GpuDetector, type GpuInfo } from '../utils/GpuDetector'
import { getErrorMessage } from '../utils/errorUtils'
import { OPTIMIZATION_VIDEO_CODECS } from './OptimizationCodecPolicy'
import { ENCODER_CAPABILITY_SNAPSHOT_KEY } from './EncoderCapabilitySnapshotStore'
import { buildTranscodingCapabilities, ENCODER_PROBES, resolveSelectedGpuId, type TranscodingCapabilities } from '../TranscodingCapabilities'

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
}
export class EncoderCapabilityService {
  private capabilitiesPromise: Promise<TranscodingCapabilities> | null = null
  private capabilitiesCachedAt = 0

  constructor(private readonly environment: EncoderCapabilityEnvironment) {}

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
      const availability = await this.checkAvailability()
      const detectedGpus = this.environment.softwareOnly || !availability.ffmpeg ? [] : await this.detectGpus(options, cacheFresh)
      const gpus = await this.resolveGpuEncoderDevices(detectedGpus)
      const mappedGpus = gpus.filter(gpu => gpu.encoderDeviceSelector !== undefined)
      // H.264 alone does not give OptimStream a verified target encoder.
      const hasDurableEncoderEvidence = (encoders: Record<string, string[]>) =>
        !gpus.length || mappedGpus.some(gpu => encoders[gpu.id]?.some(encoder =>
          OPTIMIZATION_VIDEO_CODECS.some(codec => codec.value === ENCODER_PROBES[encoder]?.codec)))
      const persistedSelection = await this.environment.storage?.get(SETTING_KEYS.selected_transcoding_gpu_id)
      const selectedGpuId = resolveSelectedGpuId(gpus, persistedSelection)
      const fingerprint = await this.getCapabilitiesFingerprint(availability.ffmpeg, gpus)
      if (!availability.ffmpeg) {
        this.environment.log?.('warn', '[TranscodingService]', 'FFmpeg is unavailable; no encoders were probed')
        return { ...buildTranscodingCapabilities(availability, gpus, selectedGpuId, { software: [] }), snapshotFingerprint: fingerprint }
      }
      if (!options.refresh) {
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
      } else {
        this.environment.log?.('info', '[TranscodingService]', 'Refreshing encoder capability snapshot by request')
      }
      const encoderProbe = await this.probeFfmpegEncoders(gpus)
      if (encoderProbe.failures.length > 0) {
        this.environment.log?.('warn', '[TranscodingService]', `FFmpeg capability detection: ${encoderProbe.failures.join('; ')}`)
      }
      const capabilities = buildTranscodingCapabilities(availability, gpus, selectedGpuId, encoderProbe.deviceEncoders)
      const durable = !encoderProbe.hardwareTimedOut && hasDurableEncoderEvidence(capabilities.deviceEncoders)
      if (durable) {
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

  private async detectGpus(options: { refresh?: boolean; verifyEnvironment?: boolean }, cacheFresh: boolean): Promise<GpuInfo[]> {
    const refresh = options.refresh || options.verifyEnvironment || !cacheFresh
    if (process.platform === 'win32') {
      const ffmpegPath = this.environment.getFFmpegPath()
      if (!ffmpegPath) throw new Error('FFmpeg path is unavailable for Windows GPU discovery')
      return this.detectWindowsGpusWithFfmpeg(ffmpegPath)
    }
    return GpuDetector.detectGpus({ refresh })
  }

  private async detectWindowsGpusWithFfmpeg(ffmpegPath: string): Promise<GpuInfo[]> {
    const gpus: GpuInfo[] = []
    for (let adapterIndex = 0; ; adapterIndex++) {
      const result = await this.runCapabilityProcess(ffmpegPath, [
        '-hide_banner', '-loglevel', 'info',
        '-init_hw_device', `d3d11va=adapter:${adapterIndex}`,
        '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.04',
        '-frames:v', '1', '-f', 'null', '-',
      ])
      const match = result.code === 0 && result.output.match(/Using device ([0-9a-f]{4}):([0-9a-f]{4}) \((.+)\)\./i)
      if (!match) break
      const [, vendorId, deviceId, name] = match
      const vendor = GpuDetector.parseVendor(name)
      gpus.push({
        id: `win-d3d11-${adapterIndex}-${vendorId.toLowerCase()}-${deviceId.toLowerCase()}`,
        name: name.trim(), vendor,
        encoderDeviceSelector: { kind: 'directx', index: adapterIndex },
      })
    }
    this.environment.log?.('info', '[TranscodingService]', `FFmpeg D3D11 GPU discovery found ${gpus.length} adapter(s): ${JSON.stringify(gpus.map(gpu => ({ id: gpu.id, name: gpu.name, vendor: gpu.vendor, selector: gpu.encoderDeviceSelector })))}`)
    return gpus
  }

  /** Shared applicability check; consumers may explicitly recheck the environment. */
  async getCurrentCapabilityFingerprint(options: { verifyEnvironment?: boolean } = {}): Promise<string> {
    return this.getCapabilitySnapshotFingerprint(await this.getCapabilities(options))
  }

  private async getCapabilitiesFingerprint(ffmpegAvailable: boolean, gpus: GpuInfo[]): Promise<string> {
    const ffmpegPath = this.environment.getFFmpegPath()
    if (ffmpegAvailable && !ffmpegPath) throw new Error('Available FFmpeg has no executable path')
    const ffmpegBuild = ffmpegAvailable && ffmpegPath ? await runOptimStreamMediaProcess(
      PathUtils.resolveExecutablePath(ffmpegPath), ['-hide_banner', '-version'], AbortSignal.timeout(5000),
    ).then(({ stdout, stderr }) => stdout + stderr) : 'unavailable'
    const environment = JSON.stringify({
      ffmpegAvailable,
      encoderRegistry: ENCODER_PROBES,
      platform: process.platform,
      systemRelease: os.release(),
      ffmpegPath: ffmpegPath ? PathUtils.resolveExecutablePath(ffmpegPath) : null,
      ffmpegBuild,
      gpus: [...gpus].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, name, vendor, driverVersion, encoderDeviceSelector, renderDevicePath }) => ({ id, name, vendor, driverVersion, encoderDeviceSelector, renderDevicePath })),
    })
    return createHash('sha256').update(environment).digest('hex')
  }

  getCapabilitySnapshotFingerprint(capabilities: TranscodingCapabilities): string {
    if (!capabilities.snapshotFingerprint) throw new Error('Transcoding capability snapshot has no environment fingerprint')
    const deviceEncoders = Object.entries(capabilities.deviceEncoders).sort(([a], [b]) => a.localeCompare(b)).map(([id, encoders]) => [id, [...encoders].sort()])
    return createHash('sha256').update(JSON.stringify({ environment: capabilities.snapshotFingerprint, deviceEncoders })).digest('hex')
  }

  private async resolveGpuEncoderDevices(gpus: GpuInfo[]): Promise<GpuInfo[]> {
    if (!gpus.length) return gpus
    const ffmpegPath = this.environment.getFFmpegPath()
    if (!ffmpegPath) return gpus
    if (process.platform === 'win32') {
      const adapterResults: Array<{ adapterIndex: number; name: string } | { adapterIndex: number; error: string }> = []
      for (const adapterIndex of gpus.keys()) {
        const result = await this.runCapabilityProcess(ffmpegPath, [
          '-hide_banner', '-loglevel', 'info',
          '-init_hw_device', `d3d11va=adapter:${adapterIndex}`,
          '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.04',
          '-frames:v', '1', '-f', 'null', '-',
        ])
        const match = result.code === 0 && result.output.match(/Using device [0-9a-f]{4}:[0-9a-f]{4} \((.+)\)\./i)
        adapterResults.push(match ? { adapterIndex, name: match[1].trim() } : { adapterIndex, error: result.output || `Adapter probe exited with code ${result.code}` })
      }
      const validMatches = adapterResults.filter((result): result is { adapterIndex: number; name: string } => 'name' in result)
      const failures = adapterResults.filter((result): result is { adapterIndex: number; error: string } => 'error' in result)
      for (const failure of failures) this.environment.log?.('warn', '[TranscodingService]', `DirectX adapter ${failure.adapterIndex} could not be enumerated: ${failure.error}`)
      return gpus.map(gpu => {
        const osMatches = gpus.filter(candidate => candidate.name.localeCompare(gpu.name, undefined, { sensitivity: 'accent' }) === 0)
        const ffmpegMatches = validMatches.filter(match => match.name.localeCompare(gpu.name, undefined, { sensitivity: 'accent' }) === 0)
        if (osMatches.length !== 1 || ffmpegMatches.length !== 1) {
          this.environment.log?.('warn', '[TranscodingService]', `Physical GPU selector unresolved for ${gpu.name}: OS matches=${osMatches.length}, FFmpeg adapter matches=${ffmpegMatches.length}`)
          return gpu
        }
        this.environment.log?.('info', '[TranscodingService]', `Mapped ${gpu.name} to FFmpeg DirectX adapter ${ffmpegMatches[0].adapterIndex}`)
        return { ...gpu, encoderDeviceSelector: { kind: 'directx', index: ffmpegMatches[0].adapterIndex } }
      })
    }
    if (process.platform === 'linux') return this.resolveLinuxEncoderDevices(gpus, ffmpegPath)
    return gpus
  }

  private async resolveLinuxEncoderDevices(gpus: GpuInfo[], ffmpegPath: string): Promise<GpuInfo[]> {
    const mappedGpus = gpus.map(gpu => gpu.vendor === 'Intel' && gpu.renderDevicePath
      ? { ...gpu, encoderDeviceSelector: { kind: 'drm' as const, path: gpu.renderDevicePath } }
      : gpu)
    const nvidiaGpus = mappedGpus.filter(gpu => gpu.vendor === 'NVIDIA')
    if (!nvidiaGpus.length) return mappedGpus
    let inventory: { code: number | null; output: string }
    try {
      inventory = await this.runCapabilityProcess('nvidia-smi', ['--query-gpu=pci.bus_id,name', '--format=csv,noheader,nounits'])
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      this.environment.log?.('warn', '[TranscodingService]', `NVIDIA PCI inventory unavailable: ${getErrorMessage(error)}`)
      return mappedGpus
    }
    if (inventory.code !== 0) {
      this.environment.log?.('warn', '[TranscodingService]', `NVIDIA PCI inventory unavailable: ${inventory.output || `exit code ${inventory.code}`}`)
      return mappedGpus
    }
    const nvidiaDevices = inventory.output.split(/\r?\n/).filter(Boolean).map(line => {
      const [busId, ...name] = line.split(',').map(part => part.trim())
      const [domain, bus, deviceFunction] = busId.split(':')
      const pciAddress = `${domain.slice(-4).padStart(4, '0')}:${bus}:${deviceFunction}`.toLowerCase()
      return { pciAddress, name: name.join(',') }
    })
    const nvencListing = await this.runCapabilityProcess(ffmpegPath, [
      '-hide_banner', '-loglevel', 'verbose', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.04',
      '-frames:v', '1', '-c:v', 'h264_nvenc', '-gpu', 'list', '-f', 'null', '-',
    ])
    const nvencDevices = [...nvencListing.output.matchAll(/GPU #(\d+)\s*-\s*<\s*(.+?)\s*>/gi)]
      .map(match => ({ index: Number(match[1]), name: match[2].trim() }))
    return mappedGpus.map(gpu => {
      if (gpu.vendor !== 'NVIDIA') return gpu
      const pciMatches = nvidiaDevices.filter(device => gpu.id.endsWith(device.pciAddress))
      const nvencMatches = nvencDevices.filter(device => pciMatches.some(pci => {
        const inventoryName = pci.name.replace(/^NVIDIA\s+/i, '').trim()
        return inventoryName.localeCompare(device.name.replace(/^NVIDIA\s+/i, '').trim(), undefined, { sensitivity: 'accent' }) === 0
      }))
      if (pciMatches.length !== 1 || nvencMatches.length !== 1) {
        this.environment.log?.('warn', '[TranscodingService]', `Physical NVENC selector unresolved for ${gpu.name}: PCI matches=${pciMatches.length}, NVENC matches=${nvencMatches.length}`)
        return gpu
      }
      this.environment.log?.('info', '[TranscodingService]', `Mapped ${gpu.name} to NVENC device ${nvencMatches[0].index}`)
      return { ...gpu, encoderDeviceSelector: { kind: 'nvenc', index: nvencMatches[0].index } }
    })
  }

<<<<<<< HEAD
  private async runCapabilityProcess(binary: string, args: string[], timeoutMs = 5000): Promise<{ code: number; output: string }> {
    try {
      const { stdout, stderr } = await runOptimStreamMediaProcess(PathUtils.resolveExecutablePath(binary), args, AbortSignal.timeout(timeoutMs))
      return { code: 0, output: stdout + stderr }
    } catch (error) {
      // GPU listing and unsupported encoders may exit nonzero with useful diagnostics.
      if (error instanceof MediaProcessExitError && error.code !== null) {
        return { code: error.code, output: error.stdout + error.stderr }
      }
      throw error
    }
  }

  private async probeFfmpegEncoders(gpus: GpuInfo[]): Promise<{ deviceEncoders: Record<string, string[]>; failures: string[]; hardwareTimedOut: boolean }> {
    const ffmpegPath = this.environment.getFFmpegPath()
    if (!ffmpegPath) throw new Error('FFmpeg path is unavailable')
    const encoderListing = await this.runCapabilityProcess(ffmpegPath, ['-hide_banner', '-encoders'])
    if (encoderListing.code !== 0) throw new Error(`FFmpeg encoder probe exited with code ${encoderListing.code}: ${encoderListing.output}`)
=======
  private runCapabilityProcess(binary: string, args: string[], timeoutMs = 5000): Promise<{ code: number | null; output: string; timedOut: boolean }> {
    return new Promise((resolve, reject) => {
      const child = spawn(PathUtils.resolveExecutablePath(binary), args, { windowsHide: true, timeout: timeoutMs })
      let output = ''
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
      child.stdout.on('data', data => { output += data.toString() })
      child.stderr.on('data', data => { output += data.toString() })
      child.once('error', reject)
      child.once('close', code => { clearTimeout(timer); resolve({ code, output, timedOut }) })
    })
  }

  private async probeFfmpegEncoders(gpus: GpuInfo[]): Promise<{ deviceEncoders: Record<string, string[]>; failures: string[]; hardwareTimedOut: boolean }> {
    const ffmpegPath = getMediaFileAnalyzer().getFFmpegPath()
    if (!ffmpegPath) return {
      deviceEncoders: { software: [], ...Object.fromEntries(gpus.map(gpu => [gpu.id, []])) },
      failures: ['FFmpeg path is unavailable'], hardwareTimedOut: false
    }
    let encoderListing: { code: number | null; output: string }
    try {
      encoderListing = await this.runCapabilityProcess(ffmpegPath, ['-hide_banner', '-encoders'])
    } catch (error) {
      return { deviceEncoders: { software: [], ...Object.fromEntries(gpus.map(gpu => [gpu.id, []])) }, failures: [`Failed to execute ${ffmpegPath}: ${getErrorMessage(error)}`], hardwareTimedOut: false }
    }
    if (encoderListing.code !== 0) return {
      deviceEncoders: { software: [], ...Object.fromEntries(gpus.map(gpu => [gpu.id, []])) },
      failures: [`FFmpeg encoder probe exited with code ${encoderListing.code}: ${encoderListing.output}`], hardwareTimedOut: false
    }
>>>>>>> b34b14fc (fix(optimstream): isolate timed out encoder probes)
    const ffmpegNames = [...encoderListing.output.matchAll(/^\s*[A-Z.]+\s+(\S+)/gm)].map(match => match[1])
    const encoderByFfmpegName = new Map(Object.entries(ENCODER_PROBES).map(([encoder, probe]) => [probe.ffmpegName, encoder]))
    const encoderNames = ffmpegNames.flatMap(name => {
      const encoder = encoderByFfmpegName.get(name)
      return encoder ? [encoder] : []
    })
    this.environment.log?.('debug', '[TranscodingService]', `FFmpeg encoder verification completed: ${ffmpegNames.length} encoders found`)
    const deviceEncoders: Record<string, string[]> = {}
    const failures: string[] = []
    let hardwareTimedOut = false
<<<<<<< HEAD
=======
    const softwareEncoders: string[] = []
    for (const encoder of encoderNames) {
      const device = ENCODER_PROBES[encoder]
      if (device.vendor) continue
      try {
        const result = await this.runCapabilityProcess(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`, '-frames:v', '1', '-c:v', device.ffmpegName, ...(device.arguments ?? []), '-f', 'null', '-'], 30000)
        if (result.code !== 0) throw new Error(result.output || `FFmpeg exited with code ${result.code}`)
        softwareEncoders.push(encoder)
      } catch (error) {
        failures.push(`Encoder ${encoder} (software): ${getErrorMessage(error)}`)
      }
    }
    deviceEncoders.software = softwareEncoders
>>>>>>> b34b14fc (fix(optimstream): isolate timed out encoder probes)

    for (const gpu of gpus) {
      const encoders: string[] = []
      const encoderInitializationArgs = this.getEncoderDeviceInitializationArgs(gpu)
      if (!encoderInitializationArgs) {
        failures.push(`No adapter-pinned FFmpeg device selector is available for ${gpu.name} on ${process.platform}`)
        deviceEncoders[gpu.id] = []
        continue
      }
      for (const encoder of encoderNames) {
        const device = ENCODER_PROBES[encoder]
        if (device.vendor !== gpu.vendor) continue
<<<<<<< HEAD
        const result = await this.runCapabilityProcess(ffmpegPath, [
          '-v', 'error', ...encoderInitializationArgs,
          '-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`,
          '-frames:v', '1', '-c:v', device.ffmpegName,
          ...(process.platform === 'linux' && gpu.vendor === 'NVIDIA' ? ['-gpu', String(gpu.encoderDeviceSelector?.kind === 'nvenc' ? gpu.encoderDeviceSelector.index : ''), '-vf', 'format=nv12'] : ['-vf', 'format=nv12,hwupload']),
          ...(device.arguments ?? []), '-f', 'null', '-'
        ], 30000).catch(error => {
          // Only a confirmed timeout is candidate-local. Unconfirmed termination is fatal.
          if (!(error instanceof DOMException && error.name === 'TimeoutError')) throw error
          hardwareTimedOut = true
          return { code: null, output: 'FFmpeg hardware probe timed out' }
        })
        if (result.code === 0) encoders.push(encoder)
        else failures.push(`Encoder ${encoder} on ${gpu.name} [${JSON.stringify(gpu.encoderDeviceSelector)}]: ${result.output || `FFmpeg exited with code ${result.code}`}`)
      }
      deviceEncoders[gpu.id] = encoders
    }
    const softwareEncoders: string[] = []
    for (const encoder of encoderNames) {
      const device = ENCODER_PROBES[encoder]
      if (device.vendor) continue
      const result = await this.runCapabilityProcess(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`, '-frames:v', '1', '-c:v', device.ffmpegName, ...(device.arguments ?? []), '-f', 'null', '-'], 30000)
      if (result.code === 0) softwareEncoders.push(encoder)
      else failures.push(`Encoder ${encoder} (software): ${result.output || `FFmpeg exited with code ${result.code}`}`)
    }
    deviceEncoders.software = softwareEncoders

=======
        try {
          const result = await this.runCapabilityProcess(ffmpegPath, [
            '-v', 'error', ...encoderInitializationArgs,
            '-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`,
            '-frames:v', '1', '-c:v', device.ffmpegName,
            ...(process.platform === 'linux' && gpu.vendor === 'NVIDIA' ? ['-gpu', String(gpu.encoderDeviceSelector?.kind === 'nvenc' ? gpu.encoderDeviceSelector.index : ''), '-vf', 'format=nv12'] : ['-vf', 'format=nv12,hwupload']),
            ...(device.arguments ?? []), '-f', 'null', '-'
          ], 30000)
          if (result.timedOut) hardwareTimedOut = true
          if (result.code !== 0) throw new Error(result.output || `FFmpeg exited with code ${result.code}`)
          encoders.push(encoder)
        } catch (error) {
          failures.push(`Encoder ${encoder} on ${gpu.name}: ${getErrorMessage(error)}`)
        }
      }
      deviceEncoders[gpu.id] = encoders
    }
>>>>>>> b34b14fc (fix(optimstream): isolate timed out encoder probes)
    return { deviceEncoders, failures, hardwareTimedOut }
  }

  private getEncoderDeviceInitializationArgs(gpu: GpuInfo): string[] | undefined {
    if (gpu.vendor === 'Apple') return undefined
    if (process.platform === 'linux' && gpu.vendor === 'NVIDIA' && gpu.encoderDeviceSelector?.kind === 'nvenc') return []
    if (process.platform === 'win32') {
      if (gpu.encoderDeviceSelector?.kind !== 'directx') return undefined
      if (gpu.vendor === 'Intel') return ['-init_hw_device', `qsv=selected:hw,child_device=${gpu.encoderDeviceSelector.index},child_device_type=d3d11va`, '-filter_hw_device', 'selected']
      if (gpu.vendor === 'NVIDIA' || gpu.vendor === 'AMD') return ['-init_hw_device', `d3d11va=selected:${gpu.encoderDeviceSelector.index}`, '-filter_hw_device', 'selected']
    }
    if (process.platform === 'linux' && gpu.vendor === 'Intel' && gpu.encoderDeviceSelector?.kind === 'drm') {
      return ['-init_hw_device', `qsv=selected:hw,child_device=${gpu.encoderDeviceSelector.path}`, '-filter_hw_device', 'selected']
    }
    return undefined
  }

  async setSelectedGpu(gpuId: string | null): Promise<TranscodingCapabilities> {
    const capabilities = await this.getCapabilities()
    if (gpuId !== null && !capabilities.gpus.some(gpu => gpu.id === gpuId)) {
      throw new Error(`Requested GPU ID "${gpuId}" is not available.`)
    }
    await this.environment.storage?.set(SETTING_KEYS.selected_transcoding_gpu_id, gpuId || '')
    this.capabilitiesPromise = Promise.resolve({ ...capabilities, selectedGpuId: gpuId })
    return this.capabilitiesPromise
  }
}
