import { searchQQMusic, searchQQPlaylists } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { decodeVirtualId } from '../virtual-ids'
import { listVirtualSongs, rememberVirtualSong } from '../virtual-store'
import { fetchEmbyJson } from '../upstream-api'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import { getDefaultUpstreamMusicLibraryId, hasUpstreamEmbyConfigured } from '../auth'
import { extractItemId, extractNestedItemId, isGenresCollectionPath } from '../local-route-patterns'
import {
  MAX_EMBY_LIST_LIMIT,
  QQ_SEARCH_SONG_PAGE_SIZE,
  QQ_PLAYLIST_PAGE_SIZE,
  MAX_EMBY_SEARCH_VIRTUAL_ITEMS,
  PINNED_RECOMMENDATION_COUNT,
} from './constants'
import {
  type PageParams,
  type WindowResult,
  requestPageParams,
  desiredFetchCount,
  finiteFetchCount,
  cappedPageParams,
  reachedFetchLimit,
  sliceToFetchLimit,
  pagedItemsResponse,
} from './pagination'
import {
  type TimedResult,
  emptyItemsResponse,
  isUsableUpstreamResponse,
  decodeClientVirtualId,
  dedupeSongs,
  dedupePlaylists,
  splitArtists,
  timedResult,
  isMusicLibraryId,
  normalizeText,
} from './shared'
import {
  playlistToMusicAlbumItem,
  prependPinnedRecommendationItems,
  isPinnedRecommendationPlaylistItem,
  upstreamPageAfterPinnedItems,
  pagedItemsResponseWithPinnedRecommendations,
} from './recommendations'
import {
  cachedLocalFavoriteSongs,
  listQQFavoriteSongs,
  localFavoriteStateForRequest,
  applyLocalFavoriteState,
  calibrateFavoriteTotal,
} from './favorites'
import { handleVirtualPlaylistItemsRequest, listVirtualPlaylists, cachedLocalPlaylists } from './playlists'
import { authorizedLocalAccount, accountForUpstreamFallback } from './auth'
import {
  loadOrFetchVirtualSong,
  resolveSongVirtualId,
  mappingForExternalTrackItemId,
  songmidFromTrackMapping,
  deleteStaleTrackMapping,
} from './track-mapping'
import {
  virtualContainerToEmbyItem,
  favoriteSongsToAlbumItems,
  favoriteSongsToGenreItems,
  songGenres,
  playlistToEmbyItem,
  songToEmbyItem,
  favoriteSongToEmbyItem,
} from './items'
import {
  localPlayHistoryToEmbyItems,
  sortPlayedItems,
  playCountOf,
  lastPlayedTimeOf,
  sortFavoriteItems,
  sortLocalLibraryItems,
} from './item-order'
import {
  virtualGenreIds,
  parseIncludeTypes,
  shouldIncludeType,
  requestedSingleContainerType,
  shouldPrependPinnedRecommendationItems,
  filterItemsByTypes,
  hasEquivalentEmbySong,
  hasEquivalentEmbyPlaylist,
  hasEquivalentEmbyItem,
  requestFilters,
  hasVirtualArtistFilter,
  virtualArtistNames,
} from './item-filters'

