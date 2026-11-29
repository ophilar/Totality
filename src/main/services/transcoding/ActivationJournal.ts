import path from 'node:path'
import type { MediaRemuxJob } from '../../database/repositories/MediaRemuxJobRepository'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'

export interface ActivationJournal {
  mediaItemId: number
  jobId?: number
  phase: 'prepared' | 'source_quarantined' | 'output_activated' | 'rolling_back'
  rollbackReason?: string
  inputPath: string
  tempPath: string
  targetPath: string
  quarantinePath: string
  mode: 'replace' | 'quarantine-replace'
  outputStats: FileAnalysisResult
}

export interface SiblingCopyJournal {
  mediaItemId: number
  jobId: number
  phase: 'prepared' | 'copy_staged' | 'output_activated'
  inputPath: string
  tempPath: string
  stagingPath: string
  targetPath: string
  quarantinePath: null
  mode: 'copy'
  outputStats: FileAnalysisResult
}

export type PublicationJournal = ActivationJournal | SiblingCopyJournal

export const PUBLICATION_JOURNAL_PREFIX = 'transcoding.activation.'
export const publicationJournalKey = (mediaItemId: number) => `${PUBLICATION_JOURNAL_PREFIX}${mediaItemId}`

/** Validate persisted identity and path roles before any recovery filesystem access. */
export function parsePublicationJournal(key: string, value: string): PublicationJournal {
  const journal = JSON.parse(value) as PublicationJournal
  const invalid = () => new Error(`Invalid transcoding publication journal: ${key}`)
  if (!journal || typeof journal !== 'object' || !Number.isSafeInteger(journal.mediaItemId) || journal.mediaItemId <= 0 ||
      key !== publicationJournalKey(journal.mediaItemId) ||
      (journal.jobId !== undefined && (!Number.isSafeInteger(journal.jobId) || journal.jobId <= 0)) ||
      ![journal.inputPath, journal.tempPath, journal.targetPath].every(file => typeof file === 'string' && path.isAbsolute(file)) ||
      !journal.outputStats || journal.outputStats.filePath !== journal.targetPath ||
      !journal.outputStats.success || !journal.outputStats.sourceFingerprint ||
      !Number.isSafeInteger(journal.outputStats.sourceFingerprint.size) || journal.outputStats.sourceFingerprint.size <= 0 ||
      !/^[a-f0-9]{64}$/.test(journal.outputStats.sourceFingerprint.sha256)) throw invalid()

  const directory = path.dirname(journal.inputPath)
  const samePath = (left: string, right: string) => path.relative(left, right) === ''
  const distinct = (paths: string[]) => paths.every((file, index) => paths.slice(0, index).every(previous => !samePath(previous, file)))
  if (journal.mode === 'copy') {
    const expectedTarget = path.join(directory, `${path.basename(journal.inputPath, path.extname(journal.inputPath))} - Transcoded${path.extname(journal.tempPath)}`)
    if (journal.jobId === undefined || journal.quarantinePath !== null || !['prepared', 'copy_staged', 'output_activated'].includes(journal.phase) ||
        typeof journal.stagingPath !== 'string' || !path.isAbsolute(journal.stagingPath) ||
        !samePath(expectedTarget, journal.targetPath) || !samePath(directory, path.dirname(journal.stagingPath)) ||
        !/^\.totality_copy_[0-9a-f-]{36}$/.test(path.basename(journal.stagingPath)) ||
        !distinct([journal.inputPath, journal.tempPath, journal.targetPath, journal.stagingPath])) throw invalid()
  } else {
    if (!['replace', 'quarantine-replace'].includes(journal.mode) ||
        !['prepared', 'source_quarantined', 'output_activated', 'rolling_back'].includes(journal.phase) ||
        typeof journal.quarantinePath !== 'string' || !path.isAbsolute(journal.quarantinePath) ||
        !samePath(directory, path.dirname(journal.targetPath)) || !samePath(directory, path.dirname(journal.quarantinePath)) ||
        !distinct([journal.tempPath, journal.quarantinePath, journal.inputPath]) ||
        [journal.tempPath, journal.quarantinePath].some(file => samePath(file, journal.targetPath))) throw invalid()
  }
  return journal
}

/** Recover the exact verified job. For pre-ID journals, require a unique
 * matching verified output and quarantine identity before touching any files. */
export function resolveActivationJob(journal: PublicationJournal, candidates: MediaRemuxJob[]): MediaRemuxJob {
  const fingerprint = journal.outputStats.sourceFingerprint
  if (!fingerprint || !journal.outputStats.success || !/^[a-f0-9]{64}$/.test(fingerprint.sha256) || !Number.isFinite(fingerprint.size) || fingerprint.size <= 0) throw new Error('Activation journal has no verified output fingerprint')
  const matching = candidates.filter(job => {
    const rollback = journal.phase === 'rolling_back'
    const validStatus = rollback ? job.status === 'verified' || job.status === 'failed' : job.status === 'verified' || job.status === 'promoted'
    if (journal.jobId !== undefined && job.id !== journal.jobId || job.mediaItemId !== journal.mediaItemId || job.sourcePath !== journal.inputPath ||
        !validStatus || job.actualOutputBytes !== fingerprint.size ||
        !job.outputAnalysis || job.quarantinePath !== journal.quarantinePath && !((journal.phase === 'prepared' || rollback) && job.quarantinePath === null)) return false
    if (job.status === 'failed' && (!rollback || journal.jobId === undefined || job.quarantinePath !== null)) return false
    const output = JSON.parse(job.outputAnalysis) as FileAnalysisResult
    return output.success && output.sourceFingerprint?.sha256 === fingerprint.sha256 && output.sourceFingerprint.size === fingerprint.size &&
      (job.status === 'promoted' ? output.filePath === journal.targetPath : output.filePath === journal.tempPath)
  })
  if (matching.length !== 1) throw new Error(`Activation recovery requires exactly one matching verified job for media item ${journal.mediaItemId}; found ${matching.length}`)
  return matching[0]
}
