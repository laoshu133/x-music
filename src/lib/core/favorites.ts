import type { AccountRecord } from '@/lib/db/accounts'
import { completeFavoriteSyncAttempt, getFavoriteStatusForAccount, listLocalFavorites, setLocalFavorite } from '@/lib/db/favorites'
import { getQQFavoriteSongs, getQQSongDetail, recordFavoriteSyncFailure, setQQFavoriteSong } from '@/lib/qq'
import { readQQSongId } from '@/lib/qq/lyrics'
import type { MusicInfo } from '@/lib/types'
import { enqueueArchiveAndSyncForSong } from './track-mapping'
import { rememberVirtualSong } from './virtual-store'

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
const snapshots = new Map<string, { uin: string; times: Map<string, string>; expires: number }>()

export function favoriteTimes(account: AccountRecord) {
  const snapshot = snapshots.get(account.userId)
  const valid = snapshot && snapshot.uin === account.qqUin && account.qqAuthState === 'active' && snapshot.expires > Date.now()
  if (!valid) snapshots.delete(account.userId)
  const times = new Map(valid ? snapshot.times : undefined)
  for (const item of listLocalFavorites(account.userId)) {
    if (item.desiredState === 'favorite') times.set(item.songmid, item.updatedAt)
    else times.delete(item.songmid)
  }
  return times
}

export async function favoriteSongs(account: AccountRecord) {
  const merged = new Map<string, MusicInfo>()
  if (account.qqAuthState === 'active' && account.qqCookie) {
    for (let page = 1; ; page++) {
      const result = await getQQFavoriteSongs({ cookie: account.qqCookie, page, limit: 100 }).catch(() => undefined)
      if (!result) break
      const before = merged.size
      for (const song of result.list) merged.set(song.songmid, song)
      if (before === merged.size || page >= (result.allPage ?? 1)) break
    }
    const now = new Date().toISOString()
    const times = new Map([...merged.keys()].map(mid => [mid, now]))
    for (const [key, snapshot] of snapshots) if (snapshot.expires <= Date.now()) snapshots.delete(key)
    snapshots.set(account.userId, { uin: account.qqUin, times, expires: Date.now() + 300_000 })
  }
  for (const song of listLocalFavorites(account.userId)) {
    if (song.desiredState === 'favorite') merged.set(song.songmid, song)
    else merged.delete(song.songmid)
  }
  return [...merged.values()]
}
