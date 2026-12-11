import { listPlayHistory } from '@/lib/cache/store'
import type { PlayHistoryRecord } from '@/lib/types'
import { rememberVirtualSong } from '../virtual-store'
import type { AccountRecord } from '@/lib/db/accounts'
import { FAVORITE_SORT_TIME } from './constants'
import { randomShuffle, parseTimeMs } from './shared'
import { favoriteItemTimeCandidates, songToEmbyItem } from './items'

export function localPlayHistoryToEmbyItems(limit: number, account?: AccountRecord): any[] {
  if (!account) return []
  const grouped = new Map<string, { song: PlayHistoryRecord; playCount: number; lastPlayedAt: string }>()
  for (const event of listPlayHistory(account.userId, limit)) {
    const key = `${event.source}:${event.songmid}`
    const existing = grouped.get(key)
    if (existing) {
      existing.playCount += 1
      if (event.playedAt > existing.lastPlayedAt) existing.lastPlayedAt = event.playedAt
      continue
    }
    grouped.set(key, {
      song: event,
      playCount: 1,
      lastPlayedAt: event.playedAt,
    })
  }

  return [...grouped.values()].map(({ song, playCount, lastPlayedAt }) => {
    rememberVirtualSong(song)
    const item = songToEmbyItem(song, undefined, false, account)
    const userData = item.UserData as { PlayCount: number; LastPlayedDate?: string }
    userData.PlayCount = playCount
    userData.LastPlayedDate = lastPlayedAt
    return item
  })
}

export function sortPlayedItems(items: any[], sortBy: string): any[] {
  const sortKeys = sortBy.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
  const result = [...items]
  if (sortKeys.includes('playcount')) {
    result.sort((a, b) => playCountOf(b) - playCountOf(a) || lastPlayedTimeOf(b) - lastPlayedTimeOf(a))
    return result
  }
  if (sortKeys.includes('dateplayed')) {
    result.sort((a, b) => lastPlayedTimeOf(b) - lastPlayedTimeOf(a) || playCountOf(b) - playCountOf(a))
  }
  return result
}

export function playCountOf(item: any): number {
  const value = item?.UserData?.PlayCount
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function lastPlayedTimeOf(item: any): number {
  const value = item?.UserData?.LastPlayedDate ?? item?.UserData?.LastPlayedDateTicks ?? item?.DatePlayed
  if (typeof value !== 'string') return 0
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

export function sortFavoriteItems(items: any[]): any[] {
  return items
    .map((item, index) => ({ item, index, time: favoriteItemTimeMs(item) }))
    .sort((a, b) => b.time - a.time || a.index - b.index)
    .map(entry => entry.item)
}

export function sortLocalLibraryItems(items: any[], url: URL): any[] {
  const sortKeys = (url.searchParams.get('SortBy') ?? url.searchParams.get('sortBy') ?? '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  const result = [...items]
  if (sortKeys.includes('random')) return randomShuffle(result)
  if (sortKeys.includes('dateplayed') || sortKeys.includes('playcount')) return sortPlayedItems(result, sortKeys.join(','))
  if (sortKeys.length === 0 || sortKeys.includes('datecreated')) {
    result.sort(compareItemCreatedDescending)
    return result
  }
  result.sort(compareItemName)
  return result
}

function compareItemCreatedDescending(a: any, b: any): number {
  return itemCreatedTimeMs(b) - itemCreatedTimeMs(a) || compareItemName(a, b)
}

function itemCreatedTimeMs(item: any): number {
  for (const value of [
    item?.DateCreated,
    item?.PremiereDate,
    item?.DateLastMediaAdded,
    item?.[FAVORITE_SORT_TIME],
  ]) {
    const time = parseTimeMs(value)
    if (time > 0) return time
  }
  return 0
}

function compareItemName(a: any, b: any): number {
  return String(a?.SortName ?? a?.Name ?? '').localeCompare(String(b?.SortName ?? b?.Name ?? ''))
}

function favoriteItemTimeMs(item: any): number {
  for (const value of favoriteItemTimeCandidates(item)) {
    const time = parseTimeMs(value)
    if (time > 0) return time
  }
  return 0
}
