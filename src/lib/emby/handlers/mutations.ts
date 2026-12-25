import { editPlaylist } from '@/lib/core/playlists'
import { decodeVirtualId } from '../virtual-ids'
import { extractItemId } from '../local-route-patterns'
import { authorizedLocalAccount } from './auth'
import { playlistMutationError } from './playlists'

export async function handleItemsDeleteRequest(request: Request, embyPath: string): Promise<Response> {
  const account = authorizedLocalAccount(request)
  if (!account) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const query = new URL(request.url).searchParams
  const id = (request.method === 'DELETE' ? extractItemId(embyPath) : query.get('Ids') ?? query.get('ids')) ?? ''
  if (!id || id.includes(',')) return Response.json({ error: 'Expected one playlist' }, { status: 400 })
  const item = decodeVirtualId(id)
  if (item?.kind !== 'qq-playlist') return Response.json({ error: 'Unsupported deletion' }, { status: 405 })
  try {
    await editPlaylist(account, { id: item.id, delete: true })
    return new Response(null, { status: 204 })
  } catch (error) {
    return playlistMutationError(error)
  }
}