export async function handleItemsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const url = new URL(request.url)
  const searchTerm = url.searchParams.get('SearchTerm') ?? url.searchParams.get('searchTerm') ?? url.searchParams.get('search')
  const includeTypes = url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes') ?? ''
  const parentId = url.searchParams.get('ParentId') ?? url.searchParams.get('parentId') ?? ''
  const decodedParentId = decodeVirtualId(parentId)

  if (decodedParentId) {
    return handleVirtualPlaylistItemsRequest(request, decodedParentId, parentId)
  }

  const requestedTypes = parseIncludeTypes(includeTypes)
  if (hasVirtualArtistFilter(url)) {
    return handleVirtualArtistItemsRequest(request, url, requestedTypes)
  }

  const decodedGenreIds = virtualGenreIds(url)
  if (decodedGenreIds.length > 0) {
    return handleVirtualGenreItemsRequest(request, decodedGenreIds, requestedTypes, url)
  }

  const filters = requestFilters(url)
  const page = requestPageParams(url)
  const desiredCount = desiredFetchCount(page)

  if (searchTerm?.trim()) {
    const query = searchTerm.trim()
    const searchPage = cappedPageParams(page, MAX_EMBY_SEARCH_VIRTUAL_ITEMS)
    const virtualSearchCount = Math.min(desiredFetchCount(searchPage), MAX_EMBY_SEARCH_VIRTUAL_ITEMS)
    const upstreamPromise = timedResult(tryReadItemsResponse(request, embyPath, searchPage))
    const songsPromise = shouldIncludeType(requestedTypes, 'audio')
      ? timedResult(searchQQMusicWindow(query, virtualSearchCount))
      : Promise.resolve<TimedResult<WindowResult<MusicInfo>> | undefined>(undefined)
    const playlistsPromise = shouldIncludeType(requestedTypes, 'playlist')
      ? timedResult(searchQQPlaylistsWindow(query, virtualSearchCount))
      : Promise.resolve<TimedResult<WindowResult<QQPlaylistInfo>> | undefined>(undefined)
    const [upstreamSearch, songSearch, playlistSearch] = await Promise.all([upstreamPromise, songsPromise, playlistsPromise])
    const upstream = upstreamSearch.result
    const songs = songSearch?.result
    const playlists = playlistSearch?.result
    const upstreamItems = filterItemsByTypes(upstream?.Items ?? [], requestedTypes)
    const virtualItems: any[] = []

    if (songs) {
      virtualItems.push(...dedupeSongs(songs.items)
        .filter(song => !hasEquivalentEmbySong(upstreamItems, song))
        .map(song => {
          rememberVirtualSong(song)
          return songToEmbyItem(song, undefined, false, authorizedLocalAccount(request))
        }))
    }

    if (playlists) {
      virtualItems.push(...playlists.items
        .filter(playlist => !hasEquivalentEmbyPlaylist(upstreamItems, playlist.name))
        .map(playlistToEmbyItem))
    }

    const response = upstreamFirstPagedResponse(upstreamItems, filteredUpstreamTotal(upstream, upstreamItems), virtualItems, virtualItems.length, searchPage)
    response.headers.set('Server-Timing', [
      `emby-upstream;dur=${Math.max(0, upstreamSearch.durationMs)}`,
      songSearch ? `qq-search;dur=${Math.max(0, songSearch.durationMs)}` : undefined,
      playlistSearch ? `qq-playlists;dur=${Math.max(0, playlistSearch.durationMs)}` : undefined,
    ].filter(Boolean).join(', '))
    return response
  }

  if (filters.has('isplayed') && shouldIncludeType(requestedTypes, 'audio')) {
    const upstream = await tryReadItemsResponse(request, embyPath)
    const upstreamItems = filterItemsByTypes(upstream?.Items ?? [], requestedTypes)
    const localItems = localPlayHistoryToEmbyItems(desiredCount, authorizedLocalAccount(request))
      .filter(item => !hasEquivalentEmbyItem(upstreamItems, item))
    const merged = sortPlayedItems([...upstreamItems, ...localItems], url.searchParams.get('SortBy') ?? url.searchParams.get('sortBy') ?? '')
    return pagedItemsResponse(merged, page)
  }

  if (filters.has('isfavorite') && shouldIncludeType(requestedTypes, 'audio')) {
    const [upstream, favorites] = await Promise.all([
      tryReadItemsResponse(request, embyPath, { startIndex: 0, limit: MAX_EMBY_LIST_LIMIT }),
      listQQFavoriteSongs(request, desiredCount),
    ])
    const upstreamItems = filterItemsByTypes(upstream?.Items ?? [], requestedTypes)
    const localFavoriteState = localFavoriteStateForRequest(request)
    const virtualFavoriteSongs = applyLocalFavoriteState(favorites.items, localFavoriteState)
    const virtualItems = virtualFavoriteSongs
      .filter(song => !hasEquivalentEmbySong(upstreamItems, song))
      .map((song, index) => {
        rememberVirtualSong(song)
        return favoriteSongToEmbyItem(song, index, authorizedLocalAccount(request))
    })
    const merged = sortFavoriteItems([...upstreamItems, ...virtualItems])
    const total = calibrateFavoriteTotal(request, page, merged.length, filteredUpstreamTotal(upstream, upstreamItems), favorites.rawCount, favorites.complete === true)
    return pagedItemsResponse(merged, page, total)
  }

  if (isMusicLibraryId(parentId) && requestedTypes.has('musicalbum')) {
    const prependRecommendations = shouldPrependPinnedRecommendationItems(url, requestedTypes, parentId, 'musicalbum')
    if (!hasUpstreamEmbyConfigured(authorizedLocalAccount(request))) {
      return handleLocalMusicLibraryItemsRequest(request, requestedTypes, page, filters)
    }
    const upstream = await tryReadItemsResponse(request, embyPath, prependRecommendations ? upstreamPageAfterPinnedItems(page, PINNED_RECOMMENDATION_COUNT) : undefined)
    if (prependRecommendations) {
      return pagedItemsResponseWithPinnedRecommendations(upstream, page, 'musicalbum')
    }
    return upstream ? Response.json(upstream) : emptyItemsResponse()
  }

  if (requestedTypes.has('playlist')) {
    if (isMusicLibraryId(parentId) && !hasUpstreamEmbyConfigured(authorizedLocalAccount(request))) {
      return handleLocalMusicLibraryItemsRequest(request, requestedTypes, page, filters)
    }
    const upstream = await tryReadItemsResponse(request, embyPath)
    const playlists = await listVirtualPlaylists(request, desiredCount)
    const upstreamItems = upstream?.Items ?? []
    const virtualItems = playlists
      .filter(playlist => !hasEquivalentEmbyPlaylist(upstreamItems, playlist.name))
      .map(playlistToEmbyItem)
    const pinnedVirtualItems = virtualItems.filter(isPinnedRecommendationPlaylistItem)
    const otherVirtualItems = virtualItems.filter(item => !isPinnedRecommendationPlaylistItem(item))
    const merged = [...pinnedVirtualItems, ...upstreamItems, ...otherVirtualItems]
    return pagedItemsResponse(merged, page)
  }

  if (isMusicLibraryId(parentId)) {
    if (!hasUpstreamEmbyConfigured(authorizedLocalAccount(request))) {
      return handleLocalMusicLibraryItemsRequest(request, requestedTypes, page, filters)
    }
    const upstream = await tryReadItemsResponse(request, embyPath)
    return upstream ? Response.json(upstream) : emptyItemsResponse()
  }

  return undefined
}

