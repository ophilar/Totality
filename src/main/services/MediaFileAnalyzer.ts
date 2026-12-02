
import { getErrorMessage } from './utils/errorUtils'
import { getLoggingService } from './LoggingService'
/**
 * MediaFileAnalyzer Service
 *
 * Analyzes media files using FFprobe to extract accurate quality metadata.
 * This is used when providers (like Kodi) don't have complete metadata.
 *
 * Can use system FFprobe or download it automatically.
 */

import { spawn } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'node:path'
import * as http from 'http'
import AdmZip from 'adm-zip'
import * as https from 'https'
import { app } from 'electron'
import { createWriteStream, mkdirSync, readFileSync } from 'fs'
import { pipeline } from 'stream/promises'
import { StreamByteAccumulator } from './transcoding/StreamByteAccounting'
import { PathUtils } from './utils/PathUtils'
import { parseFFprobeOutput, type FFprobeOutput } from './utils/ffprobeParser'

// Analyzed result types
export interface AnalyzedVideoStream {
  durationMs?: number
  timestampPrecisionMs?: number
  index: number
  codec: string
  profile?: string
  level?: number
  width: number
  height: number
  bitrateKbps?: number
  frameRate?: number
  bitDepth?: number
  pixelFormat?: string
  colorSpace?: string
  colorTransfer?: string
  colorPrimaries?: string
  hdrFormat?: string
  dolbyVisionProfile?: number
}

export interface AnalyzedAudioStream {
  durationMs?: number
  timestampPrecisionMs?: number
  index: number
  codec: string
  profile?: string
  channels: number
  channelLayout?: string
  bitrateKbps?: number
  sampleRate?: number
  bitDepth?: number
  language?: string
  title?: string
  isDefault: boolean
  hasObjectAudio: boolean
  isCommentary?: boolean
  isAudioDescription?: boolean
  isAccessibility?: boolean
}

export interface AnalyzedSubtitleStream {
  index: number
  codec: string
  language?: string
  title?: string
  isDefault: boolean
  isForced: boolean
}

export interface EmbeddedArtwork {
  hasArtwork: boolean
  mimeType?: string
  streamIndex?: number
}

/**
 * Embedded metadata tags extracted from file container (MKV, MP4, etc.)
 * These are authoritatively set in the file and should be prioritized over filename parsing
 */
export interface EmbeddedMetadataTags {
  title?: string           // Movie/episode title from container tags
  year?: number            // Release year (from date or year tag)
  description?: string     // Plot synopsis/description
  // TV-specific tags
  showName?: string        // Series name (for TV episodes)
  seasonNumber?: number    // Season number
  episodeNumber?: number   // Episode number (sort order)
  episodeTitle?: string    // Episode title (if different from main title)
}

export interface FileAnalysisResult {
  optimizationMeasurement?: {
    preflightId: string
    cacheKey: string
    qualityProfile: import('./MeasuredOptimizationPolicy').OptimizationQualityProfile
    targetCodec?: import('./transcoding/OptimizationCodecPolicy').OptimizationVideoCodec
    nonVideoBytesPerSecond?: number
    sourceSize: number
    sourceMtimeMs: number
    samplingRole: 'measured' | 'projected'
  }
  sourceFingerprint?: { size: number; mtimeMs: number; sha256: string }
  success: boolean
  error?: string
  filePath: string
  container?: string
  durationMs?: number
  fileSizeBytes?: number
  overallBitrateKbps?: number

  video?: AnalyzedVideoStream
  audioTracks: AnalyzedAudioStream[]
  subtitleTracks: AnalyzedSubtitleStream[]
  embeddedArtwork?: EmbeddedArtwork
  embeddedMetadata?: EmbeddedMetadataTags
  streamBytes?: Record<number, number>
  deepAnalysis?: {
    peakBitrate?: number
    avgBitrate?: number
    bitrateVariance?: number
    isVariableBitrate?: boolean
    [key: string]: unknown
  }
  fileAnalysisFingerprint?: Partial<import('./utils/FileIdentity').FileIdentity>
  analysisOptions?: { scanBitrate?: boolean; detectVolume?: boolean; includePacketMetrics?: boolean }
}

// Singleton instance
let analyzerInstance: MediaFileAnalyzer | null = null

export function getMediaFileAnalyzer(): MediaFileAnalyzer {
  if (!analyzerInstance) {
    analyzerInstance = new MediaFileAnalyzer()
  }
  return analyzerInstance
}

export class MediaFileAnalyzer {
  private ffprobePath: string | null = null
  private ffprobeChecked: boolean = false
  private availabilityPromise: Promise<boolean> | null = null

