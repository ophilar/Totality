import { MediaProcessExitError, runOptimStreamMediaProcess } from './OptimStreamMediaProcess'
import { createHash } from 'node:crypto'
import * as os from 'node:os'
import { APP_CONFIG } from '@main/config'
import { PathUtils } from '../utils/PathUtils'
import { GpuDetector, type GpuInfo } from '../utils/GpuDetector'
import { getErrorMessage } from '../utils/errorUtils'
import { ENCODER_PROBES, encoderDeviceInitializationArgs, type EncoderProbeDefinition } from '../TranscodingCapabilities'
import type { EncoderCapabilityEnvironment } from './EncoderCapabilityService'

export interface EncoderProbeOptions {
  refresh?: boolean
  verifyEnvironment?: boolean
}

export interface EncoderProbeResult {
  deviceEncoders: Record<string, string[]>
  failures: string[]
  hardwareTimedOut: boolean
}

/** Verified physical-device inventory and encoder availability. The service
 * owns snapshot persistence, reuse, device selection and capability matrices. */
export interface EncoderCapabilityProbe {
  discover(options: EncoderProbeOptions, cacheFresh: boolean): Promise<GpuInfo[]>
  fingerprint(ffmpegAvailable: boolean, gpus: GpuInfo[]): Promise<string>
  probe(gpus: GpuInfo[]): Promise<EncoderProbeResult>
}

/** One synthetic one-frame capability command; real-input admission uses the measured sample encoder. */
export function buildEncoderCapabilityProbeArgs(
  device: EncoderProbeDefinition, initializationArgs: readonly string[] = [], encoderArgs: readonly string[] = [],
): string[] {
  return [
    '-v', 'error', ...initializationArgs,
    '-f', 'lavfi', '-i', `testsrc2=size=${APP_CONFIG.transcoding.encoderProbeWidth}x${APP_CONFIG.transcoding.encoderProbeHeight}`,
    '-frames:v', '1', '-c:v', device.ffmpegName,
    ...encoderArgs, ...(device.arguments ?? []), '-f', 'null', '-',
  ]
}

export class FfmpegEncoderCapabilityProbe implements EncoderCapabilityProbe {
  constructor(private readonly environment: EncoderCapabilityEnvironment) {}

  async discover(options: EncoderProbeOptions, cacheFresh: boolean): Promise<GpuInfo[]> {
    return this.resolveGpuEncoderDevices(await this.detectGpus(options, cacheFresh))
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

  async fingerprint(ffmpegAvailable: boolean, gpus: GpuInfo[]): Promise<string> {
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
      gpus: [...gpus].sort((a, b) => a.id.localeCompare(b.id)).map(gpu => {
        const { id, name, vendor, driverVersion, encoderDeviceSelector, renderDevicePath } = gpu
        return { id, name, vendor, driverVersion, encoderDeviceSelector, renderDevicePath,
          initializationArgs: this.getEncoderDeviceInitializationArgs(gpu),
          // Windows Intel real-input encoding now derives QSV from pinned
          // D3D11VA frames; invalidate old device/measurement receipts.
          ...(vendor === 'Intel' && process.platform === 'win32' ? {
            nativeInputInitializationArgs: encoderDeviceInitializationArgs(vendor, encoderDeviceSelector, process.platform, true),
          } : {}), }
      }),
    })
    return createHash('sha256').update(environment).digest('hex')
  }

  private async resolveGpuEncoderDevices(gpus: GpuInfo[]): Promise<GpuInfo[]> {
    if (!gpus.length) return gpus
    const ffmpegPath = this.environment.getFFmpegPath()
    if (!ffmpegPath) return gpus
    // Windows discovery already enumerates and pins the FFmpeg DirectX adapters.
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

  async probe(gpus: GpuInfo[]): Promise<EncoderProbeResult> {
    const ffmpegPath = this.environment.getFFmpegPath()
    if (!ffmpegPath) throw new Error('FFmpeg path is unavailable')
    const encoderListing = await this.runCapabilityProcess(ffmpegPath, ['-hide_banner', '-encoders'])
    if (encoderListing.code !== 0) throw new Error(`FFmpeg encoder probe exited with code ${encoderListing.code}: ${encoderListing.output}`)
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
        const encoderArgs = process.platform === 'linux' && gpu.vendor === 'NVIDIA'
          ? ['-gpu', String(gpu.encoderDeviceSelector?.kind === 'nvenc' ? gpu.encoderDeviceSelector.index : ''), '-vf', 'format=nv12']
          : ['-vf', 'format=nv12,hwupload']
        const startedAt = performance.now()
        const result = await this.runCapabilityProcess(ffmpegPath,
          buildEncoderCapabilityProbeArgs(device, encoderInitializationArgs, encoderArgs), 30000).catch(error => {
          // Only a confirmed timeout is candidate-local. Unconfirmed termination is fatal.
          if (!(error instanceof DOMException && error.name === 'TimeoutError')) throw error
          hardwareTimedOut = true
          return { code: null, output: 'FFmpeg hardware probe timed out' }
        })
        this.environment.log?.('debug', '[TranscodingService]', 'Encoder probe timing: ' + JSON.stringify({
          encoder, gpuId: gpu.id, wallMs: Math.round(performance.now() - startedAt), exitCode: result.code,
        }))
        if (result.code === 0) encoders.push(encoder)
        else failures.push(`Encoder ${encoder} on ${gpu.name} [${JSON.stringify(gpu.encoderDeviceSelector)}]: ${result.output || `FFmpeg exited with code ${result.code}`}`)
      }
      deviceEncoders[gpu.id] = encoders
    }
    const softwareEncoders: string[] = []
    for (const encoder of encoderNames) {
      const device = ENCODER_PROBES[encoder]
      if (device.vendor) continue
      const startedAt = performance.now()
      const result = await this.runCapabilityProcess(ffmpegPath, buildEncoderCapabilityProbeArgs(device), 30000)
      this.environment.log?.('debug', '[TranscodingService]', 'Encoder probe timing: ' + JSON.stringify({
        encoder, gpuId: 'software', wallMs: Math.round(performance.now() - startedAt), exitCode: result.code,
      }))
      if (result.code === 0) softwareEncoders.push(encoder)
      else failures.push(`Encoder ${encoder} (software): ${result.output || `FFmpeg exited with code ${result.code}`}`)
    }
    deviceEncoders.software = softwareEncoders

    return { deviceEncoders, failures, hardwareTimedOut }
  }

  private getEncoderDeviceInitializationArgs(gpu: GpuInfo): string[] | undefined {
    return encoderDeviceInitializationArgs(gpu.vendor, gpu.encoderDeviceSelector)
  }

}
