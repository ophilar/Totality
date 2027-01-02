import { describe, expect, it } from 'vitest'
import { getTranscodingService } from '../../../../src/main/services/TranscodingService'
import type { StreamSelectionPolicy } from '../../../../src/main/services/transcoding/StreamSelectionPlan'

const sourceKey = 'a'.repeat(64)
const streamSelection: StreamSelectionPolicy = {
  audio: 'explicit', audioIndexes: [2], subtitle: 'all',
  subtitleLanguageWhitelist: ['eng'], defaultSubtitle: { language: 'eng' },
}

function reviewedEpisode(receipt: Record<string, unknown>, requested = streamSelection) {
  const report = {
    sourceIdentity: { kind: 'filesystem-v1', key: sourceKey, bytes: '1000' },
    recommendations: [{ candidateKey: 'candidate-1', qualification: 'audited-staging-recommendation', selectionReceipt: receipt }],
    selectionReceipts: [receipt],
  }
  return { options: { streamSelection: requested, audioConversions: [] }, optimStreamDiscovery: report, optimStreamSelection: receipt }
}

describe('OptimStream selected receipt binding', () => {
  it('accepts an exact issued receipt with its frozen stream policy and command fingerprint', () => {
    const receipt = {
      version: 1, sourceKey, candidateKey: 'candidate-1',
      qualification: 'audited-staging-recommendation', commandFingerprint: 'b'.repeat(64), streamSelection, audioConversions: [],
    }
    expect(() => (getTranscodingService() as any).assertOptimStreamSelection(reviewedEpisode(receipt))).not.toThrow()
  })

  it('rejects a previously issued receipt that predates the requested stream policy', () => {
    const oldReceipt = {
      version: 1, sourceKey, candidateKey: 'candidate-1',
      qualification: 'audited-staging-recommendation', commandFingerprint: 'b'.repeat(64),
    }
    expect(() => (getTranscodingService() as any).assertOptimStreamSelection(reviewedEpisode(oldReceipt)))
      .toThrow('Selected recommendation does not match the saved OptimStream evidence')
  })

  it('rejects a receipt whose audio plan differs from the reviewed request', () => {
    const receipt = {
      version: 1, sourceKey, candidateKey: 'candidate-1',
      qualification: 'audited-staging-recommendation', commandFingerprint: 'b'.repeat(64), streamSelection,
      audioConversions: [{ sourceIndex: 0, codec: 'aac', bitrateKbps: 192, channels: 6 }],
    }
    expect(() => (getTranscodingService() as any).assertOptimStreamSelection(reviewedEpisode(receipt)))
      .toThrow('Selected recommendation does not match the saved OptimStream evidence')
  })

  it('rejects an issued receipt without a command digest', () => {
    const receipt = {
      version: 1, sourceKey, candidateKey: 'candidate-1',
      qualification: 'audited-staging-recommendation', streamSelection,
    }
    expect(() => (getTranscodingService() as any).assertOptimStreamSelection(reviewedEpisode(receipt)))
      .toThrow('Selected recommendation does not match the saved OptimStream evidence')
  })
})
