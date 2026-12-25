import { changeSongFavorite } from '@/lib/core/favorites'
import { resolveSongVirtualId } from '@/lib/core/track-mapping'
import { LOCAL_SERVER_ID } from './constants'
import { authorizedLocalAccount } from './auth'

export async function handleFavoriteItemMutationRequest(request: Request, embyPath: string, itemId: string, favorite: boolean): Promise<Response> {
  const account = authorizedLocalAccount(request)
  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded) {
    return Response.json({ error: 'Song not found' }, { status: 404 })
  }

  if (!account) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const changed = await changeSongFavorite(account, decoded.songmid, favorite, decoded.playlistId).catch(() => undefined)
  if (changed === undefined) return Response.json({ error: 'QQ favorite change failed' }, { status: 502 })
  if (!changed) return Response.json({ error: 'Virtual song not found' }, { status: 404 })
  return favoriteItemMutationResponse(itemId, favorite)
}

function favoriteItemMutationResponse(itemId: string, favorite: boolean): Response {
  return Response.json({
    PlaybackPositionTicks: 0,
    PlayCount: 0,
    IsFavorite: favorite,
    Played: false,
    Key: itemId,
    ItemId: itemId,
    ServerId: LOCAL_SERVER_ID,
  })
}

export function favoriteItemMutationState(request: Request, path: string): boolean {
  if (request.method === 'DELETE') return false
  return !/\/Delete$/i.test(path)
}
