import { lstat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type { MediaRemuxJob } from '../../database/repositories/MediaRemuxJobRepository'
import type { PublicationJournal } from './ActivationJournal'

/** Absence is recoverable; other filesystem failures and aliases are not. */
export async function readOrdinaryPublicationFile(filePath: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(filePath)
    if (!stat.isFile()) throw new Error(`Activation path is not an ordinary file: ${filePath}`)
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Both publication modes persist the same verified output evidence and accounting. */
export function buildPublishedJobUpdate(journal: PublicationJournal, job: MediaRemuxJob): Partial<MediaRemuxJob> {
  const analysis = journal.outputStats
  if (!analysis.success || !analysis.sourceFingerprint || !job.outputAnalysis) throw new Error('Publication requires verified output evidence')
  const { qualityVerification, playbackVerification } = JSON.parse(job.outputAnalysis) as { qualityVerification?: unknown; playbackVerification?: unknown }
  const size = analysis.sourceFingerprint.size
  const encodedReductionBytes = job.sourceSize - size
  const replacesOriginal = journal.mode === 'replace'
  return {
    status: 'promoted',
    error: null,
    actualOutputBytes: size,
    bytesSaved: encodedReductionBytes,
    outputDurationMs: analysis.durationMs,
    outputAnalysis: JSON.stringify({
      ...analysis,
      filePath: journal.targetPath,
      encodedReductionBytes,
      retainedOriginalBytes: replacesOriginal ? 0 : job.sourceSize,
      physicallyReclaimedBytes: replacesOriginal ? encodedReductionBytes : 0,
      qualityVerification,
      playbackVerification,
    }),
  }
}
