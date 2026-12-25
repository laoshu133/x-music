import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'
import { recommendationSongs } from '@/lib/core/recommendations'
import { getQQPlaylistDetail, getQQUserPlaylists } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { ProtocolError } from './protocol'

export const recommendations = [
  { id: 'qq_daily', name: '每日推荐', kind: 'daily' },
  { id: 'qq_guess', name: '猜你喜欢', kind: 'guess' },
] as const

type Snapshot = { songs: MusicInfo[]; image?: string }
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

function scope(account: AccountRecord) {
  if (account.qqAuthState !== 'active' || !account.qqCookie) throw new ProtocolError(50, 'QQ authorization required')
  return account.userId + ':' + createHash('sha256').update(account.qqCookie).digest('hex')
}

export function userLists(account: AccountRecord) {
  return cached(lists, scope(account), async () => {
    const result = await getQQUserPlaylists({ cookie: account.qqCookie, limit: 1000 })
    return result.list.filter(p => /^\d+$/.test(p.id))
  })
}

function detailKey(key: string, id: string, info?: QQPlaylistInfo) {
  return [key, id, info?.time, info?.total].join(':')
}

export async function remotePlaylist(account: AccountRecord, id: string, deadline?: number) {
  const key = scope(account)
  const rec = recommendations.find(p => p.id === id)
  const info = rec ? undefined : (await userLists(account)).find(p => 'qq_' + p.id === id)
  if (!rec && !info) throw new ProtocolError(70, 'Playlist not found')
  const value = await cached(details, detailKey(key, id, info), async () => {
    if (rec) return { songs: await recommendationSongs(account, rec.kind, 30, deadline) }
    const detail = await getQQPlaylistDetail(info!.id)
    return { songs: detail.list, image: detail.info.img }
  })
  return { ...value, info, name: rec?.name ?? info!.name }
}

// QQ's reported total may include unavailable songs. Bound cold-start work for large libraries.
export async function previewPlaylists(account: AccountRecord, qq: QQPlaylistInfo[], lazy: boolean) {
  const result = new Map<string, Snapshot>()
  const key = scope(account)
  const ids: string[] = []
  const infoById = new Map(qq.map(p => ['qq_' + p.id, p]))
  for (const id of [...recommendations.map(p => p.id), ...qq.map(p => 'qq_' + p.id)]) {
    const info = infoById.get(id)
    const hit = details.get(detailKey(key, id, info))
    if (hit?.ready && hit.expires > Date.now()) result.set(id, hit.ready)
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
