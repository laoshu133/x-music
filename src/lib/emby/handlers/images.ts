import { isPlaylistRef, playlistArtwork } from '@/lib/core/playlist-library'
import { albumArtworkUrl, emptyImageResponse, fetchVirtualImageResponse, getArtworkBySongId } from '@/lib/core/artwork'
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
    const tag = decodeClientVirtualId(new URL(request.url).searchParams.get('tag') ?? '')
    const legacyAlbumImage = looksLikeQQSongMid(itemId)
      ? albumArtworkUrl(itemId, tag?.kind === 'qq-song' ? tag.songmid : undefined) : undefined
    if (legacyAlbumImage) return fetchVirtualImageResponse(legacyAlbumImage, request)
    const songmid = localSongmidForExternalItemId(itemId, playerAccountForRequest(request)) ?? (looksLikeQQSongMid(itemId) ? itemId : undefined)
    if (!songmid) return emptyImageResponse()
    return getArtworkBySongId(request, songmid, undefined, playerAccountForRequest(request))
  }

  if (decoded.kind === 'qq-song') return getArtworkBySongId(request, decoded.songmid, decoded.playlistId, playerAccountForRequest(request))

  if (isPlaylistRef(decoded)) {
    const account = playerAccountForRequest(request)
    if (!account) return emptyImageResponse()
    return playlistArtwork(request, account, decoded).catch(() => emptyImageResponse())
  }

  const imageUrl = virtualImageUrl(decoded)
  if (!imageUrl) return emptyImageResponse()

  return fetchVirtualImageResponse(imageUrl, request)
}
