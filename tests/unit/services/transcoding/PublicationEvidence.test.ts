import { describe, expect, it } from 'vitest'
import { buildPublishedJobUpdate } from '@main/services/transcoding/PublicationEvidence'
import type { PublicationJournal } from '@main/services/transcoding/ActivationJournal'
import type { MediaRemuxJob } from '@main/database/repositories/MediaRemuxJobRepository'

describe('publication accounting', () => {
  it.each(['replace', 'quarantine-replace', 'copy'] as const)('preserves quality evidence and storage accounting for %s', mode => {
    const journal = { mode, targetPath: '/media/output.mkv', outputStats: { success: true, sourceFingerprint: { size: 60 }, durationMs: 1000 } } as PublicationJournal
    // Distinct persisted payload, not a manufactured native qualification.
    const selectedExecutionReport = { encoding: { status: 'verified-output', outputBytes: 60 }, selection: { candidateKey: 'selected-key' }, verification: { vmafMean: 94.25, vmafP5: 89.5 } }
    const job = { sourceSize: 100, outputAnalysis: JSON.stringify({ qualityVerification: { passed: true }, selectedExecutionReport, playbackVerification: { profileId: 'device', overall: 'compatible' } }) } as MediaRemuxJob
    const update = buildPublishedJobUpdate(journal, job)
    expect(update).toMatchObject({ status: 'promoted', actualOutputBytes: 60, bytesSaved: 40, outputDurationMs: 1000 })
    const output = JSON.parse(update.outputAnalysis!)
    expect(output.selectedExecutionReport).toEqual(selectedExecutionReport)
    expect(output).toMatchObject({
      filePath: journal.targetPath,
      encodedReductionBytes: 40,
      retainedOriginalBytes: mode === 'replace' ? 0 : 100,
      physicallyReclaimedBytes: mode === 'replace' ? 40 : 0,
      qualityVerification: { passed: true },
      playbackVerification: { profileId: 'device', overall: 'compatible' },
    })
  })
})
