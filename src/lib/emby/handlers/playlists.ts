import { getPrivatePlaylist } from '@/lib/core/playlists'
import { resolveSongVirtualId, loadOrFetchVirtualSong } from '@/lib/core/track-mapping'
import { isRecentlyUnplayableSong } from '@/lib/music-url/unplayable'
import { getQQPlaylistDetail, getQQUserPlaylists } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { logServiceEvent } from '@/lib/request-log'
import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { loadVirtualAlbumSongs, rememberVirtualPlaylist, rememberVirtualSong } from '../virtual-store'
import { extractPlaylistId } from '../local-route-patterns'
import { QQ_PLAYLIST_PAGE_SIZE, QQ_RECOMMENDATION_PAGE_LIMIT } from './constants'
import {
  type WindowResult,
  requestPageParams,
  desiredFetchCount,
  finiteFetchCount,
  cappedPageParams,
  reachedFetchLimit,
  sliceToFetchLimit,
  pagedItemsResponse,
} from './pagination'
import { type CachedValue, emptyItemsResponse, readCachedValue, dedupeSongs } from './shared'
import { getQQRecommendationsPage, getQQDailyRecommendationsWindow } from './recommendations'
import { authorizedLocalAccount, qqCookieForRequest, localLibraryCacheKey } from './auth'
import { defaultVirtualPlaylist, playlistTimeMs, songToEmbyItem } from './items'
import { parseIncludeTypes, shouldIncludePlaylistTracks, matchesSongSearch } from './item-filters'

const localPlaylistsCache = new Map<string, CachedValue<QQPlaylistInfo[]>>()

export async function handlePlaylistItemsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const playlistId = extractPlaylistId(embyPath)
  if (!playlistId) return undefined

  const decoded = decodeVirtualId(playlistId)
  if (!decoded) return undefined
  return handleVirtualPlaylistItemsRequest(request, decoded, playlistId)
}

