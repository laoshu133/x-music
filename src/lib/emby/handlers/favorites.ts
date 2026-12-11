import { getTrack } from '@/lib/cache/store'
import { readQQSongId } from '@/lib/qq/lyrics'
import { getQQFavoriteSongs, recordFavoriteSyncFailure, getQQSongDetail, setQQFavoriteSong } from '@/lib/qq'
import {
  getFavoriteStatusForAccount,
  listLocalFavoritesForAccount,
  setLocalFavorite,
  setLocalFavoriteSynced,
} from '@/lib/db/favorites'
import type { MusicInfo } from '@/lib/types'
import { loadVirtualSong, rememberVirtualSong } from '../virtual-store'
import { getRemoteMappingByRemote } from '@/lib/db/remote-mappings'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import type { AccountRecord } from '@/lib/db/accounts'
import { hasUpstreamEmbyConfigured } from '../auth'
import { syncMappedEmbyFavoriteBestEffort } from '../favorites'
import { LOCAL_SERVER_ID, QQ_SONG_PAGE_SIZE, QQ_FAVORITES_MAX_CONCURRENCY, QQ_FAVORITES_DEFAULT_TOTAL } from './constants'
import { type PageParams, type WindowResult, finiteFetchCount, sliceToFetchLimit } from './pagination'
import { type CachedValue, readCachedValue, dedupeSongs } from './shared'
import { authorizedLocalAccount, qqCookieForRequest, localLibraryCacheKey, favoriteCacheKey } from './auth'
import { trackRecordToMusicInfo, enqueueArchiveAndSyncForSong, loadOrFetchVirtualSong, resolveSongVirtualId } from './track-mapping'

const favoriteTotalCache = new Map<string, number>()

const localFavoriteSongsCache = new Map<string, CachedValue<WindowResult<MusicInfo>>>()

export async function handleFavoriteItemMutationRequest(request: Request, embyPath: string, itemId: string, favorite: boolean): Promise<Response> {
  const account = authorizedLocalAccount(request)
  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded) {
    return hasUpstreamEmbyConfigured(account)
      ? proxyToUpstreamEmby(request, embyPath)
      : favoriteItemMutationResponse(itemId, favorite)
  }

  if (decoded.kind !== 'qq-song') {
    return favoriteItemMutationResponse(itemId, favorite)
  }

  const loaded = favorite
    ? await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
    : loadVirtualSong(decoded.songmid)
  if (!loaded) {
    if (!favorite) {
      const tracked = getTrack('tx', decoded.songmid)
      if (tracked) {
        const song = trackRecordToMusicInfo(tracked)
        setLocalFavorite(song, false, account?.userId)
        await syncMappedEmbyFavoriteBestEffort(account, song, false)
      }
      return favoriteItemMutationResponse(itemId, false)
    }
    return Response.json({ error: 'Virtual song not found' }, { status: 404 })
  }

  const song = await loadQQSongForFavoriteMutation(loaded.song, decoded.playlistId ?? loaded.playlistId)
  const record = setLocalFavorite(song, favorite, account?.userId)
  if (favorite) enqueueArchiveAndSyncForSong(account, song, 'favorite', decoded.playlistId ?? loaded.playlistId)

  try {
    await setQQFavoriteSong({
      cookie: qqCookieForRequest(request),
      songmid: song.songmid,
      favorited: favorite,
      raw: song.raw,
    })
    setLocalFavoriteSynced(song, favorite, account?.userId)
  } catch (error) {
    const failure = account?.userId
      ? recordFavoriteSyncFailure({ userId: account.userId, record, error })
      : undefined
    console.warn(
      `QQ favorite ${favorite ? 'add' : 'remove'} sync deferred for ${song.songmid}: ${
        error instanceof Error ? error.message : String(error)
      }; attempt=${failure?.attempts ?? 'unrecorded'}; nextRetryAt=${failure?.nextRetryAt ?? 'manual'}`,
    )
  }

  await syncMappedEmbyFavoriteBestEffort(account, song, favorite)

  return favoriteItemMutationResponse(itemId, favorite)
}

function favoriteItemMutationResponse(itemId: string, favorite: boolean): Response {
  return Response.json({
    PlaybackPositionTicks: 0,
    PlayCount: 0,
    IsFavorite: favorite,
    Played: false,
    Key: itemId,
    ItemId: itemId,
    ServerId: LOCAL_SERVER_ID,
  })
}

function getMappedSongmidForEmbyItemId(itemId: string, account?: AccountRecord): string | undefined {
  const mapping = getRemoteMappingByRemote({ userId: account?.userId, remote: 'emby', remoteId: itemId })
  if (mapping?.localType !== 'track') return undefined
  return mapping.localKey.match(/^tx:(.+)$/)?.[1]
}

