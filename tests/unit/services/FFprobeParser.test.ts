import { TranscodeCommandFactory } from '../../../src/main/services/transcoding/TranscodeCommandFactory'
import { describe, expect, it } from 'vitest'
import { parseFFprobeOutput, type FFprobeOutput } from '../../../src/main/services/utils/ffprobeParser'

const format: FFprobeOutput['format'] = {
  filename: 'episode.mkv', nb_streams: 4, nb_programs: 0, format_name: 'matroska',
  format_long_name: 'Matroska', probe_score: 100, duration: '10', size: '10000000',
  tags: { TITLE: 'Pilot', 'WM/WMCollectionGroupID': 'Series', 'WM/MediaClassSeasonNumber': '2', 'WM/MediaClassTrackNumber': '3' },
}

describe('shared FFprobe parser', () => {
  it('preserves full metadata, Dolby Vision profile, artwork and explicit object-audio evidence in both logging modes', () => {
    const output: FFprobeOutput = {
      format,
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080,
          side_data_list: [{ side_data_type: 'Dolby Vision configuration record', dv_profile: '8' }] },
        { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { title: 'Atmos', language: 'eng' } },
        { index: 2, codec_type: 'audio', codec_name: 'dts', profile: 'DTS Express', channels: 2 },
        { index: 3, codec_type: 'video', codec_name: 'png', disposition: {
          default: 0, dub: 0, original: 0, comment: 0, lyrics: 0, karaoke: 0, forced: 0,
          hearing_impaired: 0, visual_impaired: 0, clean_effects: 0, attached_pic: 1, timed_thumbnails: 0,
        } },
      ],
    }
    const messages: string[] = []
    const result = parseFFprobeOutput('episode.mkv', output, message => messages.push(message))
    expect(result).toEqual(parseFFprobeOutput('episode.mkv', output))
    expect(messages.length).toBeGreaterThan(0)
    expect(result.embeddedMetadata).toMatchObject({ title: 'Pilot', showName: 'Series', seasonNumber: 2, episodeNumber: 3 })
    expect(result.video).toMatchObject({ index: 0, hdrFormat: 'Dolby Vision', dolbyVisionProfile: 8 })
    expect(result.audioTracks.map(track => track.hasObjectAudio)).toEqual([true, false])
    expect(result.embeddedArtwork).toEqual({ hasArtwork: true, mimeType: 'image/png', streamIndex: 3 })
  })

  it('recognizes FFprobe DOVI and refuses an encode without an explicit conversion', () => {
    const result = parseFFprobeOutput('episode.mp4', {
      format,
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le', width: 3840, height: 1920,
          side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 5, dv_bl_signal_compatibility_id: 0 }] },
      ],
    })
    expect(result.video).toMatchObject({ hdrFormat: 'Dolby Vision', dolbyVisionProfile: 5 })
    const encoding = () => TranscodeCommandFactory.buildCommandTemplate(undefined, { targetCodec: 'av1', encoder: 'svt_av1' }, result, '.mkv')
    expect(encoding).toThrow('Local FFmpeg execution supports remux, stream copy, and audio conversion only')
    expect(TranscodeCommandFactory.buildCommandTemplate(undefined, { optimizationMode: 'remux_only' }, result, '.mp4'))
      .toContain('dvh1')
  })


  it('recognizes explicit DTS-X profiles and preserves stream bitrate and subtitle evidence', () => {
    const result = parseFFprobeOutput('episode.mkv', {
      format,
      streams: [
        { index: 0, codec_type: 'audio', codec_name: 'dts', profile: 'DTS-X', tags: { BPS: '1509000' } },
        { index: 1, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'heb', title: 'Hebrew' } },
      ],
    })
    expect(result.audioTracks[0]).toMatchObject({ bitrateKbps: 1509, hasObjectAudio: true })
    expect(result.subtitleTracks[0]).toMatchObject({ index: 1, codec: 'subrip', language: 'heb', title: 'Hebrew' })
  })
})
