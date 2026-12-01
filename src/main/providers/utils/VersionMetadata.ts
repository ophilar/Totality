import type { MediaItemVersion } from '../../types/database'

/** Technical fields shared by a media parent and its selected edition.
 * Identity, artwork, edition evidence and persistence policy remain caller-owned. */
export function projectVersionMetadata(version: Omit<MediaItemVersion, 'id' | 'media_item_id'>) {
  return {
    file_path: version.file_path,
    file_size_bytes: version.file_size_bytes,
    duration_ms: version.duration_ms,
    resolution: version.resolution,
    width: version.width,
    height: version.height,
    video_codec: version.video_codec,
    video_bitrate_kbps: version.video_bitrate_kbps,
    audio_codec: version.audio_codec,
    audio_channels: version.audio_channels,
    audio_bitrate_kbps: version.audio_bitrate_kbps,
    video_frame_rate: version.video_frame_rate,
    color_bit_depth: version.color_bit_depth,
    hdr_format: version.hdr_format,
    color_space: version.color_space,
    video_profile: version.video_profile,
    video_level: version.video_level,
    dolby_vision_profile: version.dolby_vision_profile,
    audio_profile: version.audio_profile,
    audio_sample_rate: version.audio_sample_rate,
    has_object_audio: version.has_object_audio,
    audio_tracks: version.audio_tracks,
    subtitle_tracks: version.subtitle_tracks,
    container: version.container,
  }
}
