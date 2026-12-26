import { spawnMediaProcess } from '../transcoding/FfmpegCpuBudget'
import { parseFFprobeOutput, type FFprobeOutput } from './ffprobeParser'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'

export const FFPROBE_METADATA_TIMEOUT_MS = 60_000

/** Shared metadata process and parser for direct and worker-thread analyses. */
export async function probeFileMetadata(
  executable: string,
  filePath: string,
  options: { signal?: AbortSignal; log?: (message: string) => void } = {},
): Promise<FileAnalysisResult> {
  const output = await new Promise<FFprobeOutput>((resolve, reject) => {
    const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath]
    const proc = spawnMediaProcess(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
      killSignal: 'SIGKILL',
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, FFPROBE_METADATA_TIMEOUT_MS)
    proc.stdout.on('data', data => { stdout += data.toString() })
    proc.stderr.on('data', data => { stderr += data.toString() })
    proc.on('error', error => {
      clearTimeout(timer)
      reject(new Error(`Failed to run FFprobe: ${error.message}`, { cause: error }))
    })
    proc.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`FFprobe timed out after ${FFPROBE_METADATA_TIMEOUT_MS / 1000} seconds`))
      } else if (code === 0 && stdout) {
        try {
          resolve(JSON.parse(stdout) as FFprobeOutput)
        } catch (error) {
          reject(new Error(`Failed to parse FFprobe output: ${error}`, { cause: error }))
        }
      } else {
        reject(new Error(stderr || `FFprobe exited with ${code === null ? `signal ${signal}` : `code ${code}`}`))
      }
    })
  })
  return parseFFprobeOutput(filePath, output, options.log)
}
