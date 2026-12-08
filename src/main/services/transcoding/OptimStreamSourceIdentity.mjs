import { createHash } from 'node:crypto'
import path from 'node:path'

export function optimStreamSourceIdentity(sourcePath, fileStat) {
  if (!fileStat?.isFile?.()) throw new Error('OptimStream source identity requires a regular file')
  const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
  const identity = [path.resolve(sourcePath).toLowerCase(), ...fields.map(field => String(fileStat[field]))]
  return { sha256: createHash('sha256').update(JSON.stringify(identity)).digest('hex'), bytes: String(fileStat.size) }
}
