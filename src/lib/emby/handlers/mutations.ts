import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { forgetVirtualAlbum, forgetVirtualPlaylist, forgetVirtualSong, loadVirtualPlaylist } from '../virtual-store'
import { getRemoteMapping, upsertRemoteMapping } from '@/lib/db/remote-mappings'
import { deleteEmbyItems, searchEmbyPlaylistByName } from '../upstream-api'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import type { AccountRecord } from '@/lib/db/accounts'
import { hasUpstreamEmbyConfigured } from '../auth'
import { extractItemId, extractPlaylistId } from '../local-route-patterns'
import { authorizedLocalAccount } from './auth'
import { remoteIdForVirtualItem, remoteMappingForVirtualItem, forgetRemoteMappingForVirtualItem } from './track-mapping'

export async function handleItemsDeleteRequest(request: Request, embyPath: string): Promise<Response> {
  const ids = deleteRequestIds(request, embyPath)
  if (ids.length === 0) {
    return Response.json({ error: 'Missing item ids' }, { status: 400 })
  }

  const upstreamIds: string[] = []
  const account = authorizedLocalAccount(request)
  for (const id of ids) {
    const decoded = decodeVirtualId(id)
    if (decoded) {
      const mapping = remoteMappingForVirtualItem(decoded, account)
      const remoteId = mapping?.remoteId
      forgetVirtualItem(decoded)
      forgetRemoteMappingForVirtualItem(decoded, mapping)
      if (remoteId) upstreamIds.push(remoteId)
    } else {
      upstreamIds.push(id)
    }
  }

  try {
    await deleteEmbyItems(upstreamIds, { account, token: account?.embyAccessToken })
  } catch (error) {
    return embyDeleteFailureResponse(error)
  }

  return new Response(null, { status: 204 })
}

function embyDeleteFailureResponse(error: unknown): Response {
  const detail = error instanceof Error ? error.message : String(error)
  return Response.json({
    error: '无法删除 Emby 歌单',
    message: '上游 Emby 拒绝了删除请求，歌单没有被删除。',
    detail,
    actionable: '请确认当前 Emby 用户有删除权限，歌单所在媒体库允许删除内容；如果刚调整过权限，请重新登录后再试。',
  }, { status: 502 })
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

export async function handlePlaylistItemsMutationRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const playlistId = extractPlaylistId(embyPath)
  if (!playlistId) return undefined
  const decoded = decodeVirtualId(playlistId)
  if (!decoded || decoded.kind !== 'qq-playlist') return undefined

  const account = authorizedLocalAccount(request)
  if (!hasUpstreamEmbyConfigured(account)) return undefined

  const playlist = loadVirtualPlaylist(decoded.id)
  const mappedPlaylistId = getRemoteMapping({ userId: account?.userId, localType: 'playlist', localKey: `qq:${decoded.id}`, remote: 'emby' })?.remoteId
    ?? (playlist ? await searchEmbyPlaylistByName(playlist.name, { account }).catch(() => undefined) : undefined)
  if (!mappedPlaylistId) return undefined
  upsertRemoteMapping({ userId: account?.userId, localType: 'playlist', localKey: `qq:${decoded.id}`, remote: 'emby', remoteId: mappedPlaylistId, raw: playlist })

  const rewritten = await rewritePlaylistItemsMutationRequest(request, account)
  return proxyToUpstreamEmby(rewritten, `/Playlists/${encodeURIComponent(mappedPlaylistId)}/Items`)
}

async function rewritePlaylistItemsMutationRequest(request: Request, account?: AccountRecord): Promise<Request> {
  const incomingUrl = new URL(request.url)
  const rewrittenUrl = new URL(request.url)
  for (const key of ['Ids', 'ids']) {
    const value = incomingUrl.searchParams.get(key)
    if (!value) continue
    rewrittenUrl.searchParams.set(key, mapPlaylistItemIds(value, account))
  }

  const headers = new Headers(request.headers)
  const contentType = headers.get('content-type') ?? ''
  const method = request.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD') {
    return new Request(rewrittenUrl, { method, headers })
  }

  if (contentType.toLowerCase().includes('application/json')) {
    const body = await request.clone().json().catch(() => undefined)
    const rewrittenBody = rewritePlaylistItemsBody(body, account)
    return new Request(rewrittenUrl, {
      method,
      headers,
      body: rewrittenBody === undefined ? undefined : JSON.stringify(rewrittenBody),
    })
  }

  return new Request(rewrittenUrl, {
    method,
    headers,
    body: request.body,
    duplex: request.body ? 'half' : undefined,
  } as RequestInit & { duplex?: 'half' })
}

function rewritePlaylistItemsBody(value: unknown, account?: AccountRecord): unknown {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => rewritePlaylistItemsBody(item, account))
  const result: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  for (const key of ['Ids', 'ids', 'ItemIds', 'itemIds']) {
    const raw = result[key]
    if (typeof raw === 'string') result[key] = mapPlaylistItemIds(raw, account)
    else if (Array.isArray(raw)) result[key] = raw.map(item => typeof item === 'string' ? mapPlaylistItemId(item, account) : item)
  }
  return result
}

function mapPlaylistItemIds(value: string, account?: AccountRecord): string {
  return value.split(',').map(item => mapPlaylistItemId(item.trim(), account)).filter(Boolean).join(',')
}

function mapPlaylistItemId(itemId: string, account?: AccountRecord): string {
  const decoded = decodeVirtualId(itemId)
  if (!decoded) return itemId
  return remoteIdForVirtualItem(decoded, account) ?? itemId
}
