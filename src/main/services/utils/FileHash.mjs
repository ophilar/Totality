import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** Hash exact file bytes with bounded memory and optional cancellation. */
export async function sha256File(filePath, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk)
  return hash.digest('hex')
}