async function handleVirtualGenreItemsRequest(
  request: Request,
  genreIds: string[],
  requestedTypes: Set<string>,
  url: URL,
): Promise<Response> {
  if (!shouldIncludeType(requestedTypes, 'audio') && !shouldIncludeType(requestedTypes, 'musicalbum')) {
    return emptyItemsResponse()
  }

  const page = requestPageParams(url)
  const songs = await listQQFavoriteSongs(request, Number.POSITIVE_INFINITY)
  const favoriteSongs = applyLocalFavoriteState(songs.items, localFavoriteStateForRequest(request))
  const filtered = favoriteSongs.filter(song => {
    const genres = songGenres(song)
    const normalized = genres.length > 0 ? genres : ['QQ Music']
    return normalized.some(genre => genreIds.includes(genre))
  })

  const items = shouldIncludeType(requestedTypes, 'musicalbum') && !shouldIncludeType(requestedTypes, 'audio')
    ? favoriteSongsToAlbumItems(filtered)
    : filtered.map(song => {
      rememberVirtualSong(song)
      return songToEmbyItem(song, undefined, true, authorizedLocalAccount(request))
    })

  return pagedItemsResponse(items, page)
}

async function handleLocalMusicLibraryItemsRequest(
  request: Request,
  requestedTypes: Set<string>,
  page: PageParams,
  filters: Set<string>,
): Promise<Response> {
  const url = new URL(request.url)
  const items: any[] = []

  if (shouldIncludeType(requestedTypes, 'audio')) {
    const songs = await cachedLocalFavoriteSongs(request)
    const localItems = applyLocalFavoriteState(songs.items, localFavoriteStateForRequest(request))
      .map((song, index) => {
        rememberVirtualSong(song)
        return favoriteSongToEmbyItem(song, index, authorizedLocalAccount(request))
      })
    const filtered = filters.has('isplayed')
      ? localItems.filter(item => playCountOf(item) > 0 || lastPlayedTimeOf(item) > 0)
      : localItems
    items.push(...filtered)
  }

  if (shouldIncludeType(requestedTypes, 'musicalbum')) {
    const playlists = await cachedLocalPlaylists(request, desiredFetchCount(page))
    items.push(...playlists.map(playlist => playlistToMusicAlbumItem(playlist)))
  }

  if (shouldIncludeType(requestedTypes, 'playlist')) {
    const playlists = await cachedLocalPlaylists(request, desiredFetchCount(page))
    items.push(...playlists.map(playlistToEmbyItem))
  }

  const sorted = sortLocalLibraryItems(items, url)
  const containerType = requestedSingleContainerType(requestedTypes)
  const ordered = containerType && shouldPrependPinnedRecommendationItems(url, requestedTypes, url.searchParams.get('ParentId') ?? url.searchParams.get('parentId') ?? '', containerType)
    ? prependPinnedRecommendationItems(sorted, containerType)
    : sorted
  return pagedItemsResponse(ordered, page, ordered.length)
}

