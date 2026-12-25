import { db } from '@/lib/db'
import { getTrack } from '@/lib/cache/store'
import { accountScope } from './account-scope'
import { type CachedValue, readCachedValue, dedupeSongs } from './shared'
import { loadVirtualSong, rememberVirtualSong } from './virtual-store'
import { enqueueArchiveAndSyncForSong, loadOrFetchVirtualSong, trackRecordToMusicInfo } from './track-mapping'
import type { AccountRecord } from '@/lib/db/accounts'
import { completeFavoriteSyncAttempt, getFavoriteStatusForAccount, listLocalFavorites, setLocalFavorite } from '@/lib/db/favorites'
import { getQQFavoriteSongs, getQQSongDetail, recordFavoriteSyncFailure, setQQFavoriteSong } from '@/lib/qq'
import { readQQSongId } from '@/lib/qq/lyrics'
import type { MusicInfo } from '@/lib/types'

export async function setSongFavorite(account: AccountRecord, song: MusicInfo, favorite: boolean, playlistId?: string) {
  const { userId, qqCookie } = account
  const online = account.qqAuthState === 'active' && qqCookie
  if (online && readQQSongId(song) === undefined) {
    const detail = await getQQSongDetail(song.songmid).catch(() => undefined)
    if (detail) {
      song = detail
      rememberVirtualSong(song, playlistId)
    }
  }
  const previous = getFavoriteStatusForAccount(song.source, song.songmid, userId)
  if (previous.desiredState === (favorite ? 'favorite' : 'unfavorite') && previous.syncState !== 'failed') return
  remoteCache.delete(accountScope(account))
  const record = setLocalFavorite(song, favorite, userId)
  if (favorite && !previous.favorite) enqueueArchiveAndSyncForSong(account, song, 'favorite', playlistId)
  if (!online) return
  try {
    await setQQFavoriteSong({ cookie: qqCookie, songmid: song.songmid, favorited: favorite, raw: song.raw })
    completeFavoriteSyncAttempt(userId, song.source, song.songmid, record.desiredState)
  } catch (error) {
    recordFavoriteSyncFailure({ userId, record, error })
  }
}

// Reuse the latest QQ snapshot for details without contacting QQ on blank searches.
// Local intent always wins, including a pending removal or a failed write.
const snapshots = new Map<string, { scope: string; times: Map<string, string>; expires: number }>()

export function favoriteTimes(account: AccountRecord) {
  const snapshot = snapshots.get(account.userId)
  const valid = snapshot && snapshot.scope === accountScope(account) && account.qqAuthState === 'active' && snapshot.expires > Date.now()
  if (!valid) snapshots.delete(account.userId)
  const times = new Map(valid ? snapshot.times : undefined)
  for (const item of listLocalFavorites(account.userId)) {
    if (item.desiredState === 'favorite') times.set(item.songmid, item.updatedAt)
    else times.delete(item.songmid)
  }
  return times
}

export async function changeSongFavorite(account: AccountRecord, songmid: string, favorite: boolean, playlistId?: string) {
  const stored = favorite ? await loadOrFetchVirtualSong(songmid, playlistId) : loadVirtualSong(songmid)
  if (stored) {
    await setSongFavorite(account, stored.song, favorite, playlistId ?? stored.playlistId)
    return true
  }
  if (favorite) return false
  const track = getTrack('tx', songmid)
  if (track) setLocalFavorite(trackRecordToMusicInfo(track), false, account.userId)
  return true
}

type RemoteFavorites = { items: MusicInfo[]; rawCount: number; complete: boolean }
const remoteCache = new Map<string, CachedValue<RemoteFavorites>>()
const totals = new Map<string, number>()

async function remoteFavorites(cookie: string, limit: number): Promise<RemoteFavorites> {
  const pageSize = 100
  const first = await getQQFavoriteSongs({ cookie, page: 1, limit: pageSize }).catch(() => undefined)
  if (!first) return { items: [], rawCount: 0, complete: false }

  const total = first.total
  const allPage = first.allPage ?? Math.ceil(total / first.limit)
  const requestedPages = Math.min(allPage, Math.ceil((Number.isFinite(limit) ? limit : total) / pageSize))
  const complete = !Number.isFinite(limit) || requestedPages >= allPage
  const remainingPages = Array.from({ length: Math.max(requestedPages - 1, 0) }, (_, index) => index + 2)
  const pageResults = await mapWithConcurrency(remainingPages, 4, async (page) => {
    return getQQFavoriteSongs({ cookie, page, limit: pageSize }).catch(() => undefined)
  })
  const songs = [
    ...first.list,
    ...pageResults
      .filter((result): result is NonNullable<typeof first> => Boolean(result))
      .flatMap(result => result.list),
  ]

  return { items: dedupeSongs(songs), rawCount: songs.length, complete: complete && pageResults.every(Boolean) }
}

// Cache provider data only. Always overlay the latest local intent, including pending removals.
export async function favoriteWindow(account?: AccountRecord, limit = Infinity, cached = false) {
  if (!account) return { items: [], total: 0 }
  const scope = accountScope(account)
  const fetch = () => remoteFavorites(account.qqCookie, limit)
  const online = account.qqAuthState === 'active' && account.qqCookie
  if (remoteCache.size >= 96) remoteCache.delete(remoteCache.keys().next().value!)
  const remote = !online ? { items: [], rawCount: 0, complete: true }
    : cached && limit === Infinity ? await readCachedValue(remoteCache, scope, fetch) : await fetch()
  const merged = new Map(remote.items.map(song => [song.songmid, song]))
  if (remote.complete && online) {
    const now = new Date().toISOString()
    const times = new Map([...merged.keys()].map(mid => [mid, now]))
    for (const [key, snapshot] of snapshots) if (snapshot.expires <= Date.now()) snapshots.delete(key)
    snapshots.set(account.userId, { scope, times, expires: Date.now() + 300_000 })
  }
  for (const song of listLocalFavorites(account.userId)) {
    if (song.desiredState === 'favorite') merged.set(song.songmid, song)
    else merged.delete(song.songmid)
  }
  const items = [...merged.values()]
  const total = remote.complete ? items.length : Math.max(items.length, totals.get(scope) ?? Math.max(999, remote.rawCount))
  if (totals.size >= 96) totals.delete(totals.keys().next().value!)
  totals.set(scope, total)
  return { items, total }
}

export async function favoriteSongs(account: AccountRecord) {
  const previous = favoriteTimes(account)
  const { items } = await favoriteWindow(account)
  db.transaction(() => {
    for (const track of items) if (!previous.has(track.songmid) || !loadVirtualSong(track.songmid)) rememberVirtualSong(track)
  })()
  return items
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(Math.trunc(concurrency), 1), items.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = nextIndex
      nextIndex += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index])
    }
  }))
  return results
}
