import { describe, expect, it } from 'vitest'
import { StreamByteAccumulator } from '../../../../src/main/services/transcoding/StreamByteAccounting'

describe('StreamByteAccumulator', () => {
  it('keeps measured stream bytes when there is not enough data for bitrate analysis', () => {
    const accumulator = new StreamByteAccumulator(0)
    accumulator.write('packet|stream_index=0|size=100|duration_time=0.1\npacket|stream_index=0|size=120|duration_time=0.1\n')

    expect(accumulator.finishWithBitrate()).toEqual({ streamBytes: { 0: 220 } })
  })
  it('measures presentation spans across reordered and negative timestamps in one pass', () => {
    const accumulator = new StreamByteAccumulator(0)
    accumulator.write('packet|stream_index=0|size=100|pts=40|duration=40|duration_time=0.04\n')
    accumulator.write('packet|stream_index=0|size=120|pts=0|duration=40|duration_time=0.04\npacket|stream_index=1|size=80|pts=-20|duration=20\n')
    accumulator.write('packet|stream_index=1|size=80|pts=0|duration=20')
    expect(accumulator.finishWithBitrate()).toEqual({ streamBytes: { 0: 220, 1: 160 }, streamDurationTicks: { 0: 80, 1: 40 } })
  })

  it('withholds duration evidence for incomplete packet timestamps', () => {
    const accumulator = new StreamByteAccumulator()
    accumulator.write('packet|stream_index=0|size=100|pts=0|duration=40\npacket|stream_index=0|size=20|pts=N/A|duration=40\npacket|stream_index=1|size=20|pts=0|duration=20\n')
    expect(accumulator.finishWithBitrate()).toEqual({ streamBytes: { 0: 120, 1: 20 }, streamDurationTicks: { 1: 20 } })
  })
})