export async function handleVirtualPlaylistItemsRequest(request: Request, decoded: VirtualId, playlistId: string): Promise<Response | undefined> {
  const url = new URL(request.url)
  const includeTypes = parseIncludeTypes(url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes') ?? '')
  if (!shouldIncludePlaylistTracks(includeTypes)) {
    return emptyItemsResponse()
  }
  const requestedPage = requestPageParams(url)
  const page = decoded.kind === 'qq-guess'
    ? cappedPageParams(requestedPage, QQ_RECOMMENDATION_PAGE_LIMIT)
    : requestedPage
  const desiredCount = desiredFetchCount(page)

  let songs: MusicInfo[] = []
  let total: number | undefined
  let alreadyPaged = false
  if (decoded.kind === 'private-playlist') {
    const account = authorizedLocalAccount(request)
    const playlist = account && getPrivatePlaylist(account.userId, decoded.id)
    if (!playlist) return Response.json({ error: 'Playlist not found' }, { status: 404 })
    const search = url.searchParams.get('SearchTerm') ?? url.searchParams.get('searchTerm')
    const ids = search ? playlist.songIds : playlist.songIds.slice(page.startIndex, desiredCount)
    const entries = []
    for (const id of ids) {
      const key = await resolveSongVirtualId(id, account)
      if (!key) continue
      const stored = await loadOrFetchVirtualSong(key.songmid, key.playlistId)
      if (stored && matchesSongSearch(stored.song, search)) entries.push(songToEmbyItem(stored.song, undefined, false, account))
    }
    return search ? pagedItemsResponse(entries, page) : Response.json({ Items: entries, TotalRecordCount: playlist.songIds.length })
  }
  if (decoded.kind === 'qq-playlist') {
    const result = await getQQPlaylistSongsWindow(decoded.id, desiredCount)
    songs = result.items
    total = result.total
  } else if (decoded.kind === 'qq-album') {
    songs = loadVirtualAlbumSongs(decoded.id)
    total = songs.length
  } else if (decoded.kind === 'qq-guess') {
    const result = await getQQRecommendationsPage(request, page)
    songs = result.items
    total = result.total
    alreadyPaged = true
  } else if (decoded.kind === 'qq-daily') {
    const result = await getQQDailyRecommendationsWindow(request, desiredCount)
    songs = result.items
    total = result.total
  } else {
    return undefined
  }

  const searchTerm = url.searchParams.get('SearchTerm') ?? url.searchParams.get('searchTerm') ?? url.searchParams.get('search')
  const items = dedupeSongs(songs)
    .filter(song => !shouldFilterUnplayableVirtualPlaylistSong(decoded, song))
    .filter(song => matchesSongSearch(song, searchTerm))
    .map(song => {
      rememberVirtualSong(song, playlistId)
      return songToEmbyItem(song, playlistId, false, authorizedLocalAccount(request))
    })
  return alreadyPaged
    ? Response.json({ Items: items, TotalRecordCount: total ?? items.length })
    : pagedItemsResponse(items, page, total ?? items.length)
}

function shouldFilterUnplayableVirtualPlaylistSong(decoded: VirtualId, song: MusicInfo): boolean {
  return (decoded.kind === 'qq-guess' || decoded.kind === 'qq-daily') && isRecentlyUnplayableSong(song)
}

export async function listVirtualPlaylists(request: Request, limit: number): Promise<QQPlaylistInfo[]> {
  const result: QQPlaylistInfo[] = []

  try {
    result.push(...await listQQUserPlaylistsWindow(request, limit))
  } catch (error) {
    // User playlists require a valid QQ login; dynamic recommendation playlists still remain available.
    logServiceEvent('qq_user_playlists_load_failed', {
      error: error instanceof Error ? error.message : String(error),
    }, 'error')
  }

  result.unshift(defaultVirtualPlaylist('__daily__'), defaultVirtualPlaylist('__guess__'))

  const deduped = new Map<string, QQPlaylistInfo>()
  for (const playlist of result) {
    const key = playlist.id || playlist.name
    if (!deduped.has(key)) {
      rememberVirtualPlaylist(playlist)
      deduped.set(key, playlist)
    }
  }
  return [...deduped.values()].sort(compareVirtualPlaylists)
}

export async function cachedLocalPlaylists(request: Request, limit: number): Promise<QQPlaylistInfo[]> {
  const cacheKey = localLibraryCacheKey(request)
  return readCachedValue(localPlaylistsCache, cacheKey, async () => listVirtualPlaylists(request, Math.max(finiteFetchCount(limit), QQ_PLAYLIST_PAGE_SIZE)))
}

function compareVirtualPlaylists(a: QQPlaylistInfo, b: QQPlaylistInfo): number {
  const pinned = pinnedPlaylistRank(a) - pinnedPlaylistRank(b)
  if (pinned !== 0) return pinned
  const time = playlistTimeMs(b) - playlistTimeMs(a)
  if (time !== 0) return time
  return a.name.localeCompare(b.name)
}

function pinnedPlaylistRank(playlist: Pick<QQPlaylistInfo, 'id'>): number {
  if (playlist.id === '__daily__') return 0
  if (playlist.id === '__guess__') return 1
  return 2
}

async function listQQUserPlaylistsWindow(request: Request, limit: number): Promise<QQPlaylistInfo[]> {
  const playlists: QQPlaylistInfo[] = []
  let offset = 0
  const pageSize = QQ_PLAYLIST_PAGE_SIZE

  for (;;) {
    const result = await getQQUserPlaylists({
      cookie: qqCookieForRequest(request),
      offset,
      limit: pageSize,
    })
    playlists.push(...result.list)
    if (result.list.length === 0 || reachedFetchLimit(playlists.length, limit) || offset + result.list.length >= result.total) break
    offset += pageSize
  }

  return sliceToFetchLimit(playlists, limit)
}

async function getQQPlaylistSongsWindow(id: string, limit: number): Promise<WindowResult<MusicInfo>> {
  const detail = await getQQPlaylistDetail(id).catch(() => undefined)
  const songs = dedupeSongs(detail?.list ?? [])
  return { items: sliceToFetchLimit(songs, limit), total: detail?.total ?? songs.length }
}