  /**
   * Check if FFprobe is available on the system
   */
  async isAvailable(): Promise<boolean> {
    if (this.ffprobeChecked && this.ffprobePath) return true
    if (this.ffprobeChecked) return false
    if (this.availabilityPromise) return this.availabilityPromise
    this.availabilityPromise = this.checkAvailability()
    try {
      return await this.availabilityPromise
    } finally {
      this.availabilityPromise = null
    }
  }

  private async checkAvailability(): Promise<boolean> {
    // Try common FFprobe locations
    const possiblePaths = this.getPossibleFFprobePaths()

    for (const probePath of possiblePaths) {
      try {
        const available = await this.testFFprobe(probePath)
        if (available) {
          this.ffprobePath = probePath
          this.ffprobeChecked = true
          console.log(`[MediaFileAnalyzer] Found FFprobe at: ${probePath === 'ffprobe' ? 'system PATH' : 'bundled'}`)
          return true
        }
      } catch {
        // Continue to next path
      }
    }

    this.ffprobeChecked = true
    console.log('[MediaFileAnalyzer] FFprobe not found on system')
    return false
  }

  /**
   * Get FFprobe version string
   */
  async getVersion(): Promise<string | null> {
    if (!await this.isAvailable()) {
      return null
    }

    return new Promise((resolve) => {
      const proc = spawn(this.ffprobePath!, ['-version'])
      let output = ''

      proc.stdout.on('data', (data) => {
        output += data.toString()
      })

      proc.on('close', () => {
        const match = output.match(/ffprobe version (\S+)/)
        resolve(match ? match[1] : 'unknown')
      })

      proc.on('error', () => {
        resolve(null)
      })
    })
  }

  /**
   * Check if FFprobe can be installed on this platform
   */
  canInstall(): boolean {
    // We support Windows, macOS, and Linux x64
    const platform = process.platform
    const arch = process.arch
    return (platform === 'win32' || platform === 'darwin' || platform === 'linux') && arch === 'x64'
  }

  /**
   * Check the latest available FFprobe version from download sources
   */
  async checkLatestVersion(): Promise<string | null> {
    const platform = process.platform

    try {
      if (platform === 'win32') {
        return await this.fetchLatestVersionWindows()
      } else if (platform === 'darwin') {
        return await this.fetchLatestVersionMacOS()
      } else if (platform === 'linux') {
        return await this.fetchLatestVersionLinux()
      }
    } catch (error) {
      console.error('[MediaFileAnalyzer] Failed to check latest version:', error)
    }
    return null
  }

  /**
   * Fetch latest version for Windows from gyan.dev
   */
  private fetchLatestVersionWindows(): Promise<string | null> {
    return new Promise((resolve) => {
      https.get('https://www.gyan.dev/ffmpeg/builds/release-version', (response) => {
        if (response.statusCode !== 200) {
          resolve(null)
          return
        }

        let data = ''
        response.on('data', (chunk) => { data += chunk })
        response.on('end', () => {
          const version = data.trim()
          resolve(version || null)
        })
        response.on('error', () => resolve(null))
      }).on('error', () => resolve(null))
    })
  }

  /**
   * Fetch latest version for macOS from evermeet.cx
   * Uses HEAD request to get redirect URL which contains version
   */
  private fetchLatestVersionMacOS(): Promise<string | null> {
    return new Promise((resolve) => {
      const req = https.request('https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip', {
        method: 'HEAD',
      }, (response) => {
        // Look for redirect with version in URL
        if (response.statusCode === 301 || response.statusCode === 302 || response.statusCode === 307) {
          const location = response.headers.location
          if (location) {
            // Parse version from /ffmpeg/ffprobe-8.0.1.zip
            const match = location.match(/ffprobe-([0-9.]+)\.zip/)
            if (match) {
              resolve(match[1])
              return
            }
          }
        }
        resolve(null)
      })
      req.on('error', () => resolve(null))
      req.end()
    })
  }

  /**
   * Fetch latest version for Linux from johnvansickle.com
   */
  private fetchLatestVersionLinux(): Promise<string | null> {
    return new Promise((resolve) => {
      https.get('https://johnvansickle.com/ffmpeg/release-readme.txt', (response) => {
        if (response.statusCode !== 200) {
          resolve(null)
          return
        }

        let data = ''
        response.on('data', (chunk) => { data += chunk })
        response.on('end', () => {
          // Parse "version: X.Y.Z" line
          const match = data.match(/version:\s*([0-9.]+)/i)
          resolve(match ? match[1] : null)
        })
        response.on('error', () => resolve(null))
      }).on('error', () => resolve(null))
    })
  }

