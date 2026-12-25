import { Webdav } from '@/lib/webdav/webdav'
import { mediaAccount, mediaPaths } from './storage'
import { getTrack } from '@/lib/cache/store'
import { qqArtworkUrl } from '@/lib/qq/artwork'
import { db } from '@/lib/db'
import { loadVirtualAlbumSongs, loadVirtualSong } from './virtual-store'
import { cachedResourceResponse } from '@/lib/cache/resources'
import type { AccountRecord } from '@/lib/db/accounts'
import { qqArtworkHeaders } from '@/lib/qq/artwork'
import type { MusicInfo } from '@/lib/types'
import { markRequestSource } from '@/lib/request-log'
import { loadOrFetchVirtualSong } from './track-mapping'

export function emptyImageResponse(): Response {
  return new Response(null, { status: 204, headers: { 'x-x-music-source': 'local' } })
}

export async function getTrackArtwork(request: Request, song: MusicInfo, identity: AccountRecord): Promise<Response> {
  const account = mediaAccount(identity)
  if (song.img) {
    const response = await fetchVirtualImageResponse(song.img, request)
    if (response.status === 200 || response.status === 206) return response
    await response.body?.cancel()
  }
  if (account.webdavDsn) {
    const dav = new Webdav(account.webdavDsn)
    for (const path of mediaPaths(song).covers) {
      const image = await dav.read(path, request).catch(() => undefined)
      if (image) return image
    }
  }
  return emptyImageResponse()
}

export async function getArtworkBySongId(
  request: Request,
  songmid: string,
  playlistId?: string,
  account?: AccountRecord,
) {
  if (!account) return emptyImageResponse()
  mediaAccount(account)
  const stored = await loadOrFetchVirtualSong(songmid, playlistId)
  return stored ? getTrackArtwork(request, stored.song, account) : emptyImageResponse()
}

export async function fetchVirtualImageResponse(imageUrl: string, request: Request): Promise<Response> {
  const cached = await cachedResourceResponse({
    source: 'tx',
    resourceType: 'image',
    url: imageUrl,
    headers: qqArtworkHeaders,
    timeoutMs: 10_000,
  }).catch(() => undefined)
  if (!cached) return emptyImageResponse()

  cached.completion?.catch(() => undefined)
  if (request.method === 'HEAD') {
    void cached.response.body?.cancel().catch(() => undefined)
    return markRequestSource(new Response(null, cached.response), 'local')
  }
  return markRequestSource(cached.response, 'local')
}

export function albumArtworkUrl(albumId: string, taggedSongMid?: string): string | undefined {
  if (taggedSongMid) {
    const song = loadVirtualSong(taggedSongMid)?.song ?? getTrack('tx', taggedSongMid)
    if (song?.albumId === albumId) return qqArtworkUrl(albumId)
  }
  const albumSongs = loadVirtualAlbumSongs(albumId)
  if (albumSongs.length) return albumSongs.find((song) => song.img)?.img ?? qqArtworkUrl(albumId)
  const knownAlbum = db.prepare("SELECT 1 FROM tracks WHERE source = 'tx' AND album_id = ? LIMIT 1").get(albumId)
  if (knownAlbum && !getTrack('tx', albumId)) return qqArtworkUrl(albumId)
}
