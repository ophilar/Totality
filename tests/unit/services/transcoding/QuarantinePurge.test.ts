import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { getTranscodingService } from '../../../../src/main/services/TranscodingService'
import { getDatabase } from '../../../../src/main/database/getDatabase'

vi.mock('../../../../src/main/database/getDatabase')
vi.mock('../../../../src/main/services/LoggingService', () => ({
  getLoggingService: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
const getTasks = vi.hoisted(() => vi.fn(() => []))
vi.mock('../../../../src/main/services/TaskQueueService', () => ({
  getTaskQueueService: () => ({ getTasks }),
}))
vi.mock('../../../../src/main/services/SourceManager', () => ({
  getSourceManager: () => ({ withExclusiveSourceOperation: async (_sourceId: string, run: () => Promise<unknown>) => run() }),
}))

describe('Quarantine purge', () => {
  let root: string
  let current: string
  let backup: string
  let item: { id: number; title: string; file_path: string; source_id: string; library_id: string; series_identity_key: string }
  let job: { mediaItemId: number; status: string; quarantinePath: string; sourceSize: number; sourceSha256: string; outputAnalysis: string }
  let journals: Record<string, string>
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const service = () => getTranscodingService()
  const list = () => service().listShowQuarantine('Show', 'source', 'show', 'library')
  const purge = async (confirmed?: Awaited<ReturnType<typeof list>>) => service().purgeShowQuarantine('Show', 'source', 'show', 'library', confirmed ?? await list())
  beforeEach(async () => {
    getTasks.mockReturnValue([])
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'totality-quarantine-'))
    current = path.join(root, 'Episode.mkv')
    backup = path.join(root, 'Episode.quarantine-123.mkv')
    await fs.writeFile(current, 'replacement')
    await fs.writeFile(backup, 'original')
    item = { id: 7, title: 'Episode', file_path: current, source_id: 'source', library_id: 'library', series_identity_key: 'show' }
    job = { mediaItemId: 7, status: 'promoted', quarantinePath: backup, sourceSize: 8, sourceSha256: digest('original'), outputAnalysis: JSON.stringify({ success: true, filePath: current, sourceFingerprint: { size: 11, sha256: digest('replacement') } }) }
    journals = {}
    vi.mocked(getDatabase).mockReturnValue({
      tvShows: { getEpisodes: vi.fn(async () => [item]) },
      mediaRemuxJobs: { getQuarantines: vi.fn(async () => [job]) },
      getSettingsByPrefix: vi.fn(async () => journals),
      getMediaItem: vi.fn(() => item),
      getMediaSource: vi.fn(async () => ({ connection_config: JSON.stringify({ folderPath: root }) })),
    } as unknown as ReturnType<typeof getDatabase>)
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  it('deletes only a verified original whose replacement still matches the promoted job', async () => {
    await expect(purge()).resolves.toEqual({ purged: 1 })
    await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(current, 'utf8')).resolves.toBe('replacement')
  })
  it('preserves an original when the current replacement has changed', async () => {
    await fs.writeFile(current, 'replacemenz')
    await expect(purge()).rejects.toThrow('current replacement differs')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
  })
  it('preserves a modified original and refuses an unpromoted job', async () => {
    await fs.writeFile(backup, 'modified')
    await expect(purge()).rejects.toThrow('backup differs')
    await fs.writeFile(backup, 'original')
    job.status = 'verified'
    await expect(purge()).rejects.toThrow('no unique promoted')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
  })
  it('preserves backups referenced by an unresolved journal, including path aliases', async () => {
    journals['transcoding.activation.7'] = JSON.stringify({ mediaItemId: 7, jobId: 1, phase: 'output_activated', mode: 'quarantine-replace',
      inputPath: current, targetPath: current, tempPath: path.join(root, 'temporary.mkv'),
      quarantinePath: path.join(root, 'unused', '..', path.basename(backup)),
      outputStats: { success: true, filePath: current, sourceFingerprint: { size: 11, sha256: digest('replacement') } } })
    await expect(purge()).rejects.toThrow('unresolved activation journal')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
  })
  it('rejects a stale confirmation before deleting any original', async () => {
    const confirmed = await list()
    const additional = path.join(root, 'Episode.quarantine-456.mkv')
    await fs.writeFile(additional, 'another original')
    await expect(purge(confirmed)).rejects.toThrow('backup selection changed')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(additional, 'utf8')).resolves.toBe('another original')
  })
  it('rejects an empty or modified confirmation', async () => {
    const confirmed = await list()
    await expect(purge([])).rejects.toThrow('backup selection changed')
    await expect(purge(confirmed.map(file => ({ ...file, size: file.size + 1 })))).rejects.toThrow('backup selection changed')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
  })
  it('rejects ownership attributed to a different media item', async () => {
    job.mediaItemId = 8
    await expect(purge()).rejects.toThrow('no unique promoted')
    await expect(fs.readFile(backup, 'utf8')).resolves.toBe('original')
  })
})
