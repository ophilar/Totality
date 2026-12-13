import { describe, expect, it, vi } from 'vitest'
import { selectIndependentPanelFinalist } from '../../../src/main/services/OptimizationFinalistValidation.mjs'

const measurement = (mean: number, p5: number, cambi: number, bytes: number) => ({
  metricBasis: { model: 'vmaf_v1.0.16_3d0h', domain: 'sdr', vmafMaximum: 100 },
  outputBytes: bytes, sampledDurationSeconds: 1, vmafMean: mean, vmafP5: p5, cambiMean: cambi,
  incompleteMeasurement: false, playbackBlockers: [],
})

describe('independent finalist selection', () => {
  it('keeps a compact finalist only inside the independent quality margin', () => {
    const selectMeasuredCandidate = vi.fn((_profile: string, rows: readonly unknown[]) => rows[0])
    const policy = { selectMeasuredCandidate, MeasuredQualityError: class extends Error {} }
    const high = measurement(98.12, 93.80, 0.58, 4_545_195)
    const compact = measurement(96.59, 93.77, 1.72, 1_188_159)
    const result = selectIndependentPanelFinalist(policy, 'balanced', undefined, undefined, {
      status: 'panel-observed',
      observations: [
        { candidate: { encoder: 'hevc', preset: 'p6', quality: 15.5 }, status: 'observed', measurement: high },
        { candidate: { encoder: 'hevc', preset: 'p4', quality: 22.5 }, status: 'observed', measurement: compact },
      ],
    })
    expect(result.status).toBe('validated')
    expect(selectMeasuredCandidate).toHaveBeenLastCalledWith('balanced', [high], undefined, undefined)
  })
})