  /**
   * Extract numeric version from version string
   * E.g., "7.0.2-essentials_build-www.gyan.dev" -> "7.0.2"
   */
  private normalizeVersion(version: string): string {
    // Extract leading numeric version (X.Y.Z format)
    const match = version.match(/^(\d+(?:\.\d+)*)/)
    return match ? match[1] : version
  }

  /**
   * Compare two version strings (semver-like)
   * Returns: 1 if a > b, -1 if a < b, 0 if equal
   */
  compareVersions(a: string, b: string): number {
    // Normalize versions to just numeric parts
    const normA = this.normalizeVersion(a)
    const normB = this.normalizeVersion(b)

    const partsA = normA.split('.').map(Number)
    const partsB = normB.split('.').map(Number)
    const maxLen = Math.max(partsA.length, partsB.length)

    for (let i = 0; i < maxLen; i++) {
      const numA = partsA[i] || 0
      const numB = partsB[i] || 0
      if (numA > numB) return 1
      if (numA < numB) return -1
    }
    return 0
  }

  /**
   * Check if an update is available
   */
  async checkForUpdate(): Promise<{
    currentVersion: string | null
    latestVersion: string | null
    updateAvailable: boolean
  }> {
    const currentVersion = await this.getVersion()
    const latestVersion = await this.checkLatestVersion()

    const updateAvailable = currentVersion && latestVersion
      ? this.compareVersions(latestVersion, currentVersion) > 0
      : false

    return { currentVersion, latestVersion, updateAvailable }
  }

  /**
   * Get the download URL for FFprobe based on current platform
   * Uses trusted sources for each platform
   */
  private getDownloadInfo(): { url: string; isZip: boolean; extractPath: string } | null {
    const platform = process.platform

    // FFprobe download URLs from trusted sources
    // These are direct links to ffprobe-only or minimal builds where possible
    if (platform === 'win32') {
      // gyan.dev provides trusted Windows builds
      // Using the essentials build which includes ffprobe
      return {
        url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
        isZip: true,
        extractPath: 'ffmpeg-*-essentials_build/bin/ffprobe.exe',
      }
    } else if (platform === 'darwin') {
      // evermeet.cx provides trusted macOS builds (ffprobe only)
      return {
        url: 'https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip',
        isZip: true,
        extractPath: 'ffprobe',
      }
    } else if (platform === 'linux') {
      // johnvansickle.com provides trusted Linux static builds
      return {
        url: 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz',
        isZip: false, // tar.xz
        extractPath: 'ffmpeg-*-amd64-static/ffprobe',
      }
    }

    return null
  }

  /**
   * Download and install FFprobe
   * @param onProgress Callback for download progress (0-100)
   */
  async installFFprobe(
    onProgress?: (progress: { stage: string; percent: number }) => void
  ): Promise<{ success: boolean; error?: string; path?: string }> {
    const downloadInfo = this.getDownloadInfo()

    if (!downloadInfo) {
      return {
        success: false,
        error: `FFprobe installation is not supported on ${process.platform}/${process.arch}`,
      }
    }

    const userDataPath = app.getPath('userData')
    const ffprobeDir = path.join(userDataPath, 'ffprobe')
    const tempDir = path.join(userDataPath, 'ffprobe-temp')
    const finalPath = this.getBundledFFprobePath()

    try {
      // Create directories
      mkdirSync(ffprobeDir, { recursive: true })
      mkdirSync(tempDir, { recursive: true })

      onProgress?.({ stage: 'Downloading FFprobe...', percent: 0 })

      // Download the file
      const archivePath = path.join(tempDir, 'ffprobe-download' + (downloadInfo.isZip ? '.zip' : '.tar.xz'))
      await this.downloadFile(downloadInfo.url, archivePath, (percent) => {
        onProgress?.({ stage: 'Downloading FFprobe...', percent: Math.round(percent * 0.7) })
      })

      onProgress?.({ stage: 'Extracting FFprobe...', percent: 70 })

      // Extract the file
      await this.extractFFprobe(archivePath, tempDir, downloadInfo.extractPath, finalPath)

      onProgress?.({ stage: 'Verifying installation...', percent: 90 })

      // Compute and log SHA-256 hash of extracted binary for audit
      const binaryHash = this.computeFileHash(finalPath)
      console.log(`[MediaFileAnalyzer] FFprobe binary SHA-256: ${binaryHash}`)

      // Verify minimum binary size (real FFprobe is at least 1MB)
      const binarySize = fs.statSync(finalPath).size
      if (binarySize < 1_000_000) {
        throw new Error(`FFprobe binary is suspiciously small (${binarySize} bytes)`)
      }

      // Verify it runs and identifies itself as ffprobe
      const works = await this.verifyFFprobeBinary(finalPath)
      if (!works) {
        throw new Error('FFprobe was installed but failed verification — binary may be corrupted or tampered')
      }

      // Update our cached path
      this.ffprobePath = finalPath
      this.ffprobeChecked = true

      this.removeTemporaryDirectory(tempDir)

      onProgress?.({ stage: 'Installation complete!', percent: 100 })

      console.log('[MediaFileAnalyzer] FFprobe installed successfully')

      return {
        success: true,
        path: finalPath,
      }
    } catch (error: unknown) {
      console.error('[MediaFileAnalyzer] FFprobe installation failed:', error)

      this.removeTemporaryDirectory(tempDir)

      return {
        success: false,
        error: getErrorMessage(error) || 'Installation failed',
      }
    }
  }

