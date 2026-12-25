import { recommendationSongs } from './recommendations'
import { playlistScope } from './playlist-scope'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { logServiceEvent } from '@/lib/request-log'

const QQ_RECOMMENDATION_PAGE_LIMIT = 30
const QQ_RECOMMENDATION_INITIAL_TOTAL_HINT = 999

type QQRecommendationPool = {
  songs: MusicInfo[]
  windows: Map<string, MusicInfo[]>
  expiresAt: number
  pending?: Promise<void>
}

const qqRecommendationPools = new Map<string, QQRecommendationPool>()

export async function radioPage(account: AccountRecord, page: { startIndex: number; limit?: number }, deadline?: number) {
  const limit = Math.min(page.limit ?? QQ_RECOMMENDATION_PAGE_LIMIT, QQ_RECOMMENDATION_PAGE_LIMIT)
  const target = page.startIndex + limit
  const windowKey = `${page.startIndex}:${limit}`
  const key = playlistScope(account)
  const now = Date.now()
  let pool = qqRecommendationPools.get(key)
  if (!pool || pool.expiresAt <= now) {
    for (const [id, item] of qqRecommendationPools) if (item.expiresAt <= now) qqRecommendationPools.delete(id)
    if (qqRecommendationPools.size >= 96) qqRecommendationPools.delete(qqRecommendationPools.keys().next().value!)
    pool = { songs: [], windows: new Map(), expiresAt: now + 120_000 }
    qqRecommendationPools.set(key, pool)
  }

  const cachedWindow = recommendationPoolWindow(pool, page.startIndex, limit, windowKey)
  if (cachedWindow) {
    return { items: cachedWindow, total: recommendationTotalHint(target, limit) }
  }

  const previous = pool.pending?.catch(() => undefined) ?? Promise.resolve()
  const pending = previous.then(async () => {
    if (recommendationPoolWindow(pool!, page.startIndex, limit, windowKey)) return

    if (page.startIndex <= pool!.songs.length) {
      const missing = Math.min(limit, Math.max(0, target - pool!.songs.length))
      if (missing > 0) {
        const additions = await loadQQRecommendationSongs(account, missing, pool!.songs, deadline)
        pool!.songs.push(...additions)
      }
      return
    }

    const songs = await loadQQRecommendationSongs(account, limit, pool!.songs, deadline)
    if (pool!.windows.size >= 64) pool!.windows.delete(pool!.windows.keys().next().value!)
    pool!.windows.set(windowKey, songs)
  })
  pool.pending = pending
  try {
    await pending
  } catch (error) {
    logServiceEvent('qq_recommendation_pool_extend_failed', {
      userId: account.userId,
      startIndex: page.startIndex,
      limit,
      cached: pool.songs.length,
      error: error instanceof Error ? error.message : String(error),
    }, 'error')
    if (recommendationPoolResultWindow(pool, page.startIndex, limit, windowKey).length === 0) {
      throw error
    }
  } finally {
    if (pool.pending === pending) pool.pending = undefined
  }

  return {
    items: recommendationPoolResultWindow(pool, page.startIndex, limit, windowKey),
    total: recommendationTotalHint(target, limit),
  }
}

function recommendationTotalHint(pageEnd: number, pageLimit: number): number {
  return Math.max(QQ_RECOMMENDATION_INITIAL_TOTAL_HINT, pageEnd + pageLimit)
}

function recommendationPoolWindow(
  pool: QQRecommendationPool,
  startIndex: number,
  limit: number,
  windowKey: string,
): MusicInfo[] | undefined {
  if (startIndex < pool.songs.length || (startIndex === 0 && limit === 0)) {
    const songs = pool.songs.slice(startIndex, startIndex + limit)
    if (songs.length >= limit) return songs
  }
  return pool.windows.get(windowKey)
}

function recommendationPoolResultWindow(
  pool: QQRecommendationPool,
  startIndex: number,
  limit: number,
  windowKey: string,
): MusicInfo[] {
  const sequential = pool.songs.slice(startIndex, startIndex + limit)
  return sequential.length > 0 ? sequential : pool.windows.get(windowKey) ?? []
}

async function loadQQRecommendationSongs(
  account: AccountRecord,
  limit: number,
  existingSongs: MusicInfo[],
  deadline?: number,
): Promise<MusicInfo[]> {
  if (limit <= 0) return []
  const songs = await recommendationSongs(account, 'guess', limit, deadline)
  const existing = new Set(existingSongs.map(song => `${song.source}:${song.songmid}`))
  const additions = songs.filter(song => !existing.has(`${song.source}:${song.songmid}`))
  return additions.slice(0, limit)
}
