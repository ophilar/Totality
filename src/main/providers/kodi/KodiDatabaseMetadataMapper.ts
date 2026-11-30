import type { AudioStreamInfo, MediaMetadata } from '../base/MediaProvider'
import type { MusicArtist, MusicAlbum, MusicTrack, AlbumType } from '../../types/database'
import { buildFilePath, convertKodiImageUrl, type KodiMovieWithDetails, type KodiEpisodeWithDetails } from './KodiDatabaseSchema'
import { parseTrackNumber, buildMusicFilePath, type KodiMusicArtistResult, type KodiMusicAlbumResult, type KodiMusicSongResult } from './KodiMusicDatabaseSchema'
import { isLosslessCodec, parseKodiMoodString, guessCodecFromExtension } from '../base/MusicScannerUtils'
import { normalizeVideoCodec, normalizeAudioCodec, normalizeResolution, normalizeHdrFormat, normalizeAudioChannels, hasObjectAudio } from '../../services/MediaNormalizer'
import { estimateAudioBitrate, calculateAudioBitrateFromFile, selectBestAudioTrack } from '../utils/ProviderUtils'

export interface KodiAudioStream {
  idFile: number
  codec: string | null
  channels: number | null
  language: string | null
}

/** Shared mapping for Kodi database rows; filesystem access remains provider-owned. */
export class KodiDatabaseMetadataMapper {
  constructor(
    private readonly sourceId: string,
    private readonly providerType: 'kodi-local' | 'kodi-mysql',
    private readonly getFileSize?: (filePath: string) => number,
  ) {}

  private artworkUrl(value: string | null | undefined): string | undefined {
    return this.providerType === 'kodi-local' ? convertKodiImageUrl(value) : value || undefined
  }

  private convertAudioStreams(
    streams: KodiAudioStream[] | undefined,
    title?: string,
    totalBitrate?: number,
    videoBitrate?: number
  ): AudioStreamInfo[] {
    if (!streams || streams.length === 0) return []

    // Try to calculate audio bitrate from file if we have the data
    const numTracks = streams.length
    const calculatedBitrate = (totalBitrate && videoBitrate)
      ? calculateAudioBitrateFromFile(totalBitrate, videoBitrate, numTracks)
      : 0

    return streams.map((stream, index) => {
      const hasObjAudio = hasObjectAudio(stream.codec, null, title, null)
      // Use calculated bitrate if reasonable, otherwise estimate
      let bitrate = calculatedBitrate
      if (bitrate <= 0 || bitrate > 20000) {
        bitrate = estimateAudioBitrate(stream.codec, stream.channels)
      }

      return {
        codec: normalizeAudioCodec(stream.codec) || 'Unknown',
        channels: normalizeAudioChannels(stream.channels, undefined) || 2,
        language: stream.language || undefined,
        isDefault: index === 0,
        bitrate,
        hasObjectAudio: hasObjAudio,
      }
    })
  }

  private calculateBitrate(fileSizeBytes: number, durationSeconds: number): number {
    if (!fileSizeBytes || !durationSeconds || durationSeconds <= 0) {
      return 0
    }
    // bitrate (kbps) = (file_size_bytes * 8) / duration_seconds / 1000
    return Math.round((fileSizeBytes * 8) / durationSeconds / 1000)
  }