async function handleVirtualArtistItemsRequest(
  request: Request,
  url: URL,
  requestedTypes: Set<string>,
): Promise<Response> {
  if (!shouldIncludeType(requestedTypes, 'audio')) return emptyItemsResponse()

  const page = requestPageParams(url)
  const desiredCount = desiredFetchCount(page)
  const artistNames = virtualArtistNames(url)
  if (!artistNames.length) return emptyItemsResponse()

  const normalizedArtists = new Set(artistNames.map(normalizeText).filter(Boolean))
  const cached = listVirtualSongs()
    .map(entry => entry.song)
    .filter(song => {
      const songArtists = splitArtists(song.singer).map(normalizeText)
      return songArtists.some(artist => normalizedArtists.has(artist))
    })
  if (cached.length > 0) {
    const items = dedupeSongs(cached).slice(0, finiteFetchCount(desiredCount))
      .map(song => songToEmbyItem(song, undefined, false, authorizedLocalAccount(request)))
    return pagedItemsResponse(items, page, cached.length)
  }

  const favorites = await listQQFavoriteSongs(request, Number.POSITIVE_INFINITY)
  const favoriteSongs = applyLocalFavoriteState(favorites.items, localFavoriteStateForRequest(request))
  const filtered = favoriteSongs.filter(song => {
    const songArtists = splitArtists(song.singer).map(normalizeText)
    return songArtists.some(artist => normalizedArtists.has(artist))
  })
  const items = filtered.slice(0, finiteFetchCount(desiredCount))
    .map(song => {
      rememberVirtualSong(song)
      return songToEmbyItem(song, undefined, true, authorizedLocalAccount(request))
    })
  return pagedItemsResponse(items, page, filtered.length)
}

