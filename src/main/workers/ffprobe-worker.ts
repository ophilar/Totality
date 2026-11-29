/**
 * FFprobe Worker Thread
 *
 * Runs FFprobe analysis in a separate thread to enable parallel processing.
 * Receives file paths, executes FFprobe, and returns parsed results.
 */

import { parentPort, workerData } from 'worker_threads'
import { spawn } from 'child_process'
import { parseFFprobeOutput, type FFprobeOutput } from '../services/utils/ffprobeParser'
import type { FileAnalysisResult } from '../services/MediaFileAnalyzer'

interface WorkerTask {
  taskId: string
  filePath: string
}

interface WorkerResult {
  taskId: string
  result: FileAnalysisResult
}

// Get FFprobe path from worker data
const ffprobePath: string = workerData?.ffprobePath || 'ffprobe'

/**
 * Run FFprobe on a file and return raw JSON output
 */
function runFFprobe(filePath: string): Promise<FFprobeOutput> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]

    const proc = spawn(ffprobePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let killed = false

    // Explicit timeout to kill hung FFprobe processes (spawn timeout is unreliable)
    const killTimer = setTimeout(() => {
      killed = true
      proc.kill('SIGKILL')
    }, 60000)

    proc.stdout.on('data', (data) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data) => {
      stderr += data.toString()
    })

    proc.on('close', (code) => {
      clearTimeout(killTimer)
      if (killed) {
        reject(new Error('FFprobe timed out after 60 seconds'))
        return
      }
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
      clearTimeout(killTimer)
      reject(new Error(`Failed to run FFprobe: ${error.message}`))
    })
  })
}

/**
 * Analyze a single file
 */
async function analyzeFile(filePath: string): Promise<FileAnalysisResult> {
  try {
    const output = await runFFprobe(filePath)
    return parseFFprobeOutput(filePath, output)
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      filePath,
      audioTracks: [],
      subtitleTracks: [],
    }
  }
}

// Handle messages from main thread
if (parentPort) {
  parentPort.on('message', async (task: WorkerTask) => {
    const result = await analyzeFile(task.filePath)
    const response: WorkerResult = {
      taskId: task.taskId,
      result,
    }
    parentPort!.postMessage(response)
  })
}
