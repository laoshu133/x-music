import {
  listPrivatePlaylists, getPrivatePlaylist, savePrivatePlaylist, deletePrivatePlaylist, type PrivatePlaylist,
} from '@/lib/core/playlists'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { emptyImageResponse, fetchVirtualImageResponse, getTrackArtwork } from '@/lib/core/artwork'
import { decodeVirtualId } from '@/lib/core/virtual-ids'
import { previewPlaylists, recommendations, remotePlaylist, userLists } from './playlist-source'
import { loadVirtualSong, rememberVirtualSong } from '@/lib/core/virtual-store'
import type { MusicInfo } from '@/lib/types'
import { child, duration, type Library } from './catalog'
import { ProtocolError } from './protocol'

const coverId = (id: string) => 'pl_' + id

function timestamp(time: string | undefined, fallback: string) {
  if (!time) return fallback
  const date = new Date(/^\d{10,13}$/.test(time) ? Number(time) * (time.length === 10 ? 1000 : 1) : time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : fallback
}

export async function playlistArtwork(request: Request, account: AccountRecord, key: string,
  resolve: (id: string) => Promise<MusicInfo>) {
  const id = key.replace(/^pl_/, '')
  if (id.startsWith('qq_')) {
    const { info, image, songs } = await remotePlaylist(account, id)
    for (const value of new Set([info?.img, image])) {
      if (!value) continue
      const url = URL.parse(value, 'https://y.qq.com')
      if (!url || !/^https?:$/.test(url.protocol) || !/(^|\.)(gtimg\.cn|qq\.com)$/.test(url.hostname)) continue
      url.protocol = 'https:'
      const response = await fetchVirtualImageResponse(url.toString(), request)
      if (response.status === 200 && response.headers.get('content-type')?.startsWith('image/')) return response
      await response.body?.cancel().catch(() => undefined)
    }
    return songs.length ? getTrackArtwork(request, songs[0], account) : emptyImageResponse()
  }
  const list = getPrivatePlaylist(account.userId, id)
  if (!list) throw new ProtocolError(70, 'Playlist not found')
  return list.songIds.length ? getTrackArtwork(request, await resolve(list.songIds[0]), account) : emptyImageResponse()
}

export async function playlists(method: string, params: URLSearchParams, account: AccountRecord, lib: Library,
  resolve: (id: string) => Promise<MusicInfo>) {
  const owner = account.username
  const active = account.qqAuthState === 'active' && Boolean(account.qqCookie)
  // ampcast infers edit permission solely from the owner. All clients still have server-side write checks.
  const ampcast = params.get('c')?.toLowerCase() === 'ampcast'
  const remoteOwner = ampcast ? (owner === 'QQ Music' ? 'QQ 音乐' : 'QQ Music') : owner
  const user = account.userId
  const id = params.get('playlistId') || params.get('id')
  const summary = (p: PrivatePlaylist) => ({
    id: p.id, name: p.name, comment: p.comment ?? undefined, owner, public: false,
    created: p.created, changed: p.changed, songCount: p.songIds.length,
    coverArt: p.songIds.length ? coverId(p.id) : undefined,
    duration: p.songIds.reduce((sum, key) => {
      const item = decodeVirtualId(key)
      if (item?.kind !== 'qq-song') return sum
      const song = lib.songs.get(item.songmid) ?? loadVirtualSong(item.songmid)?.song
      return sum + (song ? duration(song) : 0)
    }, 0),
  })
  const remoteSummary = (key: string, name: string, songs?: MusicInfo[], time?: string, total?: number) => {
    const created = timestamp(time, account.createdAt)
    return {
      id: key, name, owner: remoteOwner, public: false, coverArt: coverId(key),
      songCount: songs?.length ?? (Number.isSafeInteger(total) && total! >= 0 ? total : 0),
      duration: songs?.reduce((sum, song) => sum + duration(song), 0) ?? 0,
      created, changed: created,
    }
  }
  if (method === 'getPlaylists') {
    const local = listPrivatePlaylists(user)
    if (!active) return { playlists: { playlist: local.map(summary) } }
    const qq = await userLists(account).catch(() => [])
    const previews = await previewPlaylists(account, qq, ampcast)
    const remote = qq.map(p => remoteSummary('qq_' + p.id, p.name, previews.get('qq_' + p.id)?.songs, p.time, p.total))
    const dynamic = recommendations.map(p => remoteSummary(p.id, p.name, previews.get(p.id)?.songs))
    return { playlists: { playlist: [...dynamic, ...local.map(summary), ...remote] } }
  }
  if (id?.startsWith('qq_')) {
    if (method !== 'getPlaylist') throw new ProtocolError(50, 'QQ playlists are read-only')
    const { info, name, songs } = await remotePlaylist(account, id)
    db.transaction(() => {
      for (const song of songs) rememberVirtualSong(song, info?.id)
    })()
    const entry = songs.map(s => child(s, lib))
    return { playlist: { ...remoteSummary(id, name, songs, info?.time), entry } }
  }
  if (!id && method !== 'createPlaylist') throw new ProtocolError(70, 'Playlist not found')
  if (method === 'deletePlaylist') {
    if (!deletePrivatePlaylist(user, id!)) throw new ProtocolError(70, 'Playlist not found')
    return {}
  }
  let record: PrivatePlaylist | undefined
  if (method === 'getPlaylist') {
    record = getPrivatePlaylist(user, id!)
  } else {
    const replace = method === 'createPlaylist'
    const add = params.getAll(replace ? 'songId' : 'songIdToAdd')
    if (add.length > 1000) throw new ProtocolError(10, 'Too many songs')
    const name = params.get('name')?.trim()
    if (!id && !name) throw new ProtocolError(10, 'Missing playlist name')
    const indices = params.getAll('songIndexToRemove')
    if (indices.some(i => !/^\d+$/.test(i))) throw new ProtocolError(10, 'Invalid song index')
    for (const songId of add) await resolve(songId)
    record = savePrivatePlaylist(user, {
      id: id || undefined, replace, add, name, remove: new Set(indices.map(Number)),
      comment: params.get('comment') ?? undefined,
    })
  }
  if (!record) throw new ProtocolError(70, 'Playlist not found')
  if (method === 'updatePlaylist') return {}
  const entry = await Promise.all(record.songIds.map(async songId => child(await resolve(songId), lib)))
  return { playlist: { ...summary(record), duration: entry.reduce((sum, song) => sum + song.duration, 0), entry } }
}
