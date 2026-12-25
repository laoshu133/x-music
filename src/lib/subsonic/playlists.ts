import {
  listPrivatePlaylists, getPrivatePlaylist, savePrivatePlaylist, deletePrivatePlaylist, type PrivatePlaylist,
} from '@/lib/core/playlists'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { getQQPlaylistDetail, getQQUserPlaylists } from '@/lib/qq'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { recommendationSongs } from '@/lib/core/recommendations'
import type { MusicInfo } from '@/lib/types'
import { child, type Library } from './catalog'
import { ProtocolError } from './protocol'

export async function playlists(method: string, params: URLSearchParams, account: AccountRecord, lib: Library,
  resolve: (id: string) => Promise<MusicInfo>) {
  const owner = account.embyUsername
  const active = account.qqAuthState === 'active' && Boolean(account.qqCookie)
  const remoteOwner = { owner: owner === 'QQ Music' ? 'QQ 音乐' : 'QQ Music', public: false }
  const recommendations = [
    { id: 'qq_daily', name: '每日推荐', kind: 'daily' },
    { id: 'qq_guess', name: '猜你喜欢', kind: 'guess' },
  ] as const
  const remoteLists = async () => active
    ? (await getQQUserPlaylists({ cookie: account.qqCookie, limit: 1000 })).list
    : []
  const user = account.userId
  const id = params.get('playlistId') || params.get('id')
  const summary = (p: PrivatePlaylist) => ({
    id: p.id, name: p.name, comment: p.comment ?? undefined, owner, public: false,
    created: p.created, changed: p.changed, songCount: p.songIds.length,
  })
  if (method === 'getPlaylists') {
    const local = listPrivatePlaylists(user)
    const qq = await remoteLists().catch(() => [])
    const remote = qq.map(p => ({ id: 'qq_' + p.id, name: p.name, songCount: p.total ?? 0, ...remoteOwner }))
    const dynamic = active ? recommendations.map(({ id, name }) => ({ id, name, ...remoteOwner })) : []
    return { playlists: { playlist: [...dynamic, ...local.map(summary), ...remote] } }
  }
  if (id?.startsWith('qq_')) {
    if (method !== 'getPlaylist') throw new ProtocolError(50, 'QQ playlists are read-only')
    if (!active) throw new ProtocolError(50, 'QQ authorization required')
    const recommendation = recommendations.find(p => p.id === id)
    let name: string
    let songs: MusicInfo[]
    if (recommendation) {
      name = recommendation.name
      songs = await recommendationSongs(account, recommendation.kind)
    } else {
      if (!/^qq_\d+$/.test(id) || !(await remoteLists()).some(p => 'qq_' + p.id === id)) {
        throw new ProtocolError(70, 'Playlist not found')
      }
      const detail = await getQQPlaylistDetail(id.slice(3))
      name = detail.info.name
      songs = detail.list
    }
    db.transaction(() => {
      for (const song of songs) rememberVirtualSong(song, recommendation ? undefined : id.slice(3))
    })()
    const entry = songs.map(s => child(s, lib))
    return { playlist: { id, name, ...remoteOwner, songCount: entry.length, coverArt: entry[0]?.coverArt, entry } }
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
  return { playlist: { ...summary(record), entry } }
}