export async function handleCollectionRequest(request: Request, embyPath: string): Promise<Response> {
  const upstream = await tryReadItemsResponse(request, embyPath)
  if (!isGenresCollectionPath(embyPath)) {
    return upstream ? Response.json(upstream) : emptyItemsResponse()
  }

  const url = new URL(request.url)
  const includeTypes = parseIncludeTypes(url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes') ?? '')
  if (!shouldIncludeType(includeTypes, 'musicalbum')) {
    return upstream ? Response.json(upstream) : emptyItemsResponse()
  }

  const page = requestPageParams(url)
  const favorites = await listQQFavoriteSongs(request, Number.POSITIVE_INFINITY)
  const favoriteSongs = applyLocalFavoriteState(favorites.items, localFavoriteStateForRequest(request))
  const qqGenres = favoriteSongsToGenreItems(favoriteSongs)
  const upstreamItems = upstream?.Items ?? []
  const merged = [
    ...upstreamItems,
    ...qqGenres.filter(genre => !upstreamItems.some(item => normalizeText(String(item?.Name ?? '')) === normalizeText(genre.Name))),
  ]
  return pagedItemsResponse(merged, page)
}

export async function handleItemRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = extractItemId(embyPath)
  if (!itemId) return undefined
  const account = authorizedLocalAccount(request)

  const mapped = mappingForExternalTrackItemId(itemId, account)
  if (mapped) {
    const upstream = await proxyToUpstreamEmby(request, embyPath).catch(() => undefined)
    if (isUsableUpstreamResponse(upstream)) return upstream
    deleteStaleTrackMapping(mapped)
    const songmid = songmidFromTrackMapping(mapped)
    if (songmid) {
      const stored = await loadOrFetchVirtualSong(songmid)
      if (!stored) return Response.json({ error: 'Virtual QQ song metadata is not cached. Search or open the virtual playlist again.' }, { status: 404 })
      return Response.json(songToEmbyItem(stored.song, undefined, false, account))
    }
  }

  const virtualItem = decodeClientVirtualId(itemId)
  if (virtualItem && virtualItem.kind !== 'qq-song') {
    const item = virtualContainerToEmbyItem(virtualItem)
    return item ? Response.json(item) : undefined
  }

  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded) return undefined

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) {
    return Response.json({ error: 'Virtual QQ song metadata is not cached. Search or open the virtual playlist again.' }, { status: 404 })
  }

  return Response.json(songToEmbyItem(stored.song, decoded.playlistId ?? stored.playlistId, false, account))
}

export async function handleSimilarItemsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = extractNestedItemId(embyPath, 'Similar')
  const decoded = itemId ? decodeVirtualId(itemId) : undefined
  if (!decoded || decoded.kind !== 'qq-song') return undefined

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  const seed = stored?.song
  if (!seed) return emptyItemsResponse()

  const url = new URL(request.url)
  const page = requestPageParams(url)
  const limit = finiteFetchCount(desiredFetchCount(page), 20)
  const related = await searchQQMusicWindow([seed.singer, seed.albumName].filter(Boolean).join(' ') || seed.name, limit)
  const items = related.items
    .filter(song => song.songmid !== seed.songmid)
    .map(song => {
      rememberVirtualSong(song)
      return songToEmbyItem(song, undefined, false, authorizedLocalAccount(request))
    })
  return pagedItemsResponse(items, page, items.length)
}

async function searchQQMusicWindow(query: string, limit: number): Promise<WindowResult<MusicInfo>> {
  const songs: MusicInfo[] = []
  const pageSize = QQ_SEARCH_SONG_PAGE_SIZE
  let page = 1
  let allPage = 1
  let total = 0

  do {
    const result = await searchQQMusic(query, page, pageSize).catch(() => undefined)
    if (!result) break
    songs.push(...result.list)
    total = result.total
    allPage = result.allPage ?? Math.ceil(result.total / result.limit)
    if (result.list.length === 0 || reachedFetchLimit(songs.length, limit) || songs.length >= result.total) break
    page += 1
  } while (page <= allPage)

  const deduped = dedupeSongs(songs)
  return { items: sliceToFetchLimit(deduped, limit), total: total || deduped.length }
}

