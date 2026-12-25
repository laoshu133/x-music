import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { forgetVirtualAlbum, forgetVirtualPlaylist, forgetVirtualSong } from '../virtual-store'
import { extractItemId } from '../local-route-patterns'

export async function handleItemsDeleteRequest(request: Request, embyPath: string): Promise<Response> {
  const ids = deleteRequestIds(request, embyPath)
  if (!ids.length) return Response.json({ error: 'Missing item ids' }, { status: 400 })
  const items = ids.map(decodeVirtualId)
  if (items.some(item => !item)) return Response.json({ error: 'Unknown item' }, { status: 404 })
  if (items.some(item => item?.kind === 'private-playlist')) {
    return Response.json({ error: 'Read-only playlist' }, { status: 405 })
  }
  for (const item of items) if (item) forgetVirtualItem(item)
  return new Response(null, { status: 204 })
}

function deleteRequestIds(request: Request, embyPath: string): string[] {
  if (request.method === 'DELETE') {
    const itemId = extractItemId(embyPath)
    return itemId ? [itemId] : []
  }
  const url = new URL(request.url)
  const raw = url.searchParams.get('Ids') ?? url.searchParams.get('ids') ?? ''
  return raw.split(',').map(id => id.trim()).filter(Boolean)
}

function forgetVirtualItem(decoded: VirtualId): void {
  if (decoded.kind === 'qq-song') {
    forgetVirtualSong(decoded.songmid)
  } else if (decoded.kind === 'qq-playlist') {
    forgetVirtualPlaylist(decoded.id)
  } else if (decoded.kind === 'qq-album') {
    forgetVirtualAlbum(decoded.id)
  }
}
