import { runOptimStreamMediaProcess } from '../transcoding/OptimStreamMediaProcess'
import { StreamByteAccumulator } from '../transcoding/StreamByteAccounting'

/** Stream packet rows without buffering the movie's packet list. */
export async function scanFFprobePacketMetrics(executable: string, filePath: string, options: {
  videoStreamIndex?: number | 'first'
  signal?: AbortSignal
  inputArgs?: readonly string[]
} = {}): Promise<ReturnType<StreamByteAccumulator['finishWithBitrate']>> {
  const { videoStreamIndex, signal } = options
  signal?.throwIfAborted()
  const args = ['-v', 'error', ...options.inputArgs ?? [],
    ...(videoStreamIndex === 'first' ? ['-select_streams', 'v:0'] : []),
    '-show_entries', 'packet=stream_index,size,pts,duration,duration_time:packet_side_data=',
    '-of', 'compact=p=1:nk=0', filePath]
  const accumulator = new StreamByteAccumulator(videoStreamIndex)
  const { stderr } = await runOptimStreamMediaProcess(executable, args, signal, undefined, { onStdout: chunk => accumulator.write(chunk.toString()) })
  if (stderr.trim()) throw new Error(stderr.trim())
  return accumulator.finishWithBitrate()
}
