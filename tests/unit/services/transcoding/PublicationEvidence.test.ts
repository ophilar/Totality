import { describe, expect, it } from 'vitest'
import { assertSelectedExecutionOutputFingerprint, buildPublishedJobUpdate } from '@main/services/transcoding/PublicationEvidence'
import type { PublicationJournal } from '@main/services/transcoding/ActivationJournal'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256File } from '@main/services/utils/FileHash.mjs'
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

describe('selected output content admission', () => {
  it('rejects actual same-sized changed output against producer digest before publishing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'selected-output-content-'))
    try {
      const output = join(directory, 'candidate.mkv')
      const fingerprint = async () => {
        const info = await stat(output)
        return { size: info.size, mtimeMs: info.mtimeMs, sha256: await sha256File(output) }
      }
      await writeFile(output, 'verified-bytes')
      const original = await fingerprint()
      const encoding = { status: 'verified-output' as const, output, outputBytes: original.size,
        outputSha256: original.sha256, bytesSaved: 1 }
      expect(() => assertSelectedExecutionOutputFingerprint(encoding, original)).not.toThrow()
      await writeFile(output, 'modified-bytes')
      const modified = await fingerprint()
      expect(modified.size).toBe(original.size)
      expect(modified.sha256).not.toBe(original.sha256)
      expect(() => assertSelectedExecutionOutputFingerprint(encoding, modified)).toThrow('verified content receipt')
      expect(() => assertSelectedExecutionOutputFingerprint(undefined, original)).toThrow('verified content receipt')
      const service = await readFile(new URL('../../../../src/main/services/TranscodingService.ts', import.meta.url), 'utf8')
      expect(service).toMatch(/sourceFingerprint = \{ size: stats\.size, mtimeMs: stats\.mtimeMs, sha256: await sha256File\(tempPath\) \}\s*if \(selection\) assertSelectedExecutionOutputFingerprint\(selectedExecutionReport\?\.encoding, outputAnalysis\.sourceFingerprint\)[\s\S]*?status: 'verified'/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
