import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import path from 'node:path'

/** FFmpeg may overwrite its own scratch file, but not an existing path. */
export async function reserveTranscodeOutput(directory: string, extension: string): Promise<string> {
  const output = path.join(directory, `.totality_tmp_${randomUUID()}${extension}`)
  const handle = await open(output, 'wx')
  await handle.close()
  return output
}
