import { getTrack } from '@/lib/cache/store'
import { emptyImageResponse, fetchVirtualImageResponse, getArtworkBySongId } from '@/lib/core/artwork'
import { qqArtworkUrl } from '@/lib/qq/artwork'
import { db } from '@/lib/db'
import { loadVirtualAlbumSongs, loadVirtualSong } from '../virtual-store'
import { extractImageItemId } from '../local-route-patterns'
import {
  virtualImageUrl,
  decodeClientVirtualId,
  looksLikeQQSongMid,
  isMusicLibraryId,
} from './shared'
import { playerAccountForRequest, findAccountByLocalUserId } from './auth'
import { localSongmidForExternalItemId } from './track-mapping'

export async function handleImageRequest(request: Request, embyPath: string): Promise<Response> {
  const itemId = extractImageItemId(embyPath)
  if (!itemId) return emptyImageResponse()
  if (isMusicLibraryId(itemId)) return emptyImageResponse()
  if (/^\/Users\/[^/]+\/Images\//i.test(embyPath) && findAccountByLocalUserId(itemId)) return emptyImageResponse()

  const decoded = decodeClientVirtualId(itemId)
  if (!decoded) {
    const legacyAlbumImage = legacyQQAlbumImageUrl(request, itemId)
    if (legacyAlbumImage) return fetchVirtualImageResponse(legacyAlbumImage, request)
    const songmid = localSongmidForExternalItemId(itemId, playerAccountForRequest(request)) ?? (looksLikeQQSongMid(itemId) ? itemId : undefined)
    if (!songmid) return emptyImageResponse()
    return getArtworkBySongId(request, songmid)
  }

  if (decoded.kind === 'qq-song') return getArtworkBySongId(request, decoded.songmid, decoded.playlistId)

  const imageUrl = virtualImageUrl(decoded)
  if (!imageUrl) return emptyImageResponse()

  return fetchVirtualImageResponse(imageUrl, request)
}

function legacyQQAlbumImageUrl(request: Request, albumId: string): string | undefined {
  if (!looksLikeQQSongMid(albumId)) return undefined
  const tag = new URL(request.url).searchParams.get('tag')
  const taggedSong = tag ? decodeClientVirtualId(tag) : undefined
  if (taggedSong?.kind === 'qq-song') {
    const song = loadVirtualSong(taggedSong.songmid)?.song ?? getTrack('tx', taggedSong.songmid)
    if (song?.albumId === albumId) return qqArtworkUrl(albumId)
  }
  const albumSongs = loadVirtualAlbumSongs(albumId)
  if (albumSongs.length) return albumSongs.find(song => song.img)?.img ?? qqArtworkUrl(albumId)
  const knownAlbum = db.prepare("SELECT 1 FROM tracks WHERE source = 'tx' AND album_id = ? LIMIT 1").get(albumId)
  if (knownAlbum && !getTrack('tx', albumId)) return qqArtworkUrl(albumId)
}
