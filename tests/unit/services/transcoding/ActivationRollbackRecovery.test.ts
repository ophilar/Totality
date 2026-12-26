import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { TranscodingService } from '@main/services/TranscodingService'
import { MediaPublicationService } from '@main/services/transcoding/MediaPublicationService'
import { getDatabase } from '@main/database/getDatabase'
import { getQualityAnalyzer } from '@main/services/QualityAnalyzer'
import type { ActivationJournal, SiblingCopyJournal } from '@main/services/transcoding/ActivationJournal'
import type { MediaRemuxJob } from '@main/database/repositories/MediaRemuxJobRepository'

vi.mock('@main/services/StatsCacheService', () => ({
  getStatsCacheService: () => ({ invalidate: vi.fn() }),
}))

vi.mock('@main/database/getDatabase')
vi.mock('@main/services/QualityAnalyzer', () => ({
  getQualityAnalyzer: vi.fn(() => ({
    loadThresholdsFromDatabase: vi.fn(async () => undefined),
    analyzeMediaItem: vi.fn(async () => ({ media_item_id: 7, tier_score: 85 })),
  })),
}))
vi.mock('@main/services/LoggingService', () => ({
  getLoggingService: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@main/services/MediaFileAnalyzer', () => ({
  getMediaFileAnalyzer: () => ({ isFFmpegAvailable: async () => true }),
}))

