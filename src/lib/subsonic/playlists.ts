import {
  listPlaylists, playlistArtwork as artwork, playlistDetail, type PlaylistRef, type PlaylistSummary,
} from '@/lib/core/playlist-library'
import { PlaylistError } from '@/lib/core/playlist-scope'
import { editPlaylist } from '@/lib/core/playlists'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { child, type Library } from './catalog'
import { ProtocolError } from './protocol'

function decode(id: string): PlaylistRef {
  if (id === 'qq_daily') return { kind: 'qq-daily' }
  if (id === 'qq_guess') return { kind: 'qq-guess' }
  if (id.startsWith('qq_')) return { kind: 'qq-playlist', id: id.slice(3) }
  throw new PlaylistError('missing')
}

function encode(ref: PlaylistRef) {
  if (ref.kind === 'qq-playlist') return 'qq_' + ref.id
  return ref.kind === 'qq-daily' ? 'qq_daily' : 'qq_guess'
}

export function playlistArtwork(request: Request, account: AccountRecord, key: string) {
  return artwork(request, account, decode(key.replace(/^pl_/, '')))
}

export async function playlists(method: string, params: URLSearchParams, account: AccountRecord, lib: Library,
  resolve: (id: string) => Promise<MusicInfo>) {
  const owner = account.username
  // ampcast infers edit permission solely from the owner. All clients still have server-side write checks.
  const ampcast = params.get('c')?.toLowerCase() === 'ampcast'
  const remoteOwner = ampcast ? (owner === 'QQ Music' ? 'QQ 音乐' : 'QQ Music') : owner
  const id = params.get('playlistId') || params.get('id')
  const summary = (p: PlaylistSummary) => {
    const key = encode(p.ref)
    return {
      id: key, name: p.name, comment: p.comment,
      owner: p.editable ? owner : remoteOwner, public: false,
      created: p.created, changed: p.changed, songCount: p.songCount, duration: p.duration,
      coverArt: p.hasCover ? 'pl_' + key : undefined,
    }
  }
  if (method === 'getPlaylists') {
    return { playlists: { playlist: (await listPlaylists(account)).map(summary) } }
  }
  const detail = async (ref: PlaylistRef) => {
    const result = await playlistDetail(account, ref)
    return { playlist: { ...summary(result.summary), entry: result.songs.map(s => child(s, lib)) } }
  }
  if (!id && method !== 'createPlaylist') throw new PlaylistError('missing')
  if (method === 'getPlaylist') return detail(decode(id!))
  const ref = id ? decode(id) : undefined
  if (ref && ref.kind !== 'qq-playlist') throw new PlaylistError('readonly')
  if (params.has('public') && params.get('public') !== 'false') throw new PlaylistError('unsupported')
  if (method === 'deletePlaylist') {
    await editPlaylist(account, { id: ref!.id, delete: true })
    return {}
  }
  const replace = method === 'createPlaylist'
  const add = params.getAll(replace ? 'songId' : 'songIdToAdd')
  if (add.length > 1000) throw new ProtocolError(10, 'Too many songs')
  const name = params.get('name')?.trim()
  if (!id && !name) throw new ProtocolError(10, 'Missing playlist name')
  const indices = params.getAll('songIndexToRemove')
  if (indices.some(i => !/^\d+$/.test(i))) throw new ProtocolError(10, 'Invalid song index')
  const songs = []
  for (const songId of add) songs.push(await resolve(songId))
  const key = await editPlaylist(account, {
    id: ref?.id, replace, add: songs, name, remove: indices.map(Number), comment: params.get('comment') ?? undefined,
  })
  return method === 'updatePlaylist' ? {} : detail({ kind: 'qq-playlist', id: key })
}
