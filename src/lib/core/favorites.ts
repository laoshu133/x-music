import type { AccountRecord } from '@/lib/db/accounts'
import { getQQFavoriteSongs, setQQFavoriteSong } from '@/lib/qq/favorites'
import type { MusicInfo } from '@/lib/types'
import { connected } from './account-scope'
import { dedupeSongs, parseTimeMs, readNestedRawValue } from './shared'
import { patchResource, peekResource, readResource, schedule, serializeWrite, type Priority } from './resources'
import { loadOrFetchVirtualSong } from './track-mapping'
import { rememberSongs } from './virtual-store'

export function readFavorites(account: AccountRecord, priority: Priority = 'foreground') {
  return readResource(account, 'favorites', async request => {
    const page = (page: number) => request(() => getQQFavoriteSongs({ cookie: account.qqCookie, page, limit: 100 }))
    const first = await page(1)
    const pages = first.allPage ?? Math.ceil(first.total / first.limit)
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(i + 2)))
    return dedupeSongs([first, ...rest].flatMap(p => p.list))
  }, { priority })
}

function snapshot(account: AccountRecord) {
  return connected(account) ? peekResource<MusicInfo[]>(account, 'favorites') : undefined
}

export function cachedFavorites(account: AccountRecord) {
  return snapshot(account)?.value ?? []
}

export function favoriteTimes(account: AccountRecord) {
  const hit = snapshot(account)
  const times = new Map<string, string>()
  if (!hit) return times
  for (const song of hit.value) {
    const added = parseTimeMs(readNestedRawValue(song.raw, ['favoriteTime', 'favTime', 'fav_time', 'addTime', 'add_time']))
    times.set(song.songmid, new Date(added > 0 && added < 8.64e15 ? added : hit.updatedAt).toISOString())
  }
  return times
}

export async function favoriteWindow(account?: AccountRecord, limit = Infinity) {
  const songs = connected(account) ? await readFavorites(account) : []
  if (account) rememberSongs(account, songs)
  return { items: limit >= songs.length ? songs : songs.slice(0, limit), total: songs.length }
}

export async function favoriteSongs(account: AccountRecord) {
  const { items } = await favoriteWindow(account)
  return items
}

export async function setSongFavorite(account: AccountRecord, song: MusicInfo, favorite: boolean) {
  await serializeWrite(account, async () => {
    await schedule(() => setQQFavoriteSong({
      cookie: account.qqCookie, songmid: song.songmid, favorited: favorite, raw: song.raw,
    }))
    patchResource<MusicInfo[]>(account, 'favorites', songs => {
      const rest = songs.filter(s => s.songmid !== song.songmid)
      return favorite ? [song, ...rest] : rest
    })
  })
}

export async function changeSongFavorite(account: AccountRecord, songmid: string, favorite: boolean, playlistId?: string) {
  if (!connected(account) || !/^[\w-]{1,128}$/.test(songmid)) return false
  const cached = cachedFavorites(account).find(song => song.songmid === songmid)
  const stored = cached ? { song: cached } : await loadOrFetchVirtualSong(songmid, playlistId)
  if (!stored) return false
  await setSongFavorite(account, stored.song, favorite)
  return true
}
