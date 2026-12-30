import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { mergeOptimStreamSealedEvidenceBySource, runOptimStreamDiscovery } from '../../../../src/main/services/transcoding/OptimStreamVerificationProcess.mjs'
import type { OptimStreamProgressEvent, OptimStreamSealedEvidence } from '../../../../src/main/services/transcoding/OptimStreamVerificationProcess.mjs'

const directories: string[] = []
const evidenceFor = (sourceKey: string, candidateKey: string): OptimStreamSealedEvidence => ({
  qualification: 'audited-staging-recommendation',
  selectionReceipts: [{
    version: 1,
    sourceKey,
    measurementScope: 'c'.repeat(64),
    auditScope: 'd'.repeat(64),
    measurementVersion: 1,
    searchVersion: 1,
    capabilityFingerprint: 'e'.repeat(64),
    measurementFingerprint: 'f'.repeat(64),
    commandFingerprint: '1'.repeat(64),
    candidateKey,
    tuningResponseFingerprint: '2'.repeat(64),
    auditResponseFingerprint: '3'.repeat(64),
    qualityProfile: 'balanced',
    grainPolicy: 'preserve',
    outputContainer: 'mkv',
    targetCodec: 'hevc',
    encoderPolicy: 'software',
    samplePositions: [0.25],
    sampleDurationSeconds: 1,
    auditPlan: { independent: true, positions: [0.2], windows: [{ startSeconds: 0, durationSeconds: 1 }], overlaps: [] },
    qualification: 'audited-staging-recommendation',
    qualificationScope: '4'.repeat(64),
    qualificationObservationFingerprint: '5'.repeat(64),
  }],
  optimalityCertified: false,
  publicationQualified: false,
})

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('OptimStream progress contract', () => {
  it('retains exact sealed receipts per source through cancellation without granting publication authority', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'totality-optimstream-progress-'))
    directories.push(directory)
    let retained: OptimStreamSealedEvidence[] = []
    for (const [index, sourceKey] of ['a'.repeat(64), 'b'.repeat(64)].entries()) {
      const executable = path.join(directory, `optimstream-${index}.mjs`)
      const sealedEvidence = evidenceFor(sourceKey, `hevc:software:medium:q${24 + index}`)
      const childSource = [
        `process.stderr.write(JSON.stringify({ event: 'optimization-progress', operation: 'discover', phase: 'qualified-panel-sealed', ${Object.entries(sealedEvidence).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(', ')} }) + '\\n')`,
        `process.stdout.write(JSON.stringify({ protocolVersion: 2, operation: 'discover', error: { kind: 'cancelled', message: 'Discovery cancelled after sealed staging approval' } }))`,
        'process.exitCode = 1',
      ].join('\n')
      await writeFile(executable, childSource)

      const events: OptimStreamProgressEvent[] = []
      const result = await runOptimStreamDiscovery(executable, {
        protocolVersion: 2,
        sourcePath: path.join(directory, `source-${index}.mkv`),
        expectedSourceKey: sourceKey,
      }, directory, { onProgress: event => { events.push(event) } })

      expect(events).toEqual([{ phase: 'qualified-panel-sealed', sealedEvidence }])
      expect(result).toMatchObject({ error: { kind: 'cancelled' } })
      expect(result.report).toBeUndefined()
      retained = mergeOptimStreamSealedEvidenceBySource(retained, events[0].sealedEvidence!)
    }

    expect(retained).toEqual([
      evidenceFor('a'.repeat(64), 'hevc:software:medium:q24'),
      evidenceFor('b'.repeat(64), 'hevc:software:medium:q25'),
    ])
    expect(retained.every(evidence => !evidence.optimalityCertified && !evidence.publicationQualified)).toBe(true)
    expect(() => mergeOptimStreamSealedEvidenceBySource(retained, evidenceFor('a'.repeat(64), 'different-selection')))
      .toThrow('conflicting sealed evidence for one source')
  })

  it('rejects sealed evidence whose source differs from the discovery request', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'totality-optimstream-source-binding-'))
    directories.push(directory)
    const executable = path.join(directory, 'optimstream.mjs')
    const sealedEvidence = evidenceFor('a'.repeat(64), 'hevc:software:medium:q24')
    await writeFile(executable, [
      `process.stderr.write(JSON.stringify({ event: 'optimization-progress', operation: 'discover', phase: 'qualified-panel-sealed', ${Object.entries(sealedEvidence).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(', ')} }) + '\\n')`,
      `process.stdout.write(JSON.stringify({ protocolVersion: 2, operation: 'discover', error: { kind: 'cancelled', message: 'Discovery cancelled after sealed staging approval' } }))`,
      'process.exitCode = 1',
    ].join('\n'))

    await expect(runOptimStreamDiscovery(executable, {
      protocolVersion: 2,
      sourcePath: path.join(directory, 'source.mkv'),
      expectedSourceKey: 'b'.repeat(64),
    }, directory)).rejects.toThrow('OptimStream sealed progress evidence is invalid')
  })
})