  convertMovieToMetadata(movie: KodiMovieWithDetails, audioStreams?: KodiAudioStream[]): MediaMetadata {
    const filePath = buildFilePath(movie.filepath || '', movie.filename || '')

    // Normalize video/audio properties using shared normalizer
    const width = movie.videoWidth || 0
    const height = movie.videoHeight || 0
    const resolution = normalizeResolution(width, height)
    const hdrFormat = normalizeHdrFormat(movie.hdrType, undefined, undefined, undefined, undefined)
    const videoCodec = normalizeVideoCodec(movie.videoCodec)

    // Duration: prefer streamdetails (seconds), fall back to movie runtime (minutes)
    let durationSeconds = movie.videoDuration || 0
    if (!durationSeconds && movie.runtime && movie.runtime > 0) {
      durationSeconds = movie.runtime * 60 // minutes to seconds
    }
    const duration = durationSeconds > 0 ? durationSeconds * 1000 : undefined // to ms

    // Get actual file size and calculate total bitrate
    const fileSize = this.getFileSize?.(filePath) ?? 0
    const totalBitrate = this.calculateBitrate(fileSize, durationSeconds)
    // Estimate video portion (~90% of total)
    const videoBitrate = totalBitrate > 0 ? Math.round(totalBitrate * 0.90) : 0

    // Convert audio streams with object audio detection and calculated bitrate
    const audioTracks = this.convertAudioStreams(audioStreams, movie.title, totalBitrate, videoBitrate)

    // Find the best audio track (highest quality, prefer object audio)
    const bestAudio = selectBestAudioTrack(audioTracks.map((track, index) => ({ ...track, index: track.index ?? index, bitrate: track.bitrate ?? 0 })))
    const hasAnyObjectAudio = audioTracks.some(track => track.hasObjectAudio)

    const audioCodec = bestAudio?.codec || normalizeAudioCodec(movie.audioCodec) || undefined
    const audioChannels = bestAudio?.channels || normalizeAudioChannels(movie.audioChannels, undefined) || undefined
    const audioBitrate = bestAudio?.bitrate || undefined

    // Debug logging for year extraction
    const extractedYear = movie.year || undefined
    if (extractedYear) {
      console.log(`[${this.providerType === 'kodi-local' ? 'KodiLocalProvider' : 'KodiMySQLProvider'}] Movie "${movie.title}" - year from DB: ${extractedYear}`)
    } else {
      console.log(`[${this.providerType === 'kodi-local' ? 'KodiLocalProvider' : 'KodiMySQLProvider'}] Movie "${movie.title}" - no year in DB (c07: "${movie.c07_raw || ''}", premiered: "${movie.premiered_raw || ''}")`)
    }

    return {
      providerId: this.sourceId,
      providerType: this.providerType,
      itemId: `movie_${movie.idMovie}`,
      title: movie.title,
      sortTitle: movie.sortTitle || undefined,
      type: 'movie',
      year: extractedYear,
      imdbId: movie.imdbId || undefined,
      tmdbId: movie.tmdbId ? parseInt(movie.tmdbId, 10) : undefined,
      filePath,
      ...(this.getFileSize ? { fileSize: fileSize || undefined } : {}),
      duration,
      resolution,
      width: width || undefined,
      height: height || undefined,
      videoCodec: videoCodec || undefined,
      ...(this.getFileSize ? { videoBitrate: videoBitrate || undefined } : {}),
      hdrFormat: hdrFormat || undefined,
      audioCodec: audioCodec || undefined,
      audioChannels: audioChannels || undefined,
      audioBitrate: audioBitrate,
      hasObjectAudio: hasAnyObjectAudio,
      audioTracks: audioTracks.length > 0 ? audioTracks : undefined,
      posterUrl: this.artworkUrl(movie.posterUrl),
      backdropUrl: this.artworkUrl(movie.fanartUrl),
      tmdbRating: movie.rating || undefined,
      playCount: movie.playCount || 0,
      lastWatched: movie.lastPlayed || undefined,
    }
  }

  convertEpisodeToMetadata(episode: KodiEpisodeWithDetails, audioStreams?: KodiAudioStream[]): MediaMetadata {
    const filePath = buildFilePath(episode.filepath || '', episode.filename || '')

    // Normalize video/audio properties using shared normalizer
    const width = episode.videoWidth || 0
    const height = episode.videoHeight || 0
    const resolution = normalizeResolution(width, height)
    const hdrFormat = normalizeHdrFormat(episode.hdrType, undefined, undefined, undefined, undefined)
    const videoCodec = normalizeVideoCodec(episode.videoCodec)

    // Duration from streamdetails (seconds)
    const durationSeconds = episode.videoDuration || 0
    const duration = durationSeconds > 0 ? durationSeconds * 1000 : undefined // to ms

    // Get actual file size and calculate total bitrate
    const fileSize = this.getFileSize?.(filePath) ?? 0
    const totalBitrate = this.calculateBitrate(fileSize, durationSeconds)
    const videoBitrate = totalBitrate > 0 ? Math.round(totalBitrate * 0.90) : 0

    // Convert audio streams with object audio detection and calculated bitrate
    const audioTracks = this.convertAudioStreams(audioStreams, episode.title, totalBitrate, videoBitrate)

    // Find the best audio track
    const bestAudio = selectBestAudioTrack(audioTracks.map((track, index) => ({ ...track, index: track.index ?? index, bitrate: track.bitrate ?? 0 })))
    const hasAnyObjectAudio = audioTracks.some(track => track.hasObjectAudio)

    const audioCodec = bestAudio?.codec || normalizeAudioCodec(episode.audioCodec) || undefined
    const audioChannels = bestAudio?.channels || normalizeAudioChannels(episode.audioChannels, undefined) || undefined
    const audioBitrate = bestAudio?.bitrate || undefined

    return {
      providerId: this.sourceId,
      providerType: this.providerType,
      itemId: `episode_${episode.idEpisode}`,
      title: episode.title,
      sortTitle: episode.showSortTitle || undefined,
      type: 'episode',
      seriesTitle: episode.showTitle,
      seasonNumber: episode.seasonNumber || undefined,
      episodeNumber: episode.episodeNumber || undefined,
      imdbId: episode.showImdbId || undefined,
      filePath,
      ...(this.getFileSize ? { fileSize: fileSize || undefined } : {}),
      duration,
      resolution,
      width: width || undefined,
      height: height || undefined,
      videoCodec: videoCodec || undefined,
      ...(this.getFileSize ? { videoBitrate: videoBitrate || undefined } : {}),
      hdrFormat: hdrFormat || undefined,
      audioCodec: audioCodec || undefined,
      audioChannels: audioChannels || undefined,
      audioBitrate: audioBitrate,
      hasObjectAudio: hasAnyObjectAudio,
      audioTracks: audioTracks.length > 0 ? audioTracks : undefined,
      episodeThumbUrl: this.artworkUrl(episode.thumbUrl),
      posterUrl: this.artworkUrl(episode.seasonPosterUrl) || this.artworkUrl(episode.showPosterUrl),
      seasonPosterUrl: this.artworkUrl(episode.seasonPosterUrl),
      playCount: episode.playCount || 0,
      lastWatched: episode.lastPlayed || undefined,
    }
  }

