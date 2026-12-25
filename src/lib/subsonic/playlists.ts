import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { getQQPlaylistDetail, getQQUserPlaylists } from '@/lib/qq'
import { rememberVirtualSong } from '@/lib/emby/virtual-store'
import type { MusicInfo } from '@/lib/types'
import { child, type Library } from './catalog'
import { ProtocolError } from './protocol'

type Playlist = { id: string; name: string; created: string; changed: string; songs_json: string }

export async function playlists(method: string, params: URLSearchParams, account: AccountRecord, lib: Library,
  resolve: (id: string) => Promise<MusicInfo>) {
  const owner = account.username
  const user = account.userId
  const id = params.get('playlistId') || params.get('id')
  const summary = (p: Playlist) => ({
    id: p.id, name: p.name, owner, public: false, created: p.created, changed: p.changed,
    songCount: (JSON.parse(p.songs_json) as string[]).length,
  })
  if (method === 'getPlaylists') {
    const local = db.prepare('SELECT * FROM subsonic_playlists WHERE user_id=? ORDER BY created').all(user) as Playlist[]
    const qq = account.qqAuthState === 'active'
      ? await getQQUserPlaylists({ cookie: account.qqCookie, limit: 1000 }).catch(() => undefined)
      : undefined
    const remote = (qq?.list ?? []).map(p => ({ id: 'qq_' + p.id, name: p.name, songCount: p.total ?? 0, owner, public: false }))
    return { playlists: { playlist: [...local.map(summary), ...remote] } }
  }
  if (id?.startsWith('qq_')) {
    if (method !== 'getPlaylist') throw new ProtocolError(50, 'QQ playlists are read-only')
    if (!/^qq_\d+$/.test(id)) throw new ProtocolError(70, 'Playlist not found')
    const detail = await getQQPlaylistDetail(id.slice(3))
    db.transaction(() => { for (const song of detail.list) rememberVirtualSong(song) })()
    return { playlist: { id, name: detail.info.name, songCount: detail.list.length, entry: detail.list.map(s => child(s, lib)) } }
  }
  const additions = params.getAll(method === 'createPlaylist' ? 'songId' : 'songIdToAdd')
  if (additions.length > 1000) throw new ProtocolError(10, 'Too many songs')
  if (method === 'createPlaylist' || method === 'updatePlaylist') {
    for (const songId of additions) await resolve(songId)
  }
  const record = db.transaction(() => {
    const current = id ? db.prepare('SELECT * FROM subsonic_playlists WHERE id=? AND user_id=?').get(id, user) as Playlist | undefined : undefined
    if (!current && (id || method !== 'createPlaylist')) throw new ProtocolError(70, 'Playlist not found')
    if (method === 'getPlaylist') return current
    if (method === 'deletePlaylist') {
      db.prepare('DELETE FROM subsonic_playlists WHERE id=? AND user_id=?').run(id, user)
      return
    }
    const name = params.get('name')?.trim() || current?.name
    if (!name) throw new ProtocolError(10, 'Missing playlist name')
    const remove = new Set(params.getAll('songIndexToRemove'))
    const existing: string[] = current && method === 'updatePlaylist' ? JSON.parse(current.songs_json) : []
    const songs = [...existing.filter((_, index) => !remove.has(String(index))), ...additions]
    const now = new Date().toISOString()
    const p = { id: current?.id ?? randomUUID(), name, songs_json: JSON.stringify(songs), created: current?.created ?? now, changed: now }
    db.prepare(`INSERT INTO subsonic_playlists(id,user_id,name,songs_json,created,changed)
      VALUES (@id,@user,@name,@songs_json,@created,@changed)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,songs_json=excluded.songs_json,changed=excluded.changed
      WHERE user_id=excluded.user_id`).run({ ...p, user })
    return p
  })()
  if (!record || method === 'updatePlaylist') return {}
  const songs: string[] = JSON.parse(record.songs_json)
  const entry = await Promise.all(songs.map(async songId => child(await resolve(songId), lib)))
  return { playlist: { ...summary(record), entry } }
}