  /**
   * Download a file with progress callback
   */
  private async downloadFile(
    url: string,
    destPath: string,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const doRequest = (requestUrl: string, redirectCount = 0) => {
        if (redirectCount > 5) {
          reject(new Error('Too many redirects'))
          return
        }

        const protocol = requestUrl.startsWith('https') ? https : http

        protocol.get(requestUrl, (response: http.IncomingMessage) => {
          // Handle redirects
          if (response.statusCode === 301 || response.statusCode === 302 || response.statusCode === 303 || response.statusCode === 307 || response.statusCode === 308) {
            response.destroy() // Clean up the redirect response
            const location = response.headers.location
            if (location) {
              // Resolve relative URLs against the current request URL
              const redirectUrl = new URL(location, requestUrl).href
              // Validate redirect stays on HTTPS (except localhost)
              const redirectParsed = new URL(redirectUrl)
              if (redirectParsed.protocol !== 'https:') {
                reject(new Error(`Redirect to insecure URL blocked: ${redirectParsed.hostname}`))
                return
              }
              doRequest(redirectUrl, redirectCount + 1)
              return
            }
          }

          if (response.statusCode !== 200) {
            response.destroy()
            reject(new Error(`Download failed with status ${response.statusCode}`))
            return
          }

          const totalSize = parseInt(response.headers['content-length'] || '0', 10)
          let downloadedSize = 0

          const fileStream = createWriteStream(destPath)

          // Handle response stream errors (network failures mid-download)
          response.on('error', (err: Error) => {
            fileStream.destroy()
            reject(new Error(`Download stream error: ${err.message}`))
          })

          response.on('data', (chunk: Buffer) => {
            downloadedSize += chunk.length
            if (totalSize > 0 && onProgress) {
              onProgress((downloadedSize / totalSize) * 100)
            }
          })

          pipeline(response, fileStream)
            .then(() => resolve())
            .catch((err) => {
              fileStream.destroy()
              reject(err)
            })
        }).on('error', reject)
      }

      doRequest(url)
    })
  }

  /**
   * Extract FFprobe from archive
   */
  private async extractFFprobe(
    archivePath: string,
    tempDir: string,
    _extractPattern: string, // Pattern kept for potential future use
    destPath: string
  ): Promise<void> {
    const platform = process.platform

    if (platform === 'win32') {
      // Use adm-zip for reliable cross-platform zip extraction
      // (avoids PowerShell execution policy issues and missing tar on older Windows)
      const zip = new AdmZip(archivePath)
      zip.extractAllTo(tempDir, true)

      // Find and copy ffprobe.exe
      const ffprobeSource = await this.findFileInDir(tempDir, 'ffprobe.exe')
      if (!ffprobeSource) {
        throw new Error('ffprobe.exe not found in archive')
      }
      fs.copyFileSync(ffprobeSource, destPath)
    } else if (platform === 'darwin') {
      // Use unzip on macOS
      await this.runCommand('unzip', ['-o', archivePath, '-d', tempDir])

      // Find and copy ffprobe
      const ffprobeSource = await this.findFileInDir(tempDir, 'ffprobe')
      if (!ffprobeSource) {
        throw new Error('ffprobe not found in archive')
      }
      fs.copyFileSync(ffprobeSource, destPath)
      fs.chmodSync(destPath, 0o755) // Make executable
    } else {
      // Use tar on Linux
      await this.runCommand('tar', ['-xf', archivePath, '-C', tempDir])

      // Find and copy ffprobe
      const ffprobeSource = await this.findFileInDir(tempDir, 'ffprobe')
      if (!ffprobeSource) {
        throw new Error('ffprobe not found in archive')
      }
      fs.copyFileSync(ffprobeSource, destPath)
      fs.chmodSync(destPath, 0o755) // Make executable
    }
    await this.extractFFmpegIfPresent(tempDir, destPath)
  }

  private async extractFFmpegIfPresent(tempDir: string, ffprobePath: string): Promise<void> {
    const isWindows = process.platform === 'win32'
    const executableName = isWindows ? 'ffmpeg.exe' : 'ffmpeg'
    const ffmpegSource = await this.findFileInDir(tempDir, executableName)
    if (!ffmpegSource) return

    const ffmpegPath = isWindows
      ? ffprobePath.replace(/ffprobe\.exe$/i, 'ffmpeg.exe')
      : ffprobePath.replace(/ffprobe$/, 'ffmpeg')
    try {
      fs.copyFileSync(ffmpegSource, ffmpegPath)
      if (!isWindows) fs.chmodSync(ffmpegPath, 0o755)
      console.log(`[MediaFileAnalyzer] Also extracted ${executableName} alongside ffprobe`)
    } catch (error) {
      console.warn(`[MediaFileAnalyzer] Failed to extract optional ${executableName}:`, error)
    }
  }

  private removeTemporaryDirectory(tempDir: string): void {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch (error) {
      console.warn(`[MediaFileAnalyzer] Failed to remove temporary directory ${tempDir}:`, error)
    }
  }

  /**
   * Run a command and wait for completion
   */
  private runCommand(command: string, args: string[], timeoutMs = 120000): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stderr = ''
      let settled = false

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true
          proc.kill('SIGKILL')
          reject(new Error(`Command timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)

      proc.stderr?.on('data', (data) => {
        stderr += data.toString()
      })

      proc.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`Command failed with code ${code}: ${stderr}`))
        }
      })

      proc.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        reject(err)
      })
    })
  }

  /**
   * Recursively find a file in a directory
   */
  private async findFileInDir(dir: string, filename: string): Promise<string | null> {
    const entries = fs.readdirSync(dir, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        const found = await this.findFileInDir(fullPath, filename)
        if (found) return found
      } else if (entry.name === filename) {
        return fullPath
      }
    }

    return null
  }

  /**
   * Uninstall bundled FFprobe
   */
  /**
   * Check if FFmpeg is available (needed for artwork extraction)
   */
  async isFFmpegAvailable(): Promise<boolean> {
    if (!this.ffprobePath) await this.isAvailable()
    const ffmpegPath = this.getFFmpegPath()
    if (ffmpegPath !== 'ffmpeg' && fs.existsSync(ffmpegPath)) return true
    return this.isFFmpegInPath()
  }

  async uninstallFFprobe(): Promise<boolean> {
    const bundledPath = this.getBundledFFprobePath()

    try {
      if (fs.existsSync(bundledPath)) {
        fs.unlinkSync(bundledPath)
      }

      // Also remove ffmpeg if it was installed alongside ffprobe
      const ffmpegPath = bundledPath.replace(/ffprobe(\.exe)?$/, (m) =>
        m.includes('.exe') ? 'ffmpeg.exe' : 'ffmpeg'
      )
      if (fs.existsSync(ffmpegPath)) {
        fs.unlinkSync(ffmpegPath)
        console.log('[MediaFileAnalyzer] FFmpeg also uninstalled')
      }

      // Reset cached state
      if (this.ffprobePath === bundledPath) {
        this.ffprobePath = null
        this.ffprobeChecked = false
      }

      console.log('[MediaFileAnalyzer] FFprobe uninstalled')
      return true
    } catch (error: unknown) {
      console.error('[MediaFileAnalyzer] Failed to uninstall FFprobe:', error)
      return false
    }
  }

  /**
   * Check if FFprobe is the bundled version
   */
  async isBundledVersion(): Promise<boolean> {
    if (!this.ffprobePath) {
      await this.isAvailable()
    }
    return this.ffprobePath === this.getBundledFFprobePath()
  }

  /**
   * Analyze a media file and return detailed metadata
   */
  async analyzeFile(filePath: string, signal?: AbortSignal): Promise<FileAnalysisResult> {
    // Check if FFprobe is available
    if (!await this.isAvailable()) {
      return {
        success: false,
        error: 'FFprobe is not installed. Please install FFmpeg to enable file analysis.',
        filePath,
        audioTracks: [],
        subtitleTracks: [],
      }
    }

    // Check if file exists
    if (!fs.existsSync(filePath)) {
      return {
        success: false,
        error: `File not found: ${filePath}`,
        filePath,
        audioTracks: [],
        subtitleTracks: [],
      }
    }

    try {
      const ffprobeOutput = await this.runFFprobe(filePath, signal)
      const result = parseFFprobeOutput(filePath, ffprobeOutput, console.log)

      // Note: Packet analysis for accurate bitrates was removed for performance.
      // MKV files without bitrate metadata will use codec-based estimates instead.

      return result
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error) || 'Failed to analyze file',
        filePath,
        audioTracks: [],
        subtitleTracks: [],
      }
    }
  }

  /**
   * Measure stream packet bytes and sliding-window bitrate metrics using streaming parsing
   */
  async measurePacketMetrics(
    filePath: string,
    videoStreamIndex?: number | 'first',
    signal?: AbortSignal,
    _requestId?: string
  ): Promise<{
    streamBytes: Record<number, number>
    streamDurationTicks?: Record<number, number>
    bitrate?: { peakBitrate: number; avgBitrate: number; bitrateVariance: number; isVariableBitrate: boolean }
  }> {
    const sanitizedPath = PathUtils.sanitizeAbsolutePath(filePath)
    if (!this.ffprobePath) await this.isAvailable()
    const ffprobeCommand = this.ffprobePath || 'ffprobe'

    return new Promise((resolve, reject) => {
      const args = [
        '-v', 'error',
        ...(videoStreamIndex === 'first' ? ['-select_streams', 'v:0'] : []),
        '-show_entries', 'packet=stream_index,size,pts,duration,duration_time:packet_side_data=',
        '-of', 'compact=p=1:nk=0',
        sanitizedPath,
      ]

      const proc = spawn(ffprobeCommand, args, { stdio: ['ignore', 'pipe', 'pipe'], signal })
      const packetAccumulator = new StreamByteAccumulator(videoStreamIndex)
      let stderr = ''
      let outputError: unknown

      proc.stdout.on('data', (data) => {
        if (outputError) return
        try {
          packetAccumulator.write(data.toString())
        } catch (error) {
          outputError = error
          proc.kill()
        }
      })

      proc.stderr.on('data', (data) => {
        stderr += data.toString()
      })

      proc.on('close', (code, signal) => {
        if (outputError) return reject(outputError)
        if (code === 0) {
          resolve(packetAccumulator.finishWithBitrate())
        } else {
          reject(new Error(stderr || `FFprobe packet analysis exited with code ${code ?? `signal ${signal}`}`))
        }
      })

      proc.on('error', (err) => {
        reject(new Error(`Failed to spawn FFprobe: ${err.message}`))
      })
    })
  }

  /**
   * Complete file analysis combining container metadata, packet stream accounting, and bitrate metrics
   */
  async analyzeCompleteFile(
    filePath: string,
    options: { scanBitrate?: boolean; detectVolume?: boolean; includePacketMetrics?: boolean; requestId?: string; signal?: AbortSignal } = {}
  ): Promise<FileAnalysisResult> {
    const metadataStartedAt = Date.now()
    const fileAnalysis = await this.analyzeFile(filePath, options.signal)
    options.signal?.throwIfAborted()
    const requestContext = `filePath=${filePath}${options.requestId ? `, requestId=${options.requestId}` : ''}`
    getLoggingService().debug('[MediaFileAnalyzer]', `Metadata probe completed: ${requestContext}, elapsedMs=${Date.now() - metadataStartedAt}, success=${fileAnalysis.success}`)
    if (!fileAnalysis.success) {
      getLoggingService().error('[MediaFileAnalyzer]', `Metadata probe failed: ${requestContext}`, fileAnalysis.error)
      return fileAnalysis
    }

    if (options.includePacketMetrics === false) {
      getLoggingService().debug('[MediaFileAnalyzer]', `Packet metrics skipped: ${requestContext}`)
      return fileAnalysis
    }

    const packetStartedAt = Date.now()
    try {
      const packetMetrics = await this.measurePacketMetrics(
        filePath,
        (options.scanBitrate ?? true) ? fileAnalysis.video?.index : undefined,
        options.signal,
        options.requestId
      )
      getLoggingService().debug('[MediaFileAnalyzer]', `Packet metrics completed: ${requestContext}, elapsedMs=${Date.now() - packetStartedAt}, success=true`)

      // Packet presentation spans are measured in the stream's own time base.
      // Never substitute container duration for missing stream timestamps.
      const withDuration = <T extends AnalyzedVideoStream | AnalyzedAudioStream>(stream: T): T => {
        const ticks = packetMetrics.streamDurationTicks?.[stream.index]
        const precision = stream.timestampPrecisionMs
        return ticks !== undefined && precision !== undefined
          ? { ...stream, durationMs: ticks * precision }
          : stream
      }
      return {
        ...fileAnalysis,
        ...(fileAnalysis.video ? { video: withDuration(fileAnalysis.video) } : {}),
        audioTracks: fileAnalysis.audioTracks.map(withDuration),
        streamBytes: packetMetrics.streamBytes,
        deepAnalysis: packetMetrics.bitrate ? { ...packetMetrics.bitrate } : undefined,
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      getLoggingService().error('[MediaFileAnalyzer]', `Packet metrics failed: ${requestContext}, elapsedMs=${Date.now() - packetStartedAt}`, error)
      return {
        ...fileAnalysis,
        success: false,
        error: `Packet analysis failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  /**
   * Analyze multiple files with progress callback (sequential)
   */
  async analyzeFiles(
    filePaths: string[],
    onProgress?: (current: number, total: number, currentFile: string) => void
  ): Promise<Map<string, FileAnalysisResult>> {
    const results = new Map<string, FileAnalysisResult>()
    const total = filePaths.length

    for (let i = 0; i < filePaths.length; i++) {
      const filePath = filePaths[i]
      onProgress?.(i + 1, total, path.basename(filePath))

      const result = await this.analyzeFile(filePath)
      results.set(filePath, result)
    }

    return results
  }

  /**
   * Analyze multiple files in parallel using worker threads
   * Falls back to sequential analysis if workers fail to initialize
   */
  async analyzeFilesParallel(
    filePaths: string[],
    onProgress?: (current: number, total: number, currentFile: string) => void
  ): Promise<Map<string, FileAnalysisResult>> {
    // Check if FFprobe is available
    if (!await this.isAvailable()) {
      const results = new Map<string, FileAnalysisResult>()
      for (const filePath of filePaths) {
        results.set(filePath, {
          success: false,
          error: 'FFprobe is not installed',
          filePath,
          audioTracks: [],
          subtitleTracks: [],
        })
      }
      return results
    }

    try {
      // Dynamically import worker pool to avoid circular dependencies
      const { getFFprobeWorkerPool } = await import('./FFprobeWorkerPool')
      const pool = getFFprobeWorkerPool()

      // Initialize pool with FFprobe path if needed
      await pool.initialize(this.ffprobePath!)

      console.log(`[MediaFileAnalyzer] Analyzing ${filePaths.length} files in parallel`)
      return await pool.analyzeFiles(filePaths, onProgress)
    } catch (error) {
      console.warn(`[MediaFileAnalyzer] Worker pool failed, falling back to sequential: ${getErrorMessage(error)}`)
      // Fallback to sequential analysis
      return this.analyzeFiles(filePaths, onProgress)
    }
  }

  /**
   * Get the current FFprobe path (for worker initialization)
   */
  getFFprobePath(): string | null {
    return this.ffprobePath
  }

  /**
   * Get the current FFmpeg executable path
   */
  getFFmpegPath(): string {
    if (this.ffprobePath) {
      const ffmpegPath = this.ffprobePath.replace(/ffprobe(\.exe)?$/i, (match) =>
        match.toLowerCase().endsWith('.exe') ? 'ffmpeg.exe' : 'ffmpeg'
      )
      if (fs.existsSync(ffmpegPath)) return ffmpegPath
    }
    return 'ffmpeg'
  }

  // ============================================================================
  // PRIVATE METHODS
  // ============================================================================

  /**
   * Get the directory where bundled FFprobe will be installed
   */
  getBundledFFprobePath(): string {
    const userDataPath = app.getPath('userData')
    const ffprobeDir = path.join(userDataPath, 'ffprobe')

    if (process.platform === 'win32') {
      return path.join(ffprobeDir, 'ffprobe.exe')
    } else {
      return path.join(ffprobeDir, 'ffprobe')
    }
  }

  private getPossibleFFprobePaths(): string[] {
    const paths: string[] = []

    // Try bundled FFprobe first (installed by the app)
    paths.push(this.getBundledFFprobePath())

    // Try 'ffprobe' directly (works if it's in PATH)
    paths.push('ffprobe')

    if (process.platform === 'win32') {
      // Common Windows installation locations
      paths.push('C:\\ffmpeg\\bin\\ffprobe.exe')
      paths.push('C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe')
      paths.push('C:\\Program Files (x86)\\ffmpeg\\bin\\ffprobe.exe')

      // Check common package manager locations
      const localAppData = process.env.LOCALAPPDATA
      if (localAppData) {
        paths.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffprobe.exe'))
        paths.push(path.join(localAppData, 'Programs', 'ffmpeg', 'bin', 'ffprobe.exe'))
      }

      // Chocolatey
      paths.push('C:\\ProgramData\\chocolatey\\bin\\ffprobe.exe')

      // Scoop
      const userProfile = process.env.USERPROFILE
      if (userProfile) {
        paths.push(path.join(userProfile, 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffprobe.exe'))
      }
    } else if (process.platform === 'darwin') {
      // macOS - Homebrew locations
      paths.push('/usr/local/bin/ffprobe')
      paths.push('/opt/homebrew/bin/ffprobe')
      paths.push('/opt/local/bin/ffprobe') // MacPorts
    } else {
      // Linux
      paths.push('/usr/bin/ffprobe')
      paths.push('/usr/local/bin/ffprobe')
      paths.push('/snap/bin/ffprobe')
    }

    return paths
  }

  private async testFFprobe(probePath: string): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn(probePath, ['-version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      })

      proc.on('close', (code) => {
        resolve(code === 0)
      })

      proc.on('error', () => {
        resolve(false)
      })
    })
  }

  /**
   * Compute SHA-256 hash of a file (for audit logging)
   */
  private computeFileHash(filePath: string): string {
    const data = readFileSync(filePath)
    return crypto.createHash('sha256').update(data).digest('hex')
  }

  /**
   * Stricter verification: run ffprobe -version and check output contains "ffprobe"
   */
  private async verifyFFprobeBinary(probePath: string): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn(probePath, ['-version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      })

      let stdout = ''
      proc.stdout.on('data', (data) => {
        stdout += data.toString()
      })

      proc.on('close', (code) => {
        resolve(code === 0 && stdout.toLowerCase().includes('ffprobe'))
      })

      proc.on('error', () => {
        resolve(false)
      })
    })
  }

  private async runFFprobe(filePath: string, signal?: AbortSignal): Promise<FFprobeOutput> {
    return new Promise((resolve, reject) => {
      const args = [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ]

      const proc = spawn(this.ffprobePath!, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000, // 60 second timeout for large files
        signal,
      })

      let stdout = ''
      let stderr = ''

      proc.stdout.on('data', (data) => {
        stdout += data.toString()
      })

      proc.stderr.on('data', (data) => {
        stderr += data.toString()
      })

      proc.on('close', (code) => {
        if (code === 0 && stdout) {
          try {
            const output = JSON.parse(stdout) as FFprobeOutput
            resolve(output)
          } catch (e) {
            reject(new Error(`Failed to parse FFprobe output: ${e}`))
          }
        } else {
          reject(new Error(stderr || `FFprobe exited with code ${code}`))
        }
      })

      proc.on('error', (error) => {
        reject(new Error(`Failed to run FFprobe: ${getErrorMessage(error)}`))
      })
    })
  }

  /**
   * Extract embedded artwork from an audio file
   * @param audioFilePath Path to the audio file with embedded artwork
   * @param outputPath Path where the artwork image should be saved
   * @returns True if extraction was successful
   */
  async extractArtwork(audioFilePath: string, outputPath: string): Promise<boolean> {
    if (!this.ffprobePath) {
      await this.isAvailable()
    }

    if (!this.ffprobePath) {
      return false
    }

    const ffmpegPath = this.getFFmpegPath()
    if (!await this.isFFmpegAvailable()) {
      console.warn('[MediaFileAnalyzer] FFmpeg not found, cannot extract artwork')
      return false
    }

    const actualFFmpegPath = fs.existsSync(ffmpegPath) ? ffmpegPath : 'ffmpeg'

    return new Promise((resolve) => {
      // Ensure output directory exists
      const outputDir = path.dirname(outputPath)
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true })
      }

      // Extract artwork using ffmpeg
      // -an: no audio, -vcodec copy: copy video (image) stream directly
      const args = [
        '-i', audioFilePath,
        '-an',           // No audio output
        '-vcodec', 'copy', // Copy the image stream directly
        '-y',            // Overwrite output file
        outputPath
      ]

      const proc = spawn(actualFFmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      })

      proc.on('close', (code) => {
        if (code === 0 && fs.existsSync(outputPath)) {
          // Verify file has content
          const stats = fs.statSync(outputPath)
          if (stats.size > 0) {
            console.log(`[MediaFileAnalyzer] Extracted artwork to: ${path.basename(outputPath)}`)
            resolve(true)
          } else {
            fs.unlinkSync(outputPath)
            resolve(false)
          }
        } else {
          resolve(false)
        }
      })

      proc.on('error', () => {
        resolve(false)
      })
    })
  }

  /**
   * Check if ffmpeg is in the system PATH
   */
  private async isFFmpegInPath(): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn('ffmpeg', ['-version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      })

      proc.on('close', (code) => {
        resolve(code === 0)
      })

      proc.on('error', () => {
        resolve(false)
      })
    })
  }
}
