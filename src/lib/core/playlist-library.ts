import { getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { isRecentlyUnplayableSong } from '@/lib/music-url/unplayable'
import { searchQQPlaylists } from '@/lib/qq'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { emptyImageResponse, fetchVirtualImageResponse, getTrackArtwork } from './artwork'
import { radioPage } from './playlist-radio'
import { PlaylistError } from './playlist-scope'
import {
  currentSnapshot, previewPlaylists, recommendations, rememberPlaylistSearch, remoteInfo, remotePlaylist, userLists, type Snapshot,
} from './playlist-source'
import { getPrivatePlaylist, listPrivatePlaylists, type PrivatePlaylist } from './playlists'
import { dedupePlaylists, duration, normalizeText } from './shared'
import { loadOrFetchVirtualSong, resolveSongVirtualId, trackRecordToMusicInfo } from './track-mapping'
import { decodeVirtualId, type VirtualId } from './virtual-ids'
import { loadVirtualAlbumSongs, loadVirtualSong, rememberVirtualSong } from './virtual-store'

export type PlaylistRef = Extract<VirtualId, { kind: 'private-playlist' | 'qq-playlist' | 'qq-daily' | 'qq-guess' }>

export function isPlaylistRef(ref?: VirtualId): ref is PlaylistRef {
  return ref?.kind === 'private-playlist' || ref?.kind === 'qq-playlist' || ref?.kind === 'qq-daily' || ref?.kind === 'qq-guess'
}

export interface PlaylistSummary {
  ref: PlaylistRef
  name: string
  comment?: string
  author?: string
  playCount?: string
  created: string
  changed: string
  songCount: number
  duration: number
  hasCover: boolean
}

function stats(songs: MusicInfo[]) {
  return { songCount: songs.length, duration: songs.reduce((sum, song) => sum + duration(song), 0) }
}

function localSummary(list: PrivatePlaylist, songs?: MusicInfo[]): PlaylistSummary {
  const known = songs ?? list.songIds.flatMap(id => {
    const ref = decodeVirtualId(id)
    if (ref?.kind !== 'qq-song') return []
    const cached = loadVirtualSong(ref.songmid)
    if (cached) return [cached.song]
    const track = getTrack('tx', ref.songmid)
    return track ? [trackRecordToMusicInfo(track)] : []
  })
  const count = songs?.length ?? list.songIds.length
  return {
    ref: { kind: 'private-playlist', id: list.id }, name: list.name, comment: list.comment ?? undefined,
    created: list.created, changed: list.changed, songCount: count, duration: stats(known).duration, hasCover: count > 0,
  }
}

function timestamp(time: string | undefined, fallback: string) {
  if (!time) return fallback
  const date = new Date(/^\d{10,13}$/.test(time) ? Number(time) * (time.length === 10 ? 1000 : 1) : time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : fallback
}

type RemoteRef = Exclude<PlaylistRef, { kind: 'private-playlist' }>
function sourceId(ref: RemoteRef) {
  return ref.kind === 'qq-playlist' ? ref.id : ref.kind === 'qq-daily' ? 'daily' : 'guess'
}

function remoteSummary(account: AccountRecord, id: string, info?: QQPlaylistInfo, snapshot?: Snapshot): PlaylistSummary {
  const songs = snapshot?.songs
  const created = timestamp(info?.time, account.createdAt)
  const rec = recommendations.find(p => p.id === id)
  if (!info && !rec) throw new PlaylistError('missing')
  return {
    ref: info ? { kind: 'qq-playlist', id } : { kind: id === 'daily' ? 'qq-daily' : 'qq-guess' },
    name: info?.name ?? rec!.name, created, changed: created, comment: info?.desc, author: info?.author,
    playCount: info?.playCount, hasCover: Boolean(info?.img || snapshot?.image || !songs || songs.length),
    ...(songs ? stats(songs) : { songCount: Math.max(0, info?.total ?? 0), duration: 0 }),
  }
}

function connected(account: AccountRecord) {
  return account.qqAuthState === 'active' && Boolean(account.qqCookie)
}

export async function listPlaylists(account: AccountRecord, lazy = false) {
  const local = listPrivatePlaylists(account.userId).map(p => localSummary(p))
  if (!connected(account)) return local
  const qq = await userLists(account).catch(() => [])
  const snapshots = await previewPlaylists(account, qq, lazy)
  return [
    ...recommendations.map(p => remoteSummary(account, p.id, undefined, snapshots.get(p.id))),
    ...local,
    ...qq.map(p => remoteSummary(account, p.id, p, snapshots.get(p.id))),
  ]
}

export async function searchPlaylists(account: AccountRecord, query: string, limit: number) {
  const local = listPrivatePlaylists(account.userId)
    .filter(p => normalizeText(p.name).includes(normalizeText(query))).map(p => localSummary(p))
  if (!connected(account)) return local
  const result = await searchQQPlaylists(query, 1, 50).catch(() => undefined)
  const qq = dedupePlaylists(result?.list ?? []).slice(0, limit)
  rememberPlaylistSearch(account, qq)
  return [...local, ...qq.map(p => remoteSummary(account, p.id, p, currentSnapshot(account, p.id, p)))]
}

function privateList(account: AccountRecord, id: string) {
  const list = getPrivatePlaylist(account.userId, id)
  if (!list) throw new PlaylistError('missing')
  return list
}

export async function playlistSummary(account: AccountRecord, ref: PlaylistRef) {
  if (ref.kind === 'private-playlist') return localSummary(privateList(account, ref.id))
  const id = sourceId(ref)
  const info = ref.kind === 'qq-playlist' ? await remoteInfo(account, id) : undefined
  return remoteSummary(account, id, info, currentSnapshot(account, id, info))
}

async function privateTrack(account: AccountRecord, id: string) {
  const key = await resolveSongVirtualId(id, account)
  return key && (await loadOrFetchVirtualSong(key.songmid, key.playlistId))?.song
}

function remember(songs: MusicInfo[], id?: string) {
  db.transaction(() => {
    for (const song of songs) rememberVirtualSong(song, id)
  })()
}

export async function playlistDetail(account: AccountRecord, ref: PlaylistRef) {
  if (ref.kind === 'private-playlist') {
    const list = privateList(account, ref.id)
    const songs = (await Promise.all(list.songIds.map(id => privateTrack(account, id))))
      .filter((s): s is MusicInfo => Boolean(s))
    return { summary: localSummary(list, songs), songs }
  }
  const id = sourceId(ref)
  const snapshot = await remotePlaylist(account, id)
  const { info, songs } = snapshot
  remember(songs, info?.id)
  return { summary: remoteSummary(account, id, info, snapshot), songs }
}

export async function playlistPage(account: AccountRecord, ref: PlaylistRef | Extract<VirtualId, {kind: 'qq-album'}>,
  page: { startIndex: number; limit?: number }, search?: string | null) {
  const query = normalizeText(search?.trim() ?? '')
  const matches = (song: MusicInfo) => !query || normalizeText(`${song.name} ${song.singer} ${song.albumName}`).includes(query)
  // Direct radio clients can skip ahead. A materialized first page uses the same snapshot as the catalog.
  const snapshot = ref.kind === 'qq-guess' && currentSnapshot(account, 'guess')
  if (ref.kind === 'qq-guess' && (!snapshot || (page.startIndex > 0 && page.startIndex >= snapshot.songs.length))) {
    const { items, total } = await radioPage(account, page)
    const songs = items.filter(s => !isRecentlyUnplayableSong(s) && matches(s))
    remember(songs)
    return { songs, total }
  }
  const all = ref.kind === 'qq-album' ? loadVirtualAlbumSongs(ref.id) : (await playlistDetail(account, ref)).songs
  const filtered = all.filter(matches)
  const songs = filtered.slice(page.startIndex, page.limit ? page.startIndex + page.limit : undefined)
  if (ref.kind === 'qq-album') remember(songs)
  return { songs, total: filtered.length }
}

async function cover(request: Request, value?: string) {
  if (!value) return
  const url = URL.parse(value, 'https://y.qq.com')
  if (!url || !/^https?:$/.test(url.protocol) || !/(^|\.)(gtimg\.cn|qq\.com)$/.test(url.hostname)) return
  url.protocol = 'https:'
  const response = await fetchVirtualImageResponse(url.toString(), request).catch(() => undefined)
  if (response?.status === 200 && response.headers.get('content-type')?.startsWith('image/')) return response
  await response?.body?.cancel().catch(() => undefined)
}

export async function playlistArtwork(request: Request, account: AccountRecord, ref: PlaylistRef) {
  let first: MusicInfo | undefined
  if (ref.kind === 'private-playlist') {
    const id = privateList(account, ref.id).songIds[0]
    if (id) first = await privateTrack(account, id)
  } else {
    const id = sourceId(ref)
    const info = ref.kind === 'qq-playlist' ? await remoteInfo(account, id) : undefined
    const primary = await cover(request, info?.img)
    if (primary) return primary
    const { image, songs } = await remotePlaylist(account, id)
    const secondary = image !== info?.img && await cover(request, image)
    if (secondary) return secondary
    first = songs[0]
  }
  return first ? getTrackArtwork(request, first, account) : emptyImageResponse()
}
