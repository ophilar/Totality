import path from 'node:path'

/** One optional OS-owned storage location, independent of the whole Totality profile. */
let applicationDirectory
export function configureOptimStreamDataDirectory(directory) { applicationDirectory=directory }
export function configuredOptimStreamDataDirectory() {
  const value = applicationDirectory ?? process.env.TOTALITY_OPTIMSTREAM_DATA_DIR
  if (!value) return undefined
  if (!path.isAbsolute(value) || /^[/\\\\]{2}/.test(value) || path.resolve(value) === path.parse(path.resolve(value)).root)
    throw new Error('TOTALITY_OPTIMSTREAM_DATA_DIR must be an absolute local directory, not a volume root')
  return path.resolve(value)
}

export function optimStreamDataDirectory(defaultDirectory) {
  return configuredOptimStreamDataDirectory() ?? defaultDirectory
}
