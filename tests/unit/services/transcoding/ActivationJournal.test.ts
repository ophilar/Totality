import { describe, expect, it } from 'vitest'
import { resolveActivationJob, parsePublicationJournal, publicationJournalKey, type ActivationJournal } from '@main/services/transcoding/ActivationJournal'
import type { MediaRemuxJob } from '@main/database/repositories/MediaRemuxJobRepository'

const output = { success: true, filePath: '/media/temporary.mkv', audioTracks: [], subtitleTracks: [], sourceFingerprint: { size: 10, mtimeMs: 1, sha256: 'a'.repeat(64) } }
const journal: ActivationJournal = { mediaItemId: 1, jobId: 2, phase: 'prepared', inputPath: '/media/movie.mkv', tempPath: output.filePath, targetPath: '/media/movie.mkv', quarantinePath: '/media/quarantine.mkv', mode: 'quarantine-replace', outputStats: { ...output, filePath: '/media/movie.mkv' } }
const job: MediaRemuxJob = {
  id: 2, mediaItemId: 1, operationKind: 'transcode', status: 'verified', sourcePath: journal.inputPath, sourceSize: 20, sourceMtimeMs: 1,
  sourceSha256: 'b'.repeat(64), decisionSnapshot: '{}', streamSignatures: '{}', quarantinePath: null, error: null, predictedOutputBytes: 10, actualOutputBytes: 10,
  bytesSaved: null, sourceDurationMs: 100, outputDurationMs: 100, encoderProfile: null, sourceAnalysis: null, outputAnalysis: JSON.stringify(output), createdAt: '', updatedAt: '',
}

describe('activation journal identity', () => {
  it('validates persisted path roles and output evidence before recovery', () => {
    const key = publicationJournalKey(journal.mediaItemId)
    expect(parsePublicationJournal(key, JSON.stringify(journal))).toEqual(journal)
    for (const invalid of [
      { ...journal, tempPath: journal.quarantinePath },
      { ...journal, quarantinePath: journal.inputPath },
      { ...journal, outputStats: { ...journal.outputStats, filePath: '/media/other.mkv' } },
      { ...journal, outputStats: { ...journal.outputStats, sourceFingerprint: undefined } },
      { ...journal, phase: 'invalid' },
      { ...journal, inputPath: 'relative.mkv' },
    ]) expect(() => parsePublicationJournal(key, JSON.stringify(invalid))).toThrow('Invalid transcoding publication journal')
    expect(() => parsePublicationJournal(publicationJournalKey(9), JSON.stringify(journal))).toThrow('Invalid transcoding publication journal')
  })
  it('selects the exact job rather than the latest updated job', () => {
    expect(resolveActivationJob(journal, [job, { ...job, id: 3 }]).id).toBe(2)
    expect(() => resolveActivationJob(journal, [{ ...job, id: 3 }])).toThrow('found 0')
  })
  it('requires matching recorded output bytes and quarantine identity', () => {
    expect(() => resolveActivationJob(journal, [{ ...job, actualOutputBytes: 11 }])).toThrow('found 0')
    expect(() => resolveActivationJob(journal, [{ ...job, quarantinePath: '/media/unrelated.mkv' }])).toThrow('found 0')
    expect(() => resolveActivationJob({ ...journal, phase: 'source_quarantined' }, [job])).toThrow('found 0')
    expect(resolveActivationJob({ ...journal, phase: 'source_quarantined' }, [{ ...job, quarantinePath: journal.quarantinePath }]).id).toBe(2)
  })
  it('recovers an existing pre-ID journal only with unambiguous matching evidence', () => {
    const existing = { ...journal, jobId: undefined }
    expect(resolveActivationJob(existing, [job]).id).toBe(2)
    expect(() => resolveActivationJob(existing, [job, { ...job, id: 3 }])).toThrow('found 2')
  })
  it('resumes a rollback before and after recording the exact failed job', () => {
    const rollback = { ...journal, phase: 'rolling_back' as const }
    const failed = { ...job, status: 'failed' as const }
    expect(resolveActivationJob(rollback, [job]).id).toBe(2)
    expect(resolveActivationJob(rollback, [failed]).id).toBe(2)
    expect(() => resolveActivationJob(journal, [failed])).toThrow('found 0')
    expect(() => resolveActivationJob({ ...rollback, jobId: undefined }, [failed])).toThrow('found 0')
    expect(() => resolveActivationJob(rollback, [{ ...failed, quarantinePath: journal.quarantinePath }])).toThrow('found 0')
    expect(() => resolveActivationJob(rollback, [{ ...failed, id: 3 }])).toThrow('found 0')
  })
  it('accepts an already promoted job only with matching published output', () => {
    const promoted = { ...job, status: 'promoted' as const, quarantinePath: journal.quarantinePath, outputAnalysis: JSON.stringify(journal.outputStats) }
    expect(resolveActivationJob({ ...journal, phase: 'output_activated' }, [promoted]).id).toBe(2)
    expect(() => resolveActivationJob({ ...journal, phase: 'output_activated' }, [{ ...promoted, outputAnalysis: JSON.stringify(output) }])).toThrow('found 0')
  })
})
