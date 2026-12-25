import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { cachedFavorites, favoriteWindow } from './favorites'
import { playHistory } from './history'
import { connected } from './account-scope'

// History is read on every browse so newly committed play events need no cache invalidation.
export function library(account: AccountRecord) {
  const songs = new Map<string, MusicInfo>()
  const history = new Map(playHistory(account).map(song => [song.songmid, song]))
  if (connected(account)) {
    for (const song of cachedFavorites(account)) songs.set(song.songmid, { ...song })
    for (const song of history.values()) if (!songs.has(song.songmid)) songs.set(song.songmid, song)
  }
  return { songs, account, history }
}

export async function librarySongs(account?: AccountRecord) {
  if (!connected(account)) return []
  await favoriteWindow(account)
  return [...library(account).songs.values()]
}

export type Library = ReturnType<typeof library>