describe('Activation rollback recovery', () => {
  let root: string
  let journal: ActivationJournal
  let job: MediaRemuxJob
  let settings: Record<string, string>
  let failDelete: boolean
  const key = 'transcoding.activation.7'
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const recover = () => new TranscodingService().checkAvailability()
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'totality-rollback-'))
    const inputPath = path.join(root, 'movie.mkv')
    const tempPath = path.join(root, 'temp.mkv')
    const quarantinePath = path.join(root, 'original.mkv')
    const output = { success: true, filePath: tempPath, audioTracks: [], subtitleTracks: [], sourceFingerprint: { size: 6, mtimeMs: 1, sha256: digest('output') } }
    journal = { mediaItemId: 7, jobId: 42, phase: 'rolling_back', rollbackReason: 'Interrupted rollback', inputPath, tempPath, quarantinePath, targetPath: inputPath, mode: 'replace', outputStats: { ...output, filePath: inputPath } }
    job = { id: 42, mediaItemId: 7, operationKind: 'transcode', status: 'verified', sourcePath: inputPath, sourceSize: 8, sourceMtimeMs: 1, sourceSha256: digest('original'), decisionSnapshot: '{}', streamSignatures: '{}', quarantinePath, error: null, predictedOutputBytes: 6, actualOutputBytes: 6, bytesSaved: null, sourceDurationMs: 100, outputDurationMs: 100, encoderProfile: null, sourceAnalysis: null, outputAnalysis: JSON.stringify(output), createdAt: '', updatedAt: '' }
    settings = { [key]: JSON.stringify(journal) }
    failDelete = false
    vi.mocked(getDatabase).mockReturnValue({
      isInitialized: true,
      media: { updatePathAndStats: vi.fn(async () => undefined) },
      getMediaItem: vi.fn(() => ({ id: 7, file_path: inputPath })),
      getSettingsByPrefix: vi.fn(async () => ({ ...settings })),
      setSetting: vi.fn(async (name: string, value: string) => { settings[name] = value }),
      deleteSetting: vi.fn(async (name: string) => { if (failDelete) throw new Error('Injected journal deletion failure'); delete settings[name] }),
      mediaRemuxJobs: {
        getActivationCandidates: vi.fn(async () => [job]),
        update: vi.fn(async (_id: number, changes: Partial<MediaRemuxJob>) => { Object.assign(job, changes) }),
      },
    } as unknown as ReturnType<typeof getDatabase>)
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  it('restores an original from quarantine and removes only the verified temporary output', async () => {
    await fs.writeFile(journal.quarantinePath, 'original')
    await fs.writeFile(journal.tempPath, 'output')
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(journal.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.lstat(journal.quarantinePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat(journal.tempPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(job.status).toBe('failed')
    expect(settings[key]).toBeUndefined()
  })
  it('resumes after interruption between hard-link creation and quarantine unlink', async () => {
    await fs.writeFile(journal.quarantinePath, 'original')
    await fs.link(journal.quarantinePath, journal.inputPath)
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(journal.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.lstat(journal.quarantinePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('replays after failed job persistence and before journal deletion', async () => {
    await fs.writeFile(journal.inputPath, 'original')
    failDelete = true
    await expect(recover()).rejects.toThrow('Injected journal deletion failure')
    expect(job.status).toBe('failed')
    expect(job.quarantinePath).toBeNull()
    expect(settings[key]).toBeDefined()
    failDelete = false
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(settings[key]).toBeUndefined()
    await expect(fs.readFile(journal.inputPath, 'utf8')).resolves.toBe('original')
  })
  it('preserves distinct files even when their contents match', async () => {
    await fs.writeFile(journal.inputPath, 'original')
    await fs.writeFile(journal.quarantinePath, 'original')
    await expect(recover()).rejects.toThrow('distinct files')
    await expect(fs.readFile(journal.quarantinePath, 'utf8')).resolves.toBe('original')
    expect(settings[key]).toBeDefined()
  })
  it('persists forward intent before removing a replacement original and resumes after journal deletion fails', async () => {
    journal.phase = 'prepared'
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.quarantinePath, 'original')
    await fs.writeFile(journal.tempPath, 'output')
    failDelete = true
    await expect(recover()).rejects.toThrow('Injected journal deletion failure')
    expect(JSON.parse(settings[key]).phase).toBe('output_activated')
    expect(job.status).toBe('promoted')
    await expect(fs.readFile(journal.targetPath, 'utf8')).resolves.toBe('output')
    await expect(fs.lstat(journal.quarantinePath)).rejects.toMatchObject({ code: 'ENOENT' })
    failDelete = false
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(settings[key]).toBeUndefined()
    await expect(fs.readFile(journal.targetPath, 'utf8')).resolves.toBe('output')
  })
  it('retains the original after forward recovery in quarantine-replace mode', async () => {
    journal.phase = 'source_quarantined'
    journal.mode = 'quarantine-replace'
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.quarantinePath, 'original')
    await fs.writeFile(journal.tempPath, 'output')
    await fs.link(journal.tempPath, journal.targetPath)
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(journal.quarantinePath, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(journal.targetPath, 'utf8')).resolves.toBe('output')
    await expect(fs.lstat(journal.tempPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(job.status).toBe('promoted')
    expect(settings[key]).toBeUndefined()
  })
  const prepareCopy = (): SiblingCopyJournal => {
    const copy: SiblingCopyJournal = { mediaItemId: journal.mediaItemId, jobId: job.id, phase: 'prepared', mode: 'copy', inputPath: journal.inputPath,
      tempPath: journal.tempPath, stagingPath: path.join(root, '.totality_copy_12345678-1234-1234-1234-123456789abc'),
      targetPath: path.join(root, 'movie - Transcoded.mkv'), quarantinePath: null, outputStats: journal.outputStats }
    copy.outputStats = { ...copy.outputStats, filePath: copy.targetPath }
    job.quarantinePath = null
    settings[key] = JSON.stringify(copy)
    return copy
  }
  it('recovers a sibling copy without modifying the original or media database path', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    failDelete = true
    await expect(recover()).rejects.toThrow('Injected journal deletion failure')
    expect(JSON.parse(settings[key]).phase).toBe('output_activated')
    expect(job.status).toBe('promoted')
    await expect(fs.readFile(copy.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(copy.targetPath, 'utf8')).resolves.toBe('output')
    expect(getDatabase().media.updatePathAndStats).not.toHaveBeenCalled()
    failDelete = false
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(settings[key]).toBeUndefined()
  })
  it('blocks sibling publication when the source changes during staging and preserves exact recovery', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    let replaced = false
    const publisher = new MediaPublicationService(async file => {
      const bytes = await fs.readFile(file, 'utf8')
      if (file === copy.stagingPath && !replaced) {
        replaced = true
        await fs.writeFile(copy.inputPath, 'modified')
      }
      return digest(bytes)
    }, () => {})
    await expect(publisher.finishSiblingCopy(copy, job)).rejects.toThrow('Original source changed before sibling-copy publication')
    expect(replaced).toBe(true)
    await expect(fs.readFile(copy.inputPath, 'utf8')).resolves.toBe('modified')
    await expect(fs.readFile(copy.stagingPath, 'utf8')).resolves.toBe('output')
    await expect(fs.readFile(copy.tempPath, 'utf8')).resolves.toBe('output')
    await expect(fs.lstat(copy.targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(JSON.parse(settings[key]).phase).toBe('copy_staged')
    expect(job.status).toBe('verified')
    await fs.writeFile(copy.inputPath, 'original')
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(copy.targetPath, 'utf8')).resolves.toBe('output')
    expect(settings[key]).toBeUndefined()
  })

  it('preserves multiple originals across lost scratch storage, then resumes exact publications', async () => {
    const first = prepareCopy()
    const scratch = path.join(root, 'scratch')
    const disconnectedScratch = path.join(root, 'disconnected-scratch')
    const secondDirectory = path.join(root, 'second-source')
    await Promise.all([fs.mkdir(scratch), fs.mkdir(secondDirectory)])
    first.tempPath = path.join(scratch, 'first.mkv')
    job.outputAnalysis = JSON.stringify({ ...first.outputStats, filePath: first.tempPath })
    settings[key] = JSON.stringify(first)

    const secondInput = path.join(secondDirectory, 'movie.mkv')
    const secondTarget = path.join(secondDirectory, 'movie - Transcoded.mkv')
    const secondTemp = path.join(scratch, 'second.mkv')
    const secondOutput = { ...first.outputStats, filePath: secondTarget,
      sourceFingerprint: { size: 6, mtimeMs: 2, sha256: digest('second') } }
    const second: SiblingCopyJournal = { ...first, mediaItemId: 8, jobId: 43, inputPath: secondInput,
      tempPath: secondTemp, stagingPath: path.join(secondDirectory, path.basename(first.stagingPath)),
      targetPath: secondTarget, outputStats: secondOutput }
    const secondJob: MediaRemuxJob = { ...job, id: 43, mediaItemId: 8, sourcePath: secondInput,
      sourceSha256: digest('original2'), sourceSize: 9,
      outputAnalysis: JSON.stringify({ ...secondOutput, filePath: secondTemp }) }
    const secondKey = 'transcoding.activation.8'
    settings[secondKey] = JSON.stringify(second)
    const jobs = getDatabase().mediaRemuxJobs
    vi.mocked(jobs.getActivationCandidates).mockImplementation(async id => [id === 7 ? job : secondJob])
    vi.mocked(jobs.update).mockImplementation(async (id, changes) => { Object.assign(id === 42 ? job : secondJob, changes) })

    await Promise.all([
      fs.writeFile(first.inputPath, 'original'), fs.writeFile(second.inputPath, 'original2'),
      fs.writeFile(first.tempPath, 'output'), fs.writeFile(second.tempPath, 'second'),
      // An earlier copy stopped mid-write on the destination volume.
      fs.writeFile(second.stagingPath, 'sec'),
    ])
    await fs.rename(scratch, disconnectedScratch)
    await expect(recover()).rejects.toThrow('conflicting or missing files')
    for (const entry of [first, second]) {
      await expect(fs.lstat(entry.targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(fs.readFile(first.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(second.inputPath, 'utf8')).resolves.toBe('original2')
    expect(Object.keys(settings)).toEqual([key, secondKey])
    expect(jobs.update).not.toHaveBeenCalled()

    // Fresh service initialization uses durable evidence, not prior process state.
    await fs.rename(disconnectedScratch, scratch)
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(first.targetPath, 'utf8')).resolves.toBe('output')
    await expect(fs.readFile(second.targetPath, 'utf8')).resolves.toBe('second')
    await expect(fs.readFile(first.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(second.inputPath, 'utf8')).resolves.toBe('original2')
    expect(job.status).toBe('promoted')
    expect(secondJob.status).toBe('promoted')
    expect(settings).toEqual({})
    expect(getDatabase().media.updatePathAndStats).not.toHaveBeenCalled()
  })

  it.each(['', 'out'])('restarts a proven interrupted staging prefix (%s)', async prefix => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    await fs.writeFile(copy.stagingPath, prefix)
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    await expect(fs.readFile(copy.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.readFile(copy.targetPath, 'utf8')).resolves.toBe('output')
    await expect(fs.lstat(copy.stagingPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(settings[key]).toBeUndefined()
  })
  it('preserves a shorter unrelated staging file', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    await fs.writeFile(copy.stagingPath, 'bad')
    await expect(recover()).rejects.toThrow('Activation output differs')
    await expect(fs.readFile(copy.stagingPath, 'utf8')).resolves.toBe('bad')
    await expect(fs.readFile(copy.tempPath, 'utf8')).resolves.toBe('output')
    expect(settings[key]).toBeDefined()
  })
  it('preserves a staging prefix with an additional hard link', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    await fs.writeFile(copy.stagingPath, 'out')
    const other = path.join(root, 'unrelated')
    await fs.link(copy.stagingPath, other)
    await expect(recover()).rejects.toThrow('Activation output differs')
    await expect(fs.readFile(other, 'utf8')).resolves.toBe('out')
    await expect(fs.readFile(copy.stagingPath, 'utf8')).resolves.toBe('out')
    expect(settings[key]).toBeDefined()
  })
  it('never publishes incomplete staging bytes', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    await fs.writeFile(copy.stagingPath, 'partial')
    await expect(recover()).rejects.toThrow('Activation output differs')
    await expect(fs.readFile(copy.tempPath, 'utf8')).resolves.toBe('output')
    await expect(fs.lstat(copy.targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(settings[key]).toBeDefined()
  })
  it('preserves an unrelated existing sibling destination', async () => {
    const copy = prepareCopy()
    await fs.writeFile(copy.inputPath, 'original')
    await fs.writeFile(copy.tempPath, 'output')
    await fs.writeFile(copy.targetPath, 'unrelated')
    await expect(recover()).rejects.toThrow('conflicting or missing files')
    await expect(fs.readFile(copy.targetPath, 'utf8')).resolves.toBe('unrelated')
    expect(settings[key]).toBeDefined()
  })
  it('reconciles an older promoted replacement with a stale prepared journal and removed original', async () => {
    journal.phase = 'prepared'
    job.status = 'promoted'
    job.outputAnalysis = JSON.stringify(journal.outputStats)
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.targetPath, 'output')
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(settings[key]).toBeUndefined()
    await expect(fs.readFile(journal.targetPath, 'utf8')).resolves.toBe('output')
    expect(getDatabase().media.updatePathAndStats).toHaveBeenCalledWith(7, journal.inputPath, journal.targetPath, expect.objectContaining({ filePath: journal.targetPath, fileSizeBytes: 6, fileAnalysisFingerprint: expect.objectContaining({ size: 6 }) }), expect.objectContaining({ media_item_id: 7, tier_score: 85 }))
  })
  it('does not promote or remove the original when scoring fails, and retries recovery', async () => {
    journal.phase = 'output_activated'
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.targetPath, 'output')
    await fs.writeFile(journal.quarantinePath, 'original')
    const analyzer = getQualityAnalyzer()
    vi.mocked(analyzer.analyzeMediaItem).mockRejectedValueOnce(new Error('score rejected'))
    vi.mocked(getQualityAnalyzer).mockReturnValueOnce(analyzer)
    await expect(recover()).rejects.toThrow('score rejected')
    expect(job.status).toBe('verified')
    expect(settings[key]).toBeDefined()
    await expect(fs.readFile(journal.quarantinePath, 'utf8')).resolves.toBe('original')
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(job.status).toBe('promoted')
    expect(settings[key]).toBeUndefined()
  })
  it('does not reactivate a source already restored by an older rollback', async () => {
    journal.phase = 'source_quarantined'
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.inputPath, 'original')
    await fs.writeFile(journal.tempPath, 'output')
    await expect(recover()).resolves.toEqual({ ffmpeg: true })
    expect(job.status).toBe('failed')
    expect(settings[key]).toBeUndefined()
    await expect(fs.readFile(journal.inputPath, 'utf8')).resolves.toBe('original')
    await expect(fs.lstat(journal.tempPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('refuses an older promoted job when the published output has changed', async () => {
    journal.phase = 'prepared'
    job.status = 'promoted'
    job.outputAnalysis = JSON.stringify(journal.outputStats)
    settings[key] = JSON.stringify(journal)
    await fs.writeFile(journal.targetPath, 'unsafe')
    await fs.writeFile(journal.quarantinePath, 'original')
    await expect(recover()).rejects.toThrow('Activation output differs')
    expect(settings[key]).toBeDefined()
    await expect(fs.readFile(journal.quarantinePath, 'utf8')).resolves.toBe('original')
  })
  it('preserves unexpected temporary bytes and the recovery journal', async () => {
    await fs.writeFile(journal.inputPath, 'original')
    await fs.writeFile(journal.tempPath, 'unsafe')
    await expect(recover()).rejects.toThrow('Activation output differs')
    await expect(fs.readFile(journal.tempPath, 'utf8')).resolves.toBe('unsafe')
    expect(settings[key]).toBeDefined()
  })
})
