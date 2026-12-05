import { createHash, randomUUID } from 'node:crypto'
import type { OptimizationVideoCodec } from './OptimizationCodecPolicy'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const ENCODER_CAPABILITY_SNAPSHOT_KEY = 'transcoding.capabilities.snapshot.v2'

export function standaloneTotalityDataDirectory(): string {
  const directory = process.env.TOTALITY_USER_DATA_DIR
  if (directory) {
    if (!path.isAbsolute(directory)) throw new Error('TOTALITY_USER_DATA_DIR must be an absolute path')
    return directory
  }
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'totality')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'totality')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'totality')
}

/** One disposable, atomic snapshot file per Totality profile, usable without SQLite. */
export function createEncoderCapabilitySnapshotStore(directory: string) {
  return createAtomicProfileFile(directory, ENCODER_CAPABILITY_SNAPSHOT_KEY)
}

function createAtomicProfileFile(directory: string, key: string) {
  const file = path.join(directory, key + '.json')
  return {
    async read(): Promise<string | undefined> {
      try {
        return await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    },
    async write(snapshot: string): Promise<void> {
      await mkdir(directory, { recursive: true })
      const temp = path.join(directory, '.' + path.basename(file) + '-' + randomUUID())
      try {
        await writeFile(temp, snapshot, { flag: 'wx', mode: 0o600 })
        await rename(temp, file)
      } finally {
        await rm(temp, { force: true })
      }
    },
  }
}

// Derived settings only: no per-title measurements or scores. Bump the file
// schema when serialization changes; callers supply the capability/policy key.
export function createEncoderSearchCatalogueStore(directory: string) {
  const checksum = (payload: string) => createHash('sha256').update(payload).digest('hex')
  return {
    async getOrBuild<T>(codec: OptimizationVideoCodec, key: string, build: () => T[]) {
      const store = createAtomicProfileFile(directory, 'transcoding.search-catalogue.v1.' + codec)
      const identity = checksum(key)
      let readFailed = false
      try {
        const input = await store.read()
        if (input !== undefined) {
          const saved = JSON.parse(input)
          if (saved.identity === identity && typeof saved.payload === 'string' && saved.digest === checksum(saved.payload)) {
            const points = JSON.parse(saved.payload)
            if (Array.isArray(points)) return { points: points as T[], cache: 'hit' as const }
          }
        }
      } catch {
        readFailed = true
      }

      const points = build()
      const payload = JSON.stringify(points)
      try {
        await store.write(JSON.stringify({ identity, payload, digest: checksum(payload) }))
      } catch {
        return { points, cache: 'write-failed' as const }
      }
      return { points, cache: readFailed ? 'recovered' as const : 'built' as const }
    },
  }
}
