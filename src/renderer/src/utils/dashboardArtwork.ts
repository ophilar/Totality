const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p'

export function getDashboardArtworkUrl(artworkUrl: string, width: number, height: number, pixelRatio: number): string {
  const targetWidth = Math.ceil(width * pixelRatio)
  const targetHeight = Math.ceil(height * pixelRatio)

  if (artworkUrl.startsWith('/')) {
    const size = Math.max(targetWidth, targetHeight) > 92 ? 'w185' : 'w92'
    return `${TMDB_IMAGE_BASE}/${size}${artworkUrl}`
  }

  const url = new URL(artworkUrl)

  if (url.hostname === 'image.tmdb.org') {
    const match = /^\/t\/p\/(?:original|w\d+)\/(.+)$/.exec(url.pathname)
    if (!match) return artworkUrl

    const size = Math.max(targetWidth, targetHeight) > 92 ? 'w185' : 'w92'
    url.pathname = `/t/p/${size}/${match[1]}`
    return url.href
  }

  if (!/^\/library\/metadata\/\d+\/thumb(?:\/\d+)?$/.test(url.pathname)) return artworkUrl

  const token = url.searchParams.get('X-Plex-Token')!

  const transcodeUrl = new URL('/photo/:/transcode', url.origin)
  transcodeUrl.searchParams.set('url', url.pathname)
  transcodeUrl.searchParams.set('width', String(targetWidth))
  transcodeUrl.searchParams.set('height', String(targetHeight))
  transcodeUrl.searchParams.set('minSize', '1')
  transcodeUrl.searchParams.set('X-Plex-Token', token)
  return transcodeUrl.href
}
