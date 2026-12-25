import { isPlaylistRef, playlistPage } from '@/lib/core/playlist-library'
import { PlaylistError } from '@/lib/core/playlist-scope'
import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { extractPlaylistId } from '../local-route-patterns'
import { requestPageParams } from './pagination'
import { emptyItemsResponse } from './shared'
import { authorizedLocalAccount } from './auth'
import { songToEmbyItem } from './items'
import { parseIncludeTypes, shouldIncludePlaylistTracks } from './item-filters'

export async function handlePlaylistItemsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const playlistId = extractPlaylistId(embyPath)
  if (!playlistId) return undefined

  const decoded = decodeVirtualId(playlistId)
  if (!decoded) return undefined
  return handleVirtualPlaylistItemsRequest(request, decoded, playlistId)
}

export async function handleVirtualPlaylistItemsRequest(request: Request, decoded: VirtualId, playlistId: string): Promise<Response | undefined> {
  const url = new URL(request.url)
  const includeTypes = parseIncludeTypes(url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes') ?? '')
  if (!shouldIncludePlaylistTracks(includeTypes)) {
    return emptyItemsResponse()
  }
  if (!isPlaylistRef(decoded) && decoded.kind !== 'qq-album') return undefined
  const account = authorizedLocalAccount(request)
  if (!account) return emptyItemsResponse()
  const search = url.searchParams.get('SearchTerm') ?? url.searchParams.get('searchTerm') ?? url.searchParams.get('search')
  try {
    const { songs, total } = await playlistPage(account, decoded, requestPageParams(url), search)
    return Response.json({
      Items: songs.map(song => songToEmbyItem(song, playlistId, false, account)),
      TotalRecordCount: total,
    })
  } catch (error) {
    if (error instanceof PlaylistError) return Response.json({ error: error.message }, { status: error.reason === 'missing' ? 404 : 428 })
    throw error
  }
}
