import { playlistScope, PlaylistError } from './playlist-scope'
import { radioPage } from './playlist-radio'
import { dedupePlaylists } from './shared'
import { isRecentlyUnplayableSong } from '@/lib/music-url/unplayable'
import type { AccountRecord } from '@/lib/db/accounts'
import { recommendationSongs } from '@/lib/core/recommendations'
import { getQQPlaylistDetail, getQQUserPlaylists } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'

export const recommendations = [
  { id: 'daily', name: '每日推荐', kind: 'daily' },
  { id: 'guess', name: '猜你喜欢', kind: 'guess' },
] as const

export type Snapshot = { songs: MusicInfo[]; image?: string }
type Item<T> = { expires: number; value: Promise<T>; ready?: T }

// Reuse the same provider snapshot for listing, artwork and detail. Never retain a raw cookie as a key.
const lists = new Map<string, Item<QQPlaylistInfo[]>>()
const details = new Map<string, Item<Snapshot>>()

function cached<T>(cache: Map<string, Item<T>>, key: string, load: () => Promise<T>) {
  const now = Date.now()
  for (const [k, item] of cache) if (item.expires <= now) cache.delete(k)
  const hit = cache.get(key)
  if (hit) return hit.value
  if (cache.size >= 96) cache.delete(cache.keys().next().value!)
  const value = load()
  const item: Item<T> = { expires: now + 120_000, value }
  cache.set(key, item)
  value.then(result => { item.ready = result }, () => {
    if (cache.get(key) === item) cache.delete(key)
  })
  return value
}

export function userLists(account: AccountRecord) {
  return cached(lists, playlistScope(account), async () => {
    const result = await getQQUserPlaylists({ cookie: account.qqCookie, limit: 1000 })
    return dedupePlaylists(result.list)
  })
}

// Public search results are available to the searching account without granting access to another user's lists.
const searches = new Map<string, { info: QQPlaylistInfo; expires: number }>()

export function rememberPlaylistSearch(account: AccountRecord, items: QQPlaylistInfo[]) {
  const key = playlistScope(account)
  for (const info of items) {
    if (searches.size >= 1000) searches.delete(searches.keys().next().value!)
    searches.set(key + ':' + info.id, { info, expires: Date.now() + 30 * 60_000 })
  }
}

export async function remoteInfo(account: AccountRecord, id: string) {
  const key = playlistScope(account)
  const list = lists.get(key)
  const owned = list && list.expires > Date.now() && list.ready?.find(p => p.id === id)
  if (owned) return owned
  const result = searches.get(key + ':' + id)
  if (result && result.expires > Date.now()) return result.info
  return (await userLists(account)).find(p => p.id === id)
}

export function currentSnapshot(account: AccountRecord, id: string, info?: QQPlaylistInfo) {
  const hit = details.get(detailKey(playlistScope(account), id, info))
  return hit && hit.expires > Date.now() ? hit.ready : undefined
}

function detailKey(key: string, id: string, info?: QQPlaylistInfo) {
  return [key, id, info?.time, info?.total].join(':')
}

export async function remotePlaylist(account: AccountRecord, id: string, deadline?: number) {
  const key = playlistScope(account)
  const rec = recommendations.find(p => p.id === id)
  const info = rec ? undefined : await remoteInfo(account, id)
  if (!rec && !info) throw new PlaylistError('missing')
  const value = await cached(details, detailKey(key, id, info), async () => {
    if (rec) {
      const songs = rec.kind === 'guess'
        ? (await radioPage(account, { startIndex: 0, limit: 30 }, deadline)).items
        : await recommendationSongs(account, rec.kind, 30, deadline)
      return { songs: songs.filter(song => !isRecentlyUnplayableSong(song)) }
    }
    const detail = await getQQPlaylistDetail(id)
    return { songs: detail.list, image: detail.info.img }
  })
  return { ...value, info }
}

// QQ's reported total may include unavailable songs. Bound cold-start work for large libraries.
export async function previewPlaylists(account: AccountRecord, qq: QQPlaylistInfo[], lazy: boolean) {
  const result = new Map<string, Snapshot>()
  const ids: string[] = []
  const infoById = new Map(qq.map(p => [p.id, p]))
  for (const id of [...recommendations.map(p => p.id), ...qq.map(p => p.id)]) {
    const info = infoById.get(id)
    const hit = currentSnapshot(account, id, info)
    if (hit) result.set(id, hit)
    else if (!lazy) ids.push(id)
  }
  if (!ids.length) return result
  const deadline = Date.now() + 3000
  let next = 0
  async function worker() {
    while (next < Math.min(ids.length, 32) && Date.now() < deadline) {
      const id = ids[next++]
      // Finish radio batching before the summary deadline so detail sees the same partial set.
      const value = await remotePlaylist(account, id, deadline - 300).catch(() => undefined)
      if (value) result.set(id, value)
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all(Array.from({ length: 4 }, worker)),
    new Promise<void>(resolve => { timer = setTimeout(resolve, 3000) }),
  ]).finally(() => clearTimeout(timer))
  return result
}