  convertToMusicArtist(item: KodiMusicArtistResult): MusicArtist {
    return {
      source_id: this.sourceId,
      source_type: this.providerType,
      library_id: 'music',
      provider_id: String(item.idArtist),
      name: item.strArtist,
      sort_name: item.strSortName || undefined,
      musicbrainz_id: item.strMusicBrainzArtistID || undefined,
      genres: item.strGenres || undefined,
      biography: item.strBiography || undefined,
      thumb_url: this.artworkUrl(item.thumbUrl),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
  }

  convertToMusicAlbum(item: KodiMusicAlbumResult, artistId?: number): MusicAlbum {
    // Map Kodi album types to our AlbumType
    const kodiType = (item.strType || '').toLowerCase()
    let albumType: AlbumType | undefined = undefined
    if (kodiType === 'album') albumType = 'album'
    else if (kodiType === 'ep') albumType = 'ep'
    else if (kodiType === 'single') albumType = 'single'
    else if (kodiType === 'compilation') albumType = 'compilation'
    else if (kodiType === 'live') albumType = 'live'
    else if (kodiType === 'soundtrack') albumType = 'soundtrack'
    else if (kodiType) albumType = 'unknown'

    return {
      source_id: this.sourceId,
      source_type: this.providerType,
      library_id: 'music',
      provider_id: String(item.idAlbum),
      artist_id: artistId,
      artist_name: item.strArtistDisp || 'Unknown Artist',
      title: item.strAlbum,
      // Note: year field removed for compatibility with older Kodi database versions
      musicbrainz_id: item.strMusicBrainzAlbumID || undefined,
      musicbrainz_release_group_id: item.strReleaseGroupMBID || undefined,
      genres: item.strGenres || undefined,
      studio: item.strLabel || undefined,
      album_type: albumType,
      thumb_url: this.artworkUrl(item.thumbUrl),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
  }

  convertToMusicTrack(item: KodiMusicSongResult, albumId?: number, artistId?: number): MusicTrack {
    const { disc, track } = parseTrackNumber(item.iTrack)
    const filePath = buildMusicFilePath(item.strPath, item.strFileName)
    const audioCodec = guessCodecFromExtension(item.strFileName)
    const lossless = isLosslessCodec(audioCodec)

    return {
      source_id: this.sourceId,
      source_type: this.providerType,
      library_id: 'music',
      provider_id: String(item.idSong),
      album_id: albumId,
      artist_id: artistId,
      album_name: item.albumTitle || undefined,
      artist_name: item.artistDisp || 'Unknown Artist',
      title: item.strTitle,
      track_number: track,
      disc_number: disc,
      duration: item.iDuration ? item.iDuration * 1000 : undefined, // Kodi stores seconds, we want ms
      file_path: filePath,
      audio_codec: audioCodec,
      is_lossless: lossless,
      is_hi_res: false, // Will be updated by FFprobe if available
      musicbrainz_id: item.strMusicBrainzTrackID || undefined,
      mood: parseKodiMoodString(item.mood),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
  }
}
