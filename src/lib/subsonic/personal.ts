import { ensureTrack, insertPlayEvent } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { setLocalFavorite } from '@/lib/db/favorites'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { browse, groups, library } from './catalog'
import { ProtocolError } from './protocol'

type Kind = 'artist' | 'album'
type Catalog = ReturnType<typeof groups>

export function starredGroups(user: string) {
  const result: { artist: Catalog['artists']; album: Catalog['albums'] } = { artist: [], album: [] }
  const rows = db.prepare('SELECT kind, item_json, starred FROM subsonic_stars WHERE user_id=? ORDER BY starred DESC')
    .all(user) as { kind: Kind; item_json: string; starred: string }[]
  for (const row of rows) result[row.kind].push({ ...JSON.parse(row.item_json), starred: row.starred })
  return result
}

export async function personal(method: string, p: URLSearchParams, user: string, resolve: (id: string) => Promise<MusicInfo>) {
  const ids = p.getAll('id')
  const containers = method === 'scrobble' ? [] : (['album', 'artist'] as const)
    .flatMap(kind => p.getAll(kind + 'Id').map(id => ({ id, kind })))
  const count = ids.length + containers.length
  if (!count || count > 1000) throw new ProtocolError(10, 'Expected 1–1000 ids')
  if (method === 'scrobble' && p.get('submission') === 'false') return {}
  const times = p.getAll('time')
  const tracks: MusicInfo[] = []
  for (const key of ids) tracks.push(await resolve(key))
  const lib = containers.length ? library() : undefined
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
    tracks.forEach((track, i) => {
      if (method !== 'scrobble') return setLocalFavorite(track, method === 'star', user)
      const date = new Date(Number(times[i]))
      const played = Number.isFinite(date.getTime()) ? date.toISOString() : undefined
      insertPlayEvent(ensureTrack(track).id, highestAvailableQuality(track), user, played)
    })
  })()
  return {}
}
