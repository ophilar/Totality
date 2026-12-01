import { describe, expect, it } from 'vitest'
import { projectVersionMetadata } from '@main/providers/utils/VersionMetadata'
import type { MediaItemVersion } from '@main/types/database'

describe('canonical version metadata projection', () => {
  const version: MediaItemVersion = {
    id: 5, media_item_id: 10, version_source: 'edition-2', edition: 'Extended', label: '4K Extended',
    file_path: '/library/extended.mkv', file_size_bytes: 1000, duration_ms: 120000, resolution: '4K',
    width: 3840, height: 2160, video_codec: 'HEVC', video_bitrate_kbps: 24000,
    audio_codec: 'TrueHD', audio_channels: 8, audio_bitrate_kbps: 4000,
    video_frame_rate: 23.976, color_bit_depth: 10, hdr_format: 'HDR10', color_space: 'bt2020nc',
    video_profile: 'Main 10', video_level: 51, dolby_vision_profile: 8, audio_profile: 'TrueHD', audio_sample_rate: 48000,
    has_object_audio: true, audio_tracks: '[{"index":0}]', subtitle_tracks: '[{"index":1}]', container: 'mkv',
    file_mtime: 123, is_best: true, quality_tier: '4K',
  }

  it('projects all shared technical fields without leaking edition or item identity', () => {
    const { id, media_item_id, version_source, edition, label, file_mtime, is_best, quality_tier, ...technical } = version
    void [id, media_item_id, version_source, edition, label, file_mtime, is_best, quality_tier]
    expect(projectVersionMetadata(version)).toEqual(technical)
  })

  it('clears previous-edition optional fields when the selected edition lacks evidence', () => {
    const parent = { title: 'Film', plex_id: 'parent', ...projectVersionMetadata(version) }
    const next = { ...version, file_path: '/library/other.mkv', hdr_format: undefined, dolby_vision_profile: 0, audio_tracks: undefined, subtitle_tracks: undefined, has_object_audio: false }
    Object.assign(parent, projectVersionMetadata(next))
    expect(parent).toMatchObject({ title: 'Film', plex_id: 'parent', file_path: next.file_path, hdr_format: undefined,
      audio_tracks: undefined, subtitle_tracks: undefined, has_object_audio: false, dolby_vision_profile: 0 })
  })
})
