import { spawn } from 'node:child_process'
import { StreamByteAccumulator } from '../transcoding/StreamByteAccounting'

/** Stream packet rows without buffering the movie's packet list. */
export async function scanFFprobePacketMetrics(executable: string, filePath: string, options: {
  videoStreamIndex?: number | 'first'
  signal?: AbortSignal
  inputArgs?: readonly string[]
  suppressWarnings?: boolean
} = {}): Promise<ReturnType<StreamByteAccumulator['finishWithBitrate']>> {
  const { videoStreamIndex, signal } = options
  signal?.throwIfAborted()
  const args = ['-v', 'error', ...options.inputArgs ?? [],
    ...(videoStreamIndex === 'first' ? ['-select_streams', 'v:0'] : []),
    '-show_entries', 'packet=stream_index,size,pts,duration,duration_time:packet_side_data=',
    '-of', 'compact=p=1:nk=0', filePath]
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], signal, windowsHide: true })
    const accumulator = new StreamByteAccumulator(videoStreamIndex)
    let stderr = ''
    let outputError: unknown
    proc.stdout.on('data', (data: Buffer) => {
      if (outputError) return
      try {
        accumulator.write(data.toString())
      } catch (error) {
        outputError = error
        proc.kill()
      }
    })
    proc.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8192) })
    proc.on('error', reject)
    proc.on('close', (code, exitSignal) => {
      try {
        signal?.throwIfAborted()
        if (outputError) throw outputError
        if (code !== 0 || (stderr && !options.suppressWarnings)) throw new Error(stderr || `FFprobe packet analysis exited with ${code ?? exitSignal}`)
        resolve(accumulator.finishWithBitrate())
      } catch (error) {
        reject(error)
      }
    })
  })
}