export function favoriteItemMutationState(request: Request, path: string): boolean {
  if (request.method === 'DELETE') return false
  return !/\/Delete$/i.test(path)
}

async function loadQQSongForFavoriteMutation(song: MusicInfo, playlistId?: string): Promise<MusicInfo> {
  if (readQQSongId(song) !== undefined) return song

  const detailed = await getQQSongDetail(song.songmid).catch(() => undefined)
  if (!detailed) return song
  rememberVirtualSong(detailed, playlistId)
  return detailed
}

export async function cachedLocalFavoriteSongs(request: Request): Promise<WindowResult<MusicInfo>> {
  const cacheKey = localLibraryCacheKey(request)
  return readCachedValue(localFavoriteSongsCache, cacheKey, async () => {
    const result = await listQQFavoriteSongs(request, Number.POSITIVE_INFINITY)
    const localState = localFavoriteStateForRequest(request)
    const items = applyLocalFavoriteState(result.items, localState)
    return {
      ...result,
      items,
      total: result.complete ? items.length : Math.max(result.total, items.length),
    }
  })
}

export async function listQQFavoriteSongs(request: Request, limit: number): Promise<WindowResult<MusicInfo>> {
  const cookie = qqCookieForRequest(request)
  const pageSize = QQ_SONG_PAGE_SIZE
  const first = await getQQFavoriteSongs({ cookie, page: 1, limit: pageSize }).catch(() => undefined)
  if (!first) return { items: [], total: 0, totalReliable: false, complete: false }

  const total = first.total
  const allPage = first.allPage ?? Math.ceil(total / first.limit)
  const requestedPages = Math.min(allPage, Math.ceil(finiteFetchCount(limit, total) / pageSize))
  const complete = !Number.isFinite(limit) || requestedPages >= allPage
  const remainingPages = Array.from({ length: Math.max(requestedPages - 1, 0) }, (_, index) => index + 2)
  const pageResults = await mapWithConcurrency(remainingPages, QQ_FAVORITES_MAX_CONCURRENCY, async (page) => {
    return getQQFavoriteSongs({ cookie, page, limit: pageSize }).catch(() => undefined)
  })
  const songs = [
    ...first.list,
    ...pageResults
      .filter((result): result is NonNullable<typeof first> => Boolean(result))
      .flatMap(result => result.list),
  ]

  const deduped = dedupeSongs(songs)
  return { items: sliceToFetchLimit(deduped, limit), total: total || deduped.length, totalReliable: true, rawCount: songs.length, complete }
}

export function localFavoriteStateForRequest(request: Request): Map<string, ReturnType<typeof getFavoriteStatusForAccount> & { song?: MusicInfo }> {
  const account = authorizedLocalAccount(request)
  const local = listLocalFavoritesForAccount(account?.userId)
  return new Map(local.map(record => [`${record.source}:${record.songmid}`, {
    ...getFavoriteStatusForAccount(record.source, record.songmid, account?.userId),
    song: record,
  }]))
}

export function applyLocalFavoriteState(remoteSongs: MusicInfo[], localState: Map<string, ReturnType<typeof getFavoriteStatusForAccount> & { song?: MusicInfo }>): MusicInfo[] {
  if (localState.size === 0) return remoteSongs

  const merged = new Map(remoteSongs.map(song => [`${song.source}:${song.songmid}`, song]))
  for (const [key, state] of localState) {
    if (state.desiredState === 'unfavorite') {
      merged.delete(key)
    } else if (state.desiredState === 'favorite' && state.song) {
      merged.set(key, state.song)
    }
  }
  return Array.from(merged.values())
}

export function calibrateFavoriteTotal(
  request: Request,
  page: PageParams,
  visibleCount: number,
  upstreamTotal: number | undefined,
  qqRawCount: number | undefined,
  qqComplete: boolean,
): number {
  const cacheKey = favoriteCacheKey(qqCookieForRequest(request))
  const realTotal = Number.isFinite(upstreamTotal) ? Math.max(upstreamTotal ?? 0, 0) : 0
  const previous = favoriteTotalCache.get(cacheKey)
  let total = previous ?? QQ_FAVORITES_DEFAULT_TOTAL

  if (qqComplete) {
    total = visibleCount
  } else if (qqRawCount !== undefined && previous === undefined && realTotal + qqRawCount > 0) {
    total = Math.max(total, realTotal + qqRawCount)
  }

  favoriteTotalCache.set(cacheKey, Math.max(total, visibleCount))
  return total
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
