import { editPlaylist } from '@/lib/core/playlists'
import { favoriteTimes } from '@/lib/core/favorites'
import { loadOrFetchVirtualSong, resolveSongVirtualId } from '@/lib/core/track-mapping'
import { isPlaylistRef, playlistPage } from '@/lib/core/playlist-library'
import { PlaylistError } from '@/lib/core/playlist-scope'
import { decodeVirtualId, playlistVirtualId, type VirtualId } from '../virtual-ids'
import { extractItemId, extractPlaylistId } from '../local-route-patterns'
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
    const page = requestPageParams(url)
    const { songs, total } = await playlistPage(account, decoded, page, search)
    const stars = favoriteTimes(account)
    return Response.json({
      Items: songs.map((song, index) => ({
        ...songToEmbyItem(song, playlistId, stars.has(song.songmid), account),
        PlaylistItemId: search ? undefined : String(page.startIndex + index),
      })),
      TotalRecordCount: total,
    })
  } catch (error) {
    if (error instanceof PlaylistError) return Response.json({ error: error.message }, { status: error.reason === 'missing' ? 404 : 428 })
    throw error
  }
}

export function playlistMutationError(error: unknown) {
  if (error instanceof PlaylistError) return Response.json({ error: error.message }, {
    status: error.reason === 'authorization' ? 428 : error.reason === 'missing' ? 404 : 403,
  })
  return Response.json({ error: 'QQ playlist change failed' }, { status: 502 })
}

export async function handlePlaylistMutationRequest(request: Request, path: string): Promise<Response> {
  const account = authorizedLocalAccount(request)
  if (!account) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const create = /^\/Playlists\/?$/i.test(path)
  const items = extractPlaylistId(path)
  const ref = decodeVirtualId(items ?? extractItemId(path) ?? '')
  if (!create && ref?.kind !== 'qq-playlist') return playlistMutationError(new PlaylistError('readonly'))
  const query = new URL(request.url).searchParams
  const body = request.headers.get('content-type')?.includes('application/json')
    ? await request.json().catch(() => null) : {}
  if (!body || typeof body !== 'object') return Response.json({ error: 'Invalid body' }, { status: 400 })
  const name = query.get('Name') ?? query.get('name') ?? body.Name
  const ids = query.get('Ids') ?? query.get('ids') ?? body.Ids ?? []
  const add = Array.isArray(ids) ? ids : typeof ids === 'string' ? ids.split(',').filter(Boolean) : [null]
  const remove = (query.get('EntryIds') ?? query.get('entryIds') ?? '').split(',').filter(Boolean)
  if ((create && (typeof name !== 'string' || !name.trim())) || add.length > 1000 ||
    add.some(id => typeof id !== 'string') || remove.some(id => !/^\d+$/.test(id)) ||
    (request.method === 'DELETE' && (!remove.length || add.length))) {
    return Response.json({ error: 'Invalid playlist parameters' }, { status: 400 })
  }
  const metadata = !create && !items && request.method === 'POST'
  if (metadata && ((name !== undefined && typeof name !== 'string') ||
    (body.Overview !== undefined && typeof body.Overview !== 'string') || add.length || remove.length)) {
    return Response.json({ error: 'Invalid playlist metadata' }, { status: 400 })
  }
  if ((!create && !items && !metadata) || (request.method !== 'DELETE' && remove.length) ||
    body.IsPublic || query.get('IsPublic') === 'true' || (!metadata && body.Overview)) {
    return playlistMutationError(new PlaylistError('unsupported'))
  }
  try {
    const songs = []
    for (const key of add) {
      const song = await resolveSongVirtualId(key, account)
      const stored = song && await loadOrFetchVirtualSong(song.songmid)
      if (!stored) throw new PlaylistError('missing')
      songs.push(stored.song)
    }
    const id = await editPlaylist(account, {
      id: ref?.kind === 'qq-playlist' ? ref.id : undefined, name: metadata || create ? name : undefined,
      comment: metadata ? body.Overview : undefined, add: songs, remove: remove.map(Number),
    })
    return create ? Response.json({ Id: playlistVirtualId(id) }) : new Response(null, { status: 204 })
  } catch (error) {
    return playlistMutationError(error)
  }
}
