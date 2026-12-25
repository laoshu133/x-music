import type { AccountRecord } from '@/lib/db/accounts'
import { setSongFavorite } from '@/lib/core/favorites'
import { submitPlays } from '@/lib/core/history'
import { db } from '@/lib/db'
import { loadVirtualSong } from '@/lib/core/virtual-store'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { browse, groups, library, type Library } from './catalog'
import { ProtocolError } from './protocol'

type Kind = 'artist' | 'album'
type Catalog = ReturnType<typeof groups>

export function starredGroups(user: string, lib: Library) {
  const result: { artist: Catalog['artists']; album: Catalog['albums'] } = { artist: [], album: [] }
  const rows = db.prepare('SELECT kind, item_json, starred FROM subsonic_stars WHERE user_id=? ORDER BY starred DESC')
    .all(user) as { kind: Kind; item_json: string; starred: string }[]
  const catalog = groups([...new Map([...lib.history, ...lib.songs]).values()], lib)
  const current = {
    album: new Map(catalog.albums.map(item => [item.id, item])),
    artist: new Map(catalog.artists.map(item => [item.id, item])),
  }
  for (const row of rows) {
    const saved = JSON.parse(row.item_json)
    const item = current[row.kind].get(saved.id) ?? saved
    result[row.kind].push({ ...item, starred: row.starred, userRating: lib.rating.get(saved.id) })
  }
  return result
}

export async function personal(method: string, p: URLSearchParams, account: AccountRecord, resolve: (id: string) => Promise<MusicInfo>) {
  const user = account.userId
  const ids = p.getAll('id')
  const containers = method === 'scrobble' ? [] : (['album', 'artist'] as const)
    .flatMap(kind => p.getAll(kind + 'Id').map(id => ({ id, kind })))
  const count = ids.length + containers.length
  if (!count || count > 1000) throw new ProtocolError(10, 'Expected 1–1000 ids')
  if (method === 'scrobble' && p.get('submission') === 'false') return {}
  const times = method === 'scrobble' ? p.getAll('time') : []
  if ((times.length && times.length !== ids.length) || times.some(t => !/^\d+$/.test(t) || !Number.isFinite(new Date(Number(t)).getTime()))) {
    throw new ProtocolError(10, 'Expected one millisecond timestamp per song')
  }
  const tracks: MusicInfo[] = []
  for (const key of ids) tracks.push(await resolve(key))
  if (method === 'scrobble') {
    submitPlays(account, tracks.map((song, i) => ({
      song, quality: highestAvailableQuality(song), playlistId: loadVirtualSong(song.songmid)?.playlistId,
      playedAt: times[i] ? new Date(Number(times[i])).toISOString() : undefined,
    })))
    return {}
  }
  const lib = containers.length ? library(account) : undefined
  const changes = containers.map(({ id, kind }) => {
    if (method === 'unstar') return { id, kind }
    const catalog = browse(lib!, id)
    const item = catalog[kind === 'album' ? 'albums' : 'artists'].find(item => item.id === id)
    if (!item) throw new ProtocolError(70, 'Unknown album or artist')
    return { id, kind, item }
  })
  db.transaction(() => {
    for (const { id, kind, item } of changes) {
      if (!item) db.prepare('DELETE FROM subsonic_stars WHERE user_id=? AND item_id=?').run(user, id)
      else db.prepare(`INSERT OR IGNORE INTO subsonic_stars(user_id,item_id,kind,item_json,starred)
        VALUES (?,?,?,?,?)`).run(user, id, kind, JSON.stringify(item), new Date().toISOString())
    }
  })()
  for (const track of new Map(tracks.map(s => [s.songmid, s])).values()) {
    await setSongFavorite(account, track, method === 'star', loadVirtualSong(track.songmid)?.playlistId)
  }
  return {}
}
