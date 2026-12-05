import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { getDatabase } from '@main/database/getDatabase'
import { getLoggingService } from '@main/services/LoggingService'
import type { FileAnalysisResult } from '../MediaFileAnalyzer'
import type { MediaRemuxJob } from '../../database/repositories/MediaRemuxJobRepository'
import { getQualityAnalyzer } from '../QualityAnalyzer'
import { fileIdentity, matchesFileIdentity } from '../utils/FileIdentity'
import { resolveActivationJob, parsePublicationJournal, PUBLICATION_JOURNAL_PREFIX, publicationJournalKey, type ActivationJournal, type PublicationJournal, type SiblingCopyJournal } from './ActivationJournal'
import { readOrdinaryPublicationFile, buildPublishedJobUpdate, buildPublishedMediaMetadata } from './PublicationEvidence'

/** Owns filesystem publication, durable activation journals and restart reconciliation. */
export class MediaPublicationService {
  constructor(
    private readonly digest: (filePath: string) => Promise<string>,
    private readonly onMediaPublished: (inputPath: string, targetPath: string) => void,
  ) {}

  async writeActivationJournal(state: PublicationJournal): Promise<void> {
    await getDatabase().setSetting(publicationJournalKey(state.mediaItemId), JSON.stringify({ ...state, updatedAt: new Date().toISOString() }))
  }

  async verifyActivationOutput(filePath: string, analysis: FileAnalysisResult): Promise<Stats> {
    const fingerprint = analysis.sourceFingerprint
    const before = await fs.lstat(filePath)
    if (!analysis.success || !fingerprint || !before.isFile() || before.size !== fingerprint.size || await this.digest(filePath) !== fingerprint.sha256) {
      throw new Error(`Activation output differs from verified evidence: ${filePath}`)
    }
    const after = await fs.lstat(filePath)
    if (!after.isFile() || !matchesFileIdentity(before, after)) {
      throw new Error(`Activation output changed during verification: ${filePath}`)
    }
    return after
  }

