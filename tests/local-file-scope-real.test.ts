import { expect, test } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFolderProvider } from '../src/main/providers/local/LocalFolderProvider'
import { MediaPathAuthorization } from '../src/main/services/MediaPathAuthorization'

// This tests source inventory/path authorization before decode, not video validity.
test('an exclusive local video source tests exactly one file and never admits a sibling', async () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'totality-exclusive-file-')))
  try {
    const selected = join(directory, 'selected.mkv')
    const sibling = join(directory, 'sibling.mkv')
    writeFileSync(selected, 'path authorization fixture')
    writeFileSync(sibling, 'path authorization fixture')
    const config = { folderPath: directory, singleFilePath: selected, mediaType: 'movies' as const }
    const source = { source_type: 'local', connection_config: JSON.stringify(config) }
    const provider = new LocalFolderProvider({ sourceType: 'local', displayName: 'One video', connectionConfig: config })
    expect(MediaPathAuthorization.extractRootsFromSource(source)).toEqual([selected])
    expect(MediaPathAuthorization.assertMediaAuthorized({ file_path: selected }, source)).toBe(true)
    expect(() => MediaPathAuthorization.assertMediaAuthorized({ file_path: sibling }, source)).toThrow('exclusive registered file scope')
    expect(MediaPathAuthorization.matchesSingleLocalFile(sibling, selected)).toBe(false)
    expect(await provider.testConnection()).toMatchObject({ success: true, serverVersion: 'Local File', serverName: expect.stringContaining('(1 media file)') })
    expect(await provider.getLibraries()).toEqual([{ id: 'movies', name: expect.any(String), type: 'movie' }])
    await expect(provider.scanLibrary('movies', { targetFiles: [sibling] })).rejects.toThrow('exclusive registered file scope')
    await expect(provider.scanLibrary('tvshows', { targetFiles: [selected] })).rejects.toThrow('exclusive file source')
    await expect(provider.scanLibrary('movies', { targetFiles: [] })).rejects.toThrow('exclusive registered file scope')
    // A missing selected file is an explicit failure, never an inventory of its still-existing parent.
    unlinkSync(selected)
    expect(await provider.testConnection()).toMatchObject({ success: false })
    await expect(provider.scanLibrary('movies')).rejects.toThrow()
    await expect(provider.scanLibrary('movies', { targetFiles: [selected] })).rejects.toThrow()
    expect(MediaPathAuthorization.matchesSingleLocalFile(selected, selected)).toBe(true) // watcher unlink matches lexically
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a malformed exclusive file configuration cannot become a folder scan', () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'totality-exclusive-invalid-')))
  try {
    const selected = join(directory, 'video.mkv')
    expect(() => MediaPathAuthorization.singleLocalFile({ folderPath: directory, singleFilePath: '', mediaType: 'movies' })).toThrow('Invalid exclusive')
    expect(() => MediaPathAuthorization.singleLocalFile({ folderPath: directory, singleFilePath: selected, mediaType: 'mixed' })).toThrow('Invalid exclusive')
    expect(() => MediaPathAuthorization.singleLocalFile({ folderPath: join(directory, 'other'), singleFilePath: selected, mediaType: 'movies' })).toThrow('selected file parent')
    expect(MediaPathAuthorization.singleLocalFile({ folderPath: directory, mediaType: 'movies' })).toBeUndefined()
    const scope = { folderPath: directory, singleFilePath: selected, mediaType: 'movies' }
    expect(() => MediaPathAuthorization.assertSingleLocalFileScopeUnchanged(scope, { ...scope, name: 'New label' })).not.toThrow()
    expect(() => MediaPathAuthorization.assertSingleLocalFileScopeUnchanged(scope, { folderPath: directory, mediaType: 'movies' })).toThrow('Exclusive source identity cannot change')
    expect(() => MediaPathAuthorization.assertSingleLocalFileScopeUnchanged(scope, { ...scope, singleFilePath: join(directory, 'sibling.mkv') })).toThrow('Exclusive source identity cannot change')
    expect(() => MediaPathAuthorization.assertSingleLocalFileScopeUnchanged(scope, { ...scope, mediaType: 'tvshows' })).toThrow('Exclusive source identity cannot change')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
