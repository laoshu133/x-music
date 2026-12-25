import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'
import { searchQQPlaylists } from '@/lib/qq/search'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { emptyImageResponse, fetchVirtualImageResponse, getTrackArtwork } from './artwork'
import { PlaylistError } from './playlist-scope'
import { currentSnapshot, readDetail, recommendations, rememberPlaylistSearch, remoteInfo, remotePlaylist, userLists, type Snapshot } from './playlist-source'
import { dedupePlaylists, duration, normalizeText } from './shared'
import type { VirtualId } from './virtual-ids'
import { loadVirtualAlbumSongs, rememberSongs } from './virtual-store'
import { readResource } from './resources'
import { connected } from './account-scope'
import { editable } from './playlists'

export type PlaylistRef = Extract<VirtualId, { kind: 'qq-playlist' | 'qq-daily' | 'qq-guess' }>

export function isPlaylistRef(ref?: VirtualId): ref is PlaylistRef {
  return ref?.kind === 'qq-playlist' || ref?.kind === 'qq-daily' || ref?.kind === 'qq-guess'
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
  editable: boolean
}

function stats(songs: MusicInfo[]) {
  return { songCount: songs.length, duration: songs.reduce((sum, song) => sum + duration(song), 0) }
}

function timestamp(time: string | undefined, fallback: string) {
  if (!time) return fallback
  const date = new Date(/^\d{10,13}$/.test(time) ? Number(time) * (time.length === 10 ? 1000 : 1) : time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : fallback
}

function sourceId(ref: PlaylistRef) {
  if (ref.kind === 'qq-playlist' && !/^[1-9]\d*$/.test(ref.id)) throw new PlaylistError('missing')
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
    editable: editable(info), playCount: info?.playCount, hasCover: Boolean(info?.img || snapshot?.image || !songs || songs.length),
    ...(songs ? stats(songs) : { songCount: Math.max(0, info?.total ?? 0), duration: 0 }),
  }
}

export async function listPlaylists(account: AccountRecord) {
  if (!connected(account)) return []
  const pinned = recommendations.map(async ({ id }) =>
    remoteSummary(account, id, undefined, await readDetail(account, id).catch(() => undefined)))
  const lists = userLists(account).then(items => Promise.all(items.map(async info =>
    remoteSummary(account, info.id, info, await readDetail(account, info.id).catch(() => undefined)))))
  const [first, rest] = await Promise.all([Promise.all(pinned), lists.catch(() => [])])
  return [...first, ...rest]
}

export async function searchPlaylists(account: AccountRecord, query: string, limit: number) {
  if (!connected(account)) return []
  const key = createHash('sha256').update(query).digest('hex')
  const result = await readResource(account, 'playlistSearch:' + key,
    request => request(() => searchQQPlaylists(query, 1, 50)), { persistent: false }).catch(() => undefined)
  const qq = dedupePlaylists(result?.list ?? []).slice(0, limit)
  rememberPlaylistSearch(account, qq)
  return qq.map(p => remoteSummary(account, p.id, p, currentSnapshot(account, p.id)))
}

export async function playlistSummary(account: AccountRecord, ref: PlaylistRef) {
  const id = sourceId(ref)
  const snapshot = await remotePlaylist(account, id)
  return remoteSummary(account, id, snapshot.info, snapshot)
}

export async function playlistDetail(account: AccountRecord, ref: PlaylistRef) {
  const id = sourceId(ref)
  const snapshot = await remotePlaylist(account, id)
  rememberSongs(account, snapshot.songs)
  return { summary: remoteSummary(account, id, snapshot.info, snapshot), songs: snapshot.songs }
}

export async function playlistPage(account: AccountRecord, ref: PlaylistRef | Extract<VirtualId, {kind: 'qq-album'}>,
  page: { startIndex: number; limit?: number }, search?: string | null) {
  const query = normalizeText(search?.trim() ?? '')
  const matches = (song: MusicInfo) => !query || normalizeText(`${song.name} ${song.singer} ${song.albumName}`).includes(query)
  const all = ref.kind === 'qq-album' ? loadVirtualAlbumSongs(ref.id, account) : (await playlistDetail(account, ref)).songs
  const filtered = all.filter(matches)
  const songs = filtered.slice(page.startIndex, page.limit ? page.startIndex + page.limit : undefined)
  if (ref.kind === 'qq-album') rememberSongs(account, songs)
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
  const id = sourceId(ref)
  const info = ref.kind === 'qq-playlist' ? await remoteInfo(account, id) : undefined
  const primary = await cover(request, info?.img)
  if (primary) return primary
  const { image, songs } = await remotePlaylist(account, id)
  const secondary = image !== info?.img && await cover(request, image)
  if (secondary) return secondary
  return songs[0] ? getTrackArtwork(request, songs[0], account) : emptyImageResponse()
}
