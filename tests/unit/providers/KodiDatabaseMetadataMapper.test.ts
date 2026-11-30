import { describe, expect, it } from 'vitest'
import { KodiDatabaseMetadataMapper } from '@main/providers/kodi/KodiDatabaseMetadataMapper'
import type { KodiMovieWithDetails, KodiEpisodeWithDetails } from '@main/providers/kodi/KodiDatabaseSchema'
import type { KodiMusicAlbumResult, KodiMusicSongResult } from '@main/providers/kodi/KodiMusicDatabaseSchema'

describe('shared Kodi database metadata', () => {
  const local = new KodiDatabaseMetadataMapper('local-source', 'kodi-local', () => 90000000)
  const remote = new KodiDatabaseMetadataMapper('remote-source', 'kodi-mysql')
  const movie = {
    idMovie: 1, idFile: 2, title: 'Film', year: 2024, runtime: 2, videoWidth: 1920, videoHeight: 1080,
    videoCodec: 'h264', audioCodec: 'aac', audioChannels: 2, filepath: 'C:/media/', filename: 'film.mkv',
    posterUrl: 'C:/art/film.jpg', tmdbId: '42',
  } as KodiMovieWithDetails

  it('retains provider identities, duration, local size evidence and remote artwork semantics', () => {
    const tracks = [{ idFile: 2, codec: 'aac', channels: 2, language: 'eng' }]
    const a = local.convertMovieToMetadata(movie, tracks)
    const b = remote.convertMovieToMetadata(movie, tracks)
    expect(a).toMatchObject({ providerId: 'local-source', providerType: 'kodi-local', itemId: 'movie_1', duration: 120000, fileSize: 90000000, videoBitrate: 5400, tmdbId: 42 })
    expect(a.audioTracks?.[0]).toMatchObject({ language: 'eng', bitrate: 570 })
    expect(a.posterUrl).toContain('local-artwork://')
    expect(b).toMatchObject({ providerId: 'remote-source', providerType: 'kodi-mysql', duration: 120000, posterUrl: movie.posterUrl })
    expect(b).not.toHaveProperty('fileSize')
    expect(b).not.toHaveProperty('videoBitrate')
    expect(b.audioTracks?.[0]).toMatchObject({ language: 'eng', bitrate: 256 })
  })

  it('preserves episode identity and season artwork priority', () => {
    const episode = { ...movie, idEpisode: 9, seasonNumber: 2, episodeNumber: 3, showTitle: 'Show', videoDuration: 60, seasonPosterUrl: 'https://example.com/season.jpg', showPosterUrl: 'https://example.com/show.jpg' } as unknown as KodiEpisodeWithDetails
    for (const mapper of [local, remote]) {
      expect(mapper.convertEpisodeToMetadata(episode)).toMatchObject({ itemId: 'episode_9', seriesTitle: 'Show', seasonNumber: 2, episodeNumber: 3, duration: 60000, posterUrl: episode.seasonPosterUrl })
    }
  })

  it('preserves album classifications, music identifiers, disc/track coordinates and moods', () => {
    const album = { idAlbum: 3, strAlbum: 'Album', strType: 'ep', strArtistDisp: 'Artist', strMusicBrainzAlbumID: 'album-id' } as KodiMusicAlbumResult
    const song = { idSong: 4, strTitle: 'Track', iTrack: 65538, iDuration: 120, strFileName: 'song.flac', strPath: 'C:/music/', mood: 'Calm / Happy' } as KodiMusicSongResult
    for (const mapper of [local, remote]) {
      expect(mapper.convertToMusicAlbum(album, 5)).toMatchObject({ album_type: 'ep', musicbrainz_id: 'album-id', artist_id: 5 })
      expect(mapper.convertToMusicTrack(song, 3, 5)).toMatchObject({ album_id: 3, artist_id: 5, disc_number: 1, track_number: 2, duration: 120000, audio_codec: 'flac', is_lossless: true, mood: '["Calm","Happy"]' })
    }
  })
})