async function searchQQPlaylistsWindow(query: string, limit: number): Promise<WindowResult<QQPlaylistInfo>> {
  const playlists: QQPlaylistInfo[] = []
  const pageSize = QQ_PLAYLIST_PAGE_SIZE
  let page = 1
  let allPage = 1
  let total = 0

  do {
    const result = await searchQQPlaylists(query, page, pageSize).catch(() => undefined)
    if (!result) break
    playlists.push(...result.list)
    total = result.total
    allPage = result.allPage ?? Math.ceil(result.total / result.limit)
    if (result.list.length === 0 || reachedFetchLimit(playlists.length, limit) || playlists.length >= result.total) break
    page += 1
  } while (page <= allPage)

  const deduped = dedupePlaylists(playlists)
  return { items: sliceToFetchLimit(deduped, limit), total: total || deduped.length }
}

function filteredUpstreamTotal(upstream: { Items?: any[]; TotalRecordCount?: number } | undefined, filteredItems: any[]): number | undefined {
  const rawItems = upstream?.Items ?? []
  if (rawItems.length !== filteredItems.length) return filteredItems.length
  return upstream?.TotalRecordCount
}

function upstreamFirstPagedResponse(
  upstreamItems: any[],
  upstreamTotal: number | undefined,
  virtualItems: any[],
  virtualTotal: number,
  page: PageParams,
): Response {
  const realTotal = Number.isFinite(upstreamTotal) ? Math.max(upstreamTotal ?? 0, upstreamItems.length) : upstreamItems.length
  const total = realTotal + Math.max(virtualTotal, virtualItems.length)
  const desiredPageSize = page.limit ?? Math.max(upstreamItems.length + virtualItems.length, total)
  const pageItems: any[] = []

  if (page.startIndex < realTotal) {
    pageItems.push(...upstreamItems.slice(0, desiredPageSize))
  }

  const virtualStart = Math.max(page.startIndex - realTotal, 0)
  const virtualRemaining = Math.max(desiredPageSize - pageItems.length, 0)
  pageItems.push(...virtualItems.slice(virtualStart, virtualStart + virtualRemaining))

  return Response.json({
    Items: pageItems,
    TotalRecordCount: total,
  })
}

async function tryReadItemsResponse(
  request: Request,
  embyPath: string,
  pageOverride?: { startIndex?: number; limit?: number },
): Promise<{ Items?: any[]; TotalRecordCount?: number } | undefined> {
  try {
    return await fetchEmbyJson<{ Items?: any[]; TotalRecordCount?: number }>(
      `${embyPath}${await upstreamSearch(request, pageOverride)}`,
      {},
      { account: accountForUpstreamFallback(request) },
    )
  } catch {
    return undefined
  }
}

async function upstreamSearch(request: Request, pageOverride?: { startIndex?: number; limit?: number }): Promise<string> {
  const url = new URL(request.url)
  for (const key of ['ParentId', 'parentId']) {
    const value = url.searchParams.get(key)
    if (value && isMusicLibraryId(value)) {
      const upstreamMusicLibraryId = await getDefaultUpstreamMusicLibraryId().catch(() => undefined)
      if (upstreamMusicLibraryId) {
        url.searchParams.set(key, upstreamMusicLibraryId)
      } else {
        url.searchParams.delete(key)
      }
    }
  }
  if (pageOverride?.startIndex !== undefined) {
    url.searchParams.set('StartIndex', String(pageOverride.startIndex))
    url.searchParams.delete('startIndex')
  }
  if (pageOverride?.limit !== undefined) {
    url.searchParams.set('Limit', String(pageOverride.limit))
    url.searchParams.delete('limit')
  }
  return url.search
}
