import { describe, expect, it } from 'vitest'
import { calculateKodiFileBitrate, summarizeKodiAudio } from '@main/providers/kodi/KodiStreamMetadata'

describe('shared Kodi stream metadata', () => {
  it('preserves size/duration bitrate units and unknown duration handling', () => {
    expect(calculateKodiFileBitrate(90000000, 120)).toBe(6000)
    expect(calculateKodiFileBitrate(0, 120)).toBe(0)
    expect(calculateKodiFileBitrate(100, 0)).toBe(0)
    expect(calculateKodiFileBitrate(100, -1)).toBe(0)
  })

  it.each(['rpc', 'database'] as const)('retains per-track rate calculation and ranking (%s)', representation => {
    const streams = [{ codec: 'aac', channels: 2, language: 'eng' }, { codec: 'truehd', channels: 6, language: 'jpn' }]
    const measured = summarizeKodiAudio(streams, 'Film', 6000, 5400, representation)
    expect(measured.audioTracks.map(track => track.bitrate)).toEqual([285, 285])
    expect(measured.audioTracks.map(track => track.isDefault)).toEqual([true, false])
    expect(measured.bestAudio?.channels).toBe(6)
    expect(summarizeKodiAudio(streams, 'Film', 0, 0, representation).audioTracks.map(track => track.bitrate)).toEqual([256, 4000])
    expect(summarizeKodiAudio(streams, 'Film', 100000, 1000, representation).audioTracks.map(track => track.bitrate)).toEqual([256, 4000])
    expect(summarizeKodiAudio(undefined, 'Film', 0, 0, representation)).toEqual({ audioTracks: [], bestAudio: undefined, hasAnyObjectAudio: false })
  })

  it('preserves the intentional RPC/database codec representation distinction', () => {
    const streams = [{ codec: 'aac', channels: 2, language: 'eng' }]
    expect(summarizeKodiAudio(streams, 'Film', 6000, 5400, 'rpc').audioTracks[0].codec).toBe('aac')
    expect(summarizeKodiAudio(streams, 'Film', 6000, 5400, 'database').audioTracks[0].codec).toBe('AAC')
  })
})
