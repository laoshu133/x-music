import { favoriteTimes } from '@/lib/core/favorites'
import { getPrivatePlaylist, listPrivatePlaylists } from '@/lib/core/playlists'
import { searchTracks } from '@/lib/core/search'
import { library } from '@/lib/media-library'
import { searchQQPlaylists } from '@/lib/qq'
import type { QQPlaylistInfo } from '@/lib/types'
import { decodeVirtualId } from '../virtual-ids'
import { listVirtualSongs, rememberVirtualSong } from '../virtual-store'
import { extractItemId, extractNestedItemId, isGenresCollectionPath } from '../local-route-patterns'
import {
  QQ_PLAYLIST_PAGE_SIZE,
  MAX_EMBY_SEARCH_VIRTUAL_ITEMS,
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
} from './recommendations'
import {
  cachedLocalFavoriteSongs,
  listQQFavoriteSongs,
  localFavoriteStateForRequest,
  applyLocalFavoriteState,
  calibrateFavoriteTotal,
} from './favorites'
import { handleVirtualPlaylistItemsRequest, cachedLocalPlaylists } from './playlists'
import { authorizedLocalAccount } from './auth'
import {
  loadOrFetchVirtualSong,
  resolveSongVirtualId,
} from './track-mapping'
import {
  virtualContainerToEmbyItem,
  favoriteSongsToAlbumItems,
  favoriteSongsToGenreItems,
  songGenres,
  playlistToEmbyItem,
  privatePlaylistItem,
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
    const songsPromise = shouldIncludeType(requestedTypes, 'audio')
      ? timedResult(searchTracks(library(authorizedLocalAccount(request)), query, virtualSearchCount).catch(() => []))
      : Promise.resolve(undefined)
    const playlistsPromise = shouldIncludeType(requestedTypes, 'playlist')
      ? timedResult(searchQQPlaylistsWindow(query, virtualSearchCount))
      : Promise.resolve<TimedResult<WindowResult<QQPlaylistInfo>> | undefined>(undefined)
    const [songSearch, playlistSearch] = await Promise.all([songsPromise, playlistsPromise])
    const songs = songSearch?.result
    const playlists = playlistSearch?.result
    const virtualItems: any[] = []

    if (shouldIncludeType(requestedTypes, 'audio')) {
      virtualItems.push(...(songs ?? []).slice(0, MAX_EMBY_SEARCH_VIRTUAL_ITEMS)
        .map(song => {
          rememberVirtualSong(song)
          return songToEmbyItem(song, undefined, false, authorizedLocalAccount(request))
        }))
    }

    const account = authorizedLocalAccount(request)
    if (account && shouldIncludeType(requestedTypes, 'playlist')) {
      virtualItems.push(...listPrivatePlaylists(account.userId)
        .filter(p => normalizeText(p.name).includes(normalizeText(query))).map(privatePlaylistItem))
    }
    if (playlists) {
      virtualItems.push(...playlists.items
        .map(playlistToEmbyItem))
    }

    const response = pagedItemsResponse(virtualItems, searchPage)
    response.headers.set('Server-Timing', [
      songSearch ? `qq-search;dur=${Math.max(0, songSearch.durationMs)}` : undefined,
      playlistSearch ? `qq-playlists;dur=${Math.max(0, playlistSearch.durationMs)}` : undefined,
    ].filter(Boolean).join(', '))
    return response
  }

  if (filters.has('isplayed') && shouldIncludeType(requestedTypes, 'audio')) {
    const localItems = localPlayHistoryToEmbyItems(desiredCount, authorizedLocalAccount(request))
    const merged = sortPlayedItems(localItems, url.searchParams.get('SortBy') ?? url.searchParams.get('sortBy') ?? '')
    return pagedItemsResponse(merged, page)
  }

  if (filters.has('isfavorite') && shouldIncludeType(requestedTypes, 'audio')) {
    const favorites = await listQQFavoriteSongs(request, desiredCount)
    const localFavoriteState = localFavoriteStateForRequest(request)
    const virtualFavoriteSongs = applyLocalFavoriteState(favorites.items, localFavoriteState)
    const virtualItems = virtualFavoriteSongs
      .map((song, index) => {
        rememberVirtualSong(song)
        return favoriteSongToEmbyItem(song, index, authorizedLocalAccount(request))
      })
    const merged = sortFavoriteItems(virtualItems)
    const total = calibrateFavoriteTotal(request, merged.length, favorites.rawCount, favorites.complete === true)
    return pagedItemsResponse(merged, page, total)
  }

  if (filters.has('isfavorite')) return pagedItemsResponse([], page)
  if (!parentId || isMusicLibraryId(parentId) || requestedTypes.has('playlist')) {
    return handleLocalMusicLibraryItemsRequest(request, requestedTypes, page, filters)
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
    const localItems: Record<string, unknown>[] = applyLocalFavoriteState(songs.items, localFavoriteStateForRequest(request))
      .map((song, index) => {
        rememberVirtualSong(song)
        return favoriteSongToEmbyItem(song, index, authorizedLocalAccount(request))
      })
    const account = authorizedLocalAccount(request)
    const seen = new Set(localItems.map(item => item.Id))
    for (const song of library(account).songs.values()) {
      const item = songToEmbyItem(song, undefined, false, account)
      if (!seen.has(item.Id)) localItems.push(item)
    }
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
    const account = authorizedLocalAccount(request)
    if (account) items.push(...listPrivatePlaylists(account.userId).map(privatePlaylistItem))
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
  if (!isGenresCollectionPath(embyPath)) {
    return emptyItemsResponse()
  }

  const url = new URL(request.url)
  const includeTypes = parseIncludeTypes(url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes') ?? '')
  if (!shouldIncludeType(includeTypes, 'musicalbum')) {
    return emptyItemsResponse()
  }

  const page = requestPageParams(url)
  const favorites = await listQQFavoriteSongs(request, Number.POSITIVE_INFINITY)
  const favoriteSongs = applyLocalFavoriteState(favorites.items, localFavoriteStateForRequest(request))
  const qqGenres = favoriteSongsToGenreItems(favoriteSongs)
  return pagedItemsResponse(qqGenres, page)
}

export async function handleItemRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = extractItemId(embyPath)
  if (!itemId) return undefined
  const account = authorizedLocalAccount(request)

  const virtualItem = decodeClientVirtualId(itemId)
  if (virtualItem?.kind === 'private-playlist') {
    const playlist = account && getPrivatePlaylist(account.userId, virtualItem.id)
    return playlist ? Response.json(privatePlaylistItem(playlist)) : undefined
  }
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

  const favorite = account && favoriteTimes(account).has(stored.song.songmid)
  return Response.json(songToEmbyItem(stored.song, decoded.playlistId ?? stored.playlistId, favorite, account))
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
  const related = await searchTracks(library(authorizedLocalAccount(request)), [seed.singer, seed.albumName].filter(Boolean).join(' ') || seed.name, limit).catch(() => [])
  const items = related.slice(0, limit)
    .filter(song => song.songmid !== seed.songmid)
    .map(song => {
      rememberVirtualSong(song)
      return songToEmbyItem(song, undefined, false, authorizedLocalAccount(request))
    })
  return pagedItemsResponse(items, page, items.length)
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
