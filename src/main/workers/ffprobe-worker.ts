/**
 * FFprobe Worker Thread
 *
 * Runs FFprobe analysis in a separate thread to enable parallel processing.
 * Receives file paths, executes FFprobe, and returns parsed results.
 */

import { parentPort, workerData } from 'worker_threads'
import { probeFileMetadata } from '../services/utils/ffprobeMetadataRunner'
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
 * Analyze a single file
 */
async function analyzeFile(filePath: string): Promise<FileAnalysisResult> {
  try {
    return await probeFileMetadata(ffprobePath, filePath)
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
