import { getQQDailyRecommendations, getQQRecommendations, getQQRecommendationsForAccount } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { logServiceEvent } from '@/lib/request-log'
import { decodeVirtualId } from '../virtual-ids'
import { rememberVirtualPlaylist } from '../virtual-store'
import { QQ_RECOMMENDATION_PAGE_LIMIT, QQ_RECOMMENDATION_INITIAL_TOTAL_HINT, QQ_RECOMMENDATION_POOL_TTL_MS } from './constants'
import { type PageParams, type WindowResult, finiteFetchCount, sliceToFetchLimit } from './pagination'
import { dedupeSongs, normalizeText } from './shared'
import { authorizedLocalAccount, qqCookieForRequest, localLibraryCacheKey } from './auth'
import { defaultVirtualPlaylist, playlistToEmbyItem } from './items'

type QQRecommendationPool = {
  songs: MusicInfo[]
  windows: Map<string, MusicInfo[]>
  expiresAt: number
  pending?: Promise<void>
}

const qqRecommendationPools = new Map<string, QQRecommendationPool>()

export async function getQQRecommendationsPage(request: Request, page: PageParams): Promise<WindowResult<MusicInfo>> {
  const limit = Math.min(page.limit ?? QQ_RECOMMENDATION_PAGE_LIMIT, QQ_RECOMMENDATION_PAGE_LIMIT)
  const target = page.startIndex + limit
  const windowKey = `${page.startIndex}:${limit}`
  const key = localLibraryCacheKey(request)
  const now = Date.now()
  let pool = qqRecommendationPools.get(key)
  if (!pool || pool.expiresAt <= now) {
    pool = { songs: [], windows: new Map(), expiresAt: now + QQ_RECOMMENDATION_POOL_TTL_MS }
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
        const additions = await loadQQRecommendationSongs(request, missing, pool!.songs)
        pool!.songs.push(...additions)
      }
      return
    }

    const songs = await loadQQRecommendationSongs(request, limit, pool!.songs)
    pool!.windows.set(windowKey, songs)
  })
  pool.pending = pending
  try {
    await pending
  } catch (error) {
    logServiceEvent('qq_recommendation_pool_extend_failed', {
      userId: authorizedLocalAccount(request)?.userId,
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
  request: Request,
  limit: number,
  existingSongs: MusicInfo[],
): Promise<MusicInfo[]> {
  if (limit <= 0) return []
  const account = authorizedLocalAccount(request)
  const result = account
    ? await getQQRecommendationsForAccount(account, { limit })
    : await getQQRecommendations({ cookie: qqCookieForRequest(request), limit })
  const existing = new Set(existingSongs.map(song => `${song.source}:${song.songmid}`))
  const additions = result.list.filter(song => !existing.has(`${song.source}:${song.songmid}`))
  return additions.slice(0, limit)
}

export async function getQQDailyRecommendationsWindow(request: Request, limit: number): Promise<WindowResult<MusicInfo>> {
  const result = await getQQDailyRecommendations({
    cookie: qqCookieForRequest(request),
    limit: finiteFetchCount(limit),
  }).catch(() => undefined)
  const deduped = dedupeSongs(result?.list ?? [])
  return { items: sliceToFetchLimit(deduped, limit), total: result?.total ?? deduped.length }
}

export function playlistToMusicAlbumItem(playlist: QQPlaylistInfo) {
  const item = playlistToEmbyItem(playlist)
  return {
    ...item,
    Type: 'MusicAlbum',
    AlbumArtist: playlist.author ?? 'QQ 音乐',
    AlbumArtists: playlist.author ? [playlist.author] : ['QQ 音乐'],
    ArtistItems: [{ Name: playlist.author ?? 'QQ 音乐', Id: `${item.Id}-album-artist` }],
    ChildCount: playlist.total ?? 0,
  }
}

export type PinnedRecommendationItemType = 'playlist' | 'musicalbum'

function pinnedRecommendationPlaylists(): QQPlaylistInfo[] {
  const playlists = [defaultVirtualPlaylist('__daily__'), defaultVirtualPlaylist('__guess__')]
  for (const playlist of playlists) {
    rememberVirtualPlaylist(playlist)
  }
  return playlists
}

function pinnedRecommendationItems(type: PinnedRecommendationItemType): any[] {
  return pinnedRecommendationPlaylists().map(playlist => type === 'playlist' ? playlistToEmbyItem(playlist) : playlistToMusicAlbumItem(playlist))
}

export function prependPinnedRecommendationItems(items: any[], type: PinnedRecommendationItemType): any[] {
  const pinnedItems = pinnedRecommendationItems(type)
  const pinnedKeys = new Set(pinnedItems.map(recommendationItemKey))
  const others = items.filter(item => !pinnedKeys.has(recommendationItemKey(item)) && !isPinnedRecommendationPlaylistItem(item))
  return [...pinnedItems, ...others]
}

function recommendationItemKey(item: any): string {
  const id = String(item?.Id ?? '')
  const decoded = decodeVirtualId(id)
  if (decoded?.kind === 'qq-daily') return 'id:qq-daily'
  if (decoded?.kind === 'qq-guess') return 'id:qq-guess'
  return `name:${String(item?.Type ?? '').toLowerCase()}:${normalizeText(String(item?.Name ?? ''))}`
}

export function isPinnedRecommendationPlaylistItem(item: { Id?: string }): boolean {
  const decoded = decodeVirtualId(item.Id ?? '')
  return decoded?.kind === 'qq-daily' || decoded?.kind === 'qq-guess'
}

export function upstreamPageAfterPinnedItems(page: PageParams, pinnedCount: number): PageParams {
  const pinnedItemsOnPage = Math.max(pinnedCount - page.startIndex, 0)
  return {
    startIndex: Math.max(page.startIndex - pinnedCount, 0),
    limit: page.limit === undefined ? undefined : Math.max(page.limit - pinnedItemsOnPage, 0),
  }
}

export function pagedItemsResponseWithPinnedRecommendations(
  upstream: { Items?: any[]; TotalRecordCount?: number } | undefined,
  page: PageParams,
  type: PinnedRecommendationItemType,
): Response {
  const pinned = pinnedRecommendationItems(type)
  const pinnedKeys = new Set(pinned.map(recommendationItemKey))
  const upstreamItems = (upstream?.Items ?? [])
    .filter(item => !pinnedKeys.has(recommendationItemKey(item)) && !isPinnedRecommendationPlaylistItem(item))
  const upstreamTotal = Number.isFinite(upstream?.TotalRecordCount)
    ? Math.max(upstream?.TotalRecordCount ?? 0, upstreamItems.length)
    : upstreamItems.length
  const total = upstreamTotal + pinned.length
  const desiredCount = page.limit ?? total
  const items: any[] = []

  if (page.startIndex < pinned.length) {
    items.push(...pinned.slice(page.startIndex, Math.min(pinned.length, page.startIndex + desiredCount)))
  }

  const remaining = Math.max(desiredCount - items.length, 0)
  if (remaining > 0) {
    items.push(...upstreamItems.slice(0, remaining))
  }

  return Response.json({
    Items: items,
    TotalRecordCount: total,
  })
}
