import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { optimStreamDataDirectory } from './OptimStreamDataDirectory.mjs'

export const ENCODER_CAPABILITY_SNAPSHOT_KEY = 'transcoding.capabilities.snapshot.v2'

export function standaloneTotalityDataDirectory(): string {
  const directory = process.env.TOTALITY_USER_DATA_DIR
  if (directory) {
    if (!path.isAbsolute(directory)) throw new Error('TOTALITY_USER_DATA_DIR must be an absolute path')
    return directory
  }
  return canonicalTotalityDataDirectory()
}

/** Durable knowledge is independent of execution-profile overrides. */
export function canonicalTotalityDataDirectory(): string {
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'totality')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'totality')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'totality')
}

/** One disposable, atomic snapshot file per Totality profile, usable without SQLite. */
export function createEncoderCapabilitySnapshotStore(directory: string) {
  return createAtomicProfileFile(optimStreamDataDirectory(directory), ENCODER_CAPABILITY_SNAPSHOT_KEY)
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