  async publishActivationOutput(tempPath: string, targetPath: string): Promise<void> {
    // A same-volume hard link publishes the verified output without replacing any
    // existing destination. If interrupted between link and unlink, resume only
    // when both names reference the same file.
    try {
      await fs.link(tempPath, targetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const [temp, target] = await Promise.all([fs.stat(tempPath), fs.lstat(targetPath)])
      if (!target.isFile() || temp.dev !== target.dev || temp.ino !== target.ino) throw error
    }
    await fs.unlink(tempPath)
  }

  async finishActivationRollback(journal: ActivationJournal, job: MediaRemuxJob, reason: string): Promise<void> {
    const db = getDatabase()
    const rollback: ActivationJournal = { ...journal, jobId: job.id, phase: 'rolling_back', rollbackReason: reason }
    await this.writeActivationJournal(rollback)
    const verifyOriginal = async (filePath: string, stat: Stats) => {
      if (stat.size !== job.sourceSize || await this.digest(filePath) !== job.sourceSha256) throw new Error(`Original source differs from recorded fingerprint: ${filePath}`)
    }
    const [input, quarantine, temp] = await Promise.all([readOrdinaryPublicationFile(rollback.inputPath), readOrdinaryPublicationFile(rollback.quarantinePath), readOrdinaryPublicationFile(rollback.tempPath)])
    if (input) await verifyOriginal(rollback.inputPath, input)
    if (quarantine) {
      await verifyOriginal(rollback.quarantinePath, quarantine)
      if (input && (input.dev !== quarantine.dev || input.ino !== quarantine.ino)) throw new Error('Rollback source and quarantine are distinct files; preserve both')
      await this.publishActivationOutput(rollback.quarantinePath, rollback.inputPath)
    } else if (!input) {
      throw new Error('Rollback original is missing; preserve recovery evidence')
    }
    const restored = await readOrdinaryPublicationFile(rollback.inputPath)
    if (!restored) throw new Error('Rollback original could not be restored')
    await verifyOriginal(rollback.inputPath, restored)
    if (temp) {
      await this.verifyActivationOutput(rollback.tempPath, rollback.outputStats)
      await fs.unlink(rollback.tempPath)
    }
    // Keep the rolling_back journal until the terminal job record is durable.
    // A crash after the update can resume using the exact failed job.
    await db.mediaRemuxJobs.update(job.id, { status: 'failed', quarantinePath: null, error: reason })
    await db.deleteSetting(publicationJournalKey(rollback.mediaItemId))
  }

  async finishForwardActivation(journal: ActivationJournal, job: MediaRemuxJob): Promise<void> {
    const db = getDatabase()
    const analysis = journal.outputStats
    const quarantine = await readOrdinaryPublicationFile(journal.quarantinePath)
    if (job.quarantinePath !== journal.quarantinePath ||
        (!quarantine && (journal.mode !== 'replace' || job.status !== 'promoted'))) {
      throw new Error('Activation recovery is missing the original quarantine ownership')
    }
    if (quarantine && (!quarantine.isFile() || quarantine.size !== job.sourceSize || await this.digest(journal.quarantinePath) !== job.sourceSha256)) {
      throw new Error('Quarantined source differs from its recorded fingerprint')
    }
    const verified = await this.verifyActivationOutput(journal.targetPath, analysis)
    // Persist the forward decision before promotion or original removal.
    // Recovery must never interpret a promoted job as an unpublished output.
    await this.writeActivationJournal({ ...journal, jobId: job.id, phase: 'output_activated' })
    // Hard-link publication changes filesystem identity. Bind the verified
    // analysis to the actual destination, never the former temporary name.
    const output: FileAnalysisResult = {
      ...analysis, filePath: journal.targetPath, fileSizeBytes: verified.size,
      sourceFingerprint: { ...analysis.sourceFingerprint!, size: verified.size, mtimeMs: verified.mtimeMs },
      fileAnalysisFingerprint: fileIdentity(verified), optimizationMeasurement: undefined,
    }
    const parent = db.getMediaItem(journal.mediaItemId)
    if (!parent) throw new Error('Media publication requires an existing canonical media record')
    const analyzer = getQualityAnalyzer()
    await analyzer.loadThresholdsFromDatabase()
    const score = await analyzer.analyzeMediaItem({ ...parent, ...buildPublishedMediaMetadata(journal.targetPath, output) }, output)
    const current = await fs.lstat(journal.targetPath)
    if (!current.isFile() || !matchesFileIdentity(verified, current)) throw new Error('Activation output changed during quality analysis')
    await db.media.updatePathAndStats(journal.mediaItemId, journal.inputPath, journal.targetPath, output, score)
    this.onMediaPublished(journal.inputPath, journal.targetPath)
    await db.mediaRemuxJobs.update(job.id, buildPublishedJobUpdate({ ...journal, outputStats: output }, job))
    if (journal.mode === 'replace' && quarantine) {
      await this.verifyActivationOutput(journal.targetPath, analysis)
      const currentQuarantine = await fs.lstat(journal.quarantinePath)
      if (!currentQuarantine.isFile() || !matchesFileIdentity(quarantine, currentQuarantine) || await this.digest(journal.quarantinePath) !== job.sourceSha256) throw new Error('Quarantined source changed before removal')
      await fs.unlink(journal.quarantinePath)
    }
    await db.deleteSetting(publicationJournalKey(journal.mediaItemId))
  }

  private async repairInterruptedCopyStage(journal: SiblingCopyJournal): Promise<void> {
    // Only a private, unlinked, strictly shorter prefix of the verified
    // temporary output is evidence of an interrupted copy. Never replace a
    // complete mismatching file, a hard link or unrelated bytes.
    const [stage, temp] = await Promise.all([fs.lstat(journal.stagingPath), fs.lstat(journal.tempPath)])
    if (!stage.isFile() || !temp.isFile() || stage.nlink !== 1 || stage.size >= temp.size) return
    const prefixHash = createHash('sha256')
    if (stage.size > 0) {
      for await (const chunk of createReadStream(journal.tempPath, { start: 0, end: stage.size - 1 })) prefixHash.update(chunk as Buffer)
    }
    if (await this.digest(journal.stagingPath) !== prefixHash.digest('hex')) return
    const [stageNow, tempNow] = await Promise.all([fs.lstat(journal.stagingPath), fs.lstat(journal.tempPath)])
    if (!stageNow.isFile() || !tempNow.isFile() || stageNow.nlink !== 1 || stage.dev !== stageNow.dev || temp.dev !== tempNow.dev ||
        !matchesFileIdentity(stage, stageNow) || !matchesFileIdentity(temp, tempNow)) throw new Error('Copy staging files changed during recovery')
    // The complete verified temporary output remains intact. A restart after
    // unlink or during the new exclusive copy can repeat the same procedure.
    await fs.unlink(journal.stagingPath)
    await fs.copyFile(journal.tempPath, journal.stagingPath, (await import('node:fs')).constants.COPYFILE_EXCL)
  }

  async finishSiblingCopy(journal: SiblingCopyJournal, job: MediaRemuxJob): Promise<void> {
    const db = getDatabase()
    const exists = async (filePath: string) => Boolean(await readOrdinaryPublicationFile(filePath))
    const source = await fs.lstat(journal.inputPath)
    const changed = 'Original source changed before sibling-copy publication'
    if (!source.isFile() || source.size !== job.sourceSize) throw new Error(changed)
    const verifyOriginal = async () => {
      const before = await fs.lstat(journal.inputPath)
      if (!before.isFile() || before.dev !== source.dev || !matchesFileIdentity(source, before) ||
          await this.digest(journal.inputPath) !== job.sourceSha256) throw new Error(changed)
      const after = await fs.lstat(journal.inputPath)
      if (!after.isFile() || after.dev !== before.dev || !matchesFileIdentity(before, after)) throw new Error(changed)
    }
    const tempExists = await exists(journal.tempPath)
    let staged = await exists(journal.stagingPath)
    const targetExists = await exists(journal.targetPath)
    if (journal.phase === 'prepared') {
      if (targetExists || !tempExists) throw new Error('Sibling-copy publication has conflicting or missing files; preserve recovery evidence')
      await this.verifyActivationOutput(journal.tempPath, journal.outputStats)
      if (!staged) {
        await fs.copyFile(journal.tempPath, journal.stagingPath, (await import('node:fs')).constants.COPYFILE_EXCL)
        staged = true
      } else {
        await this.repairInterruptedCopyStage(journal)
      }
      await this.verifyActivationOutput(journal.stagingPath, journal.outputStats)
      journal = { ...journal, phase: 'copy_staged' }
      await this.writeActivationJournal(journal)
    }
    if (journal.phase === 'copy_staged' && staged) {
      await this.verifyActivationOutput(journal.stagingPath, journal.outputStats)
      // Move the one full source digest after potentially long staging work.
      await verifyOriginal()
      await this.publishActivationOutput(journal.stagingPath, journal.targetPath)
    } else {
      if (!targetExists || staged) throw new Error('Sibling-copy publication has conflicting or missing files; preserve recovery evidence')
      await verifyOriginal()
    }
    await this.verifyActivationOutput(journal.targetPath, journal.outputStats)
    await this.writeActivationJournal({ ...journal, phase: 'output_activated' })
    await db.mediaRemuxJobs.update(job.id, buildPublishedJobUpdate(journal, job))
    if (tempExists) {
      await this.verifyActivationOutput(journal.tempPath, journal.outputStats)
      await fs.unlink(journal.tempPath)
    }
    await db.deleteSetting(publicationJournalKey(journal.mediaItemId))
  }

  async recoverActivationJournals(): Promise<void> {
    const db = getDatabase()
    const journals = await db.getSettingsByPrefix(PUBLICATION_JOURNAL_PREFIX)
    for (const [key, value] of Object.entries(journals)) {
      const journal = parsePublicationJournal(key, value as string)
      if (journal.mode === 'copy') {
        const job = resolveActivationJob(journal, await db.mediaRemuxJobs.getActivationCandidates(journal.mediaItemId, journal.inputPath, journal.jobId))
        await this.finishSiblingCopy(journal, job)
        continue
      }
      const exists = async (filePath: string) => Boolean(await readOrdinaryPublicationFile(filePath))
      const inputExists = await exists(journal.inputPath)
      let targetExists = await exists(journal.targetPath)
      let quarantineExists = await exists(journal.quarantinePath)
      let tempExists = await exists(journal.tempPath)

      const job = resolveActivationJob(journal, await db.mediaRemuxJobs.getActivationCandidates(journal.mediaItemId, journal.inputPath, journal.jobId, journal.phase === 'rolling_back'))
      if (journal.jobId === undefined) {
        getLoggingService().info('[TranscodingService]', `Identified existing activation journal's verified job ${job.id} for media item ${journal.mediaItemId}`)
        journal.jobId = job.id
        await this.writeActivationJournal(journal)
      }
      if (journal.phase === 'rolling_back') {
        await this.finishActivationRollback(journal, job, journal.rollbackReason ?? 'Activation interrupted; original restored')
        continue
      }
      // Older finalizers could promote and remove the original while retaining
      // a prepared/source_quarantined journal. The exact promoted job and
      // verified published output are authoritative, not that stale phase.
      if (job.status === 'promoted') {
        if (!targetExists || tempExists) throw new Error('Promoted activation has conflicting or missing output files; preserve recovery evidence')
        await this.finishForwardActivation(journal, job)
        continue
      }
      if (quarantineExists && await this.digest(journal.quarantinePath!) !== job.sourceSha256) throw new Error('Quarantined source differs from its recorded fingerprint')

      // A previous rollback could restore the original but fail before
      // changing the journal phase. Recognize only the original's exact bytes
      // and no distinct published target. A different target is not ours to remove.
      if (journal.phase === 'source_quarantined' && inputExists && !quarantineExists &&
          (!targetExists || path.relative(journal.inputPath, journal.targetPath) === '') &&
          await this.digest(journal.inputPath) === job.sourceSha256) {
        await this.finishActivationRollback(journal, job, 'Activation interrupted; original already restored')
        continue
      }

      if ((journal.phase === 'prepared' || journal.phase === 'source_quarantined') && tempExists && journal.targetPath && journal.quarantinePath && journal.outputStats?.success && journal.mode) {
        await this.verifyActivationOutput(journal.tempPath!, journal.outputStats)
        if (!quarantineExists) {
          if (path.resolve(journal.inputPath) !== path.resolve(journal.targetPath) && targetExists) throw new Error('Activation destination already exists')
          if (await this.digest(journal.inputPath) !== job.sourceSha256) throw new Error('Source changed before activation recovery')
          await db.mediaRemuxJobs.update(job.id, { quarantinePath: journal.quarantinePath })
          job.quarantinePath = journal.quarantinePath
          await fs.rename(journal.inputPath, journal.quarantinePath)
        }
        await this.writeActivationJournal({ ...journal, phase: 'source_quarantined' })
        await this.publishActivationOutput(journal.tempPath!, journal.targetPath)
        targetExists = true
        quarantineExists = true
        tempExists = false
      }

      // Crash occurred after source was quarantined but before target was placed
      if ((journal.phase === 'source_quarantined' || journal.phase === 'prepared') && !targetExists && quarantineExists && !inputExists) {
        await this.finishActivationRollback(journal, job, 'Activation interrupted; original restored')
        getLoggingService().info('[TranscodingService]', `Rollback completed for media item ${journal.mediaItemId} from quarantine`)
        continue
      }

      // Crash occurred after target file was successfully placed/activated
      if ((journal.phase === 'output_activated' || journal.phase === 'source_quarantined' || (journal.phase === 'prepared' && quarantineExists && !tempExists)) && targetExists && journal.targetPath) {
        await this.finishForwardActivation(journal, job)
        getLoggingService().info('[TranscodingService]', `Committed forward activation recovery for media item ${journal.mediaItemId}`)
        continue
      }

      // Crash in prepared phase where neither source was quarantined nor target placed
      if (journal.phase === 'prepared' && inputExists && !quarantineExists) {
        await this.finishActivationRollback(journal, job, 'Activation interrupted before source quarantine')
        getLoggingService().info('[TranscodingService]', `Discarded prepared activation journal for media item ${journal.mediaItemId}`)
        continue
      }

      throw new Error(`Unresolved transcoding activation journal for media item ${journal.mediaItemId}; manual recovery is required`)
    }
  }
}
