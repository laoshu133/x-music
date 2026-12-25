import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'

export interface PrivatePlaylist {
  id: string
  name: string
  created: string
  changed: string
  comment?: string
  songIds: string[]
}

type Row = Omit<PrivatePlaylist, 'songIds'> & { songs_json: string }

function decode({ songs_json, ...metadata }: Row): PrivatePlaylist {
  return { ...metadata, songIds: JSON.parse(songs_json) }
}

// Keep the existing table and comment keys so upgrades retain user playlists.
const select = `
  SELECT p.id, p.name, p.created, p.changed, p.songs_json,
         json_extract(c.value_json, '$') AS comment
  FROM subsonic_playlists p
  LEFT JOIN app_settings c ON c.key='subsonic.comment.' || p.user_id || '.' || p.id
  WHERE p.user_id=?
`

export function listPrivatePlaylists(userId: string) {
  return (db.prepare(select + ' ORDER BY p.created, p.id').all(userId) as Row[]).map(decode)
}

export function getPrivatePlaylist(userId: string, id: string) {
  const row = db.prepare(select + ' AND p.id=?').get(userId, id) as Row | undefined
  return row && decode(row)
}

export function deletePrivatePlaylist(userId: string, id: string) {
  return db.transaction(() => {
    const { changes } = db.prepare('DELETE FROM subsonic_playlists WHERE id=? AND user_id=?').run(id, userId)
    if (changes) db.prepare('DELETE FROM app_settings WHERE key=?').run(`subsonic.comment.${userId}.${id}`)
    return changes > 0
  })()
}

export function savePrivatePlaylist(userId: string, input: {
  id?: string
  name?: string
  replace: boolean
  remove: Set<number>
  add: string[]
  comment?: string
}) {
  return db.transaction(() => {
    const current = input.id ? getPrivatePlaylist(userId, input.id) : undefined
    if (input.id && !current) return undefined
    const name = input.name?.trim() || current?.name
    if (!name) return undefined
    const existing = input.replace ? [] : current?.songIds ?? []
    const songs = [...existing.filter((_, i) => !input.remove.has(i)), ...input.add]
    const now = new Date().toISOString()
    const id = current?.id ?? randomUUID()
    db.prepare(`INSERT INTO subsonic_playlists(id,user_id,name,songs_json,created,changed)
      VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
        songs_json=excluded.songs_json,changed=excluded.changed WHERE user_id=excluded.user_id`)
      .run(id, userId, name, JSON.stringify(songs), current?.created ?? now, now)
    if (input.comment !== undefined) {
      db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json) VALUES (?,?)')
        .run(`subsonic.comment.${userId}.${id}`, JSON.stringify(input.comment))
    }
    return getPrivatePlaylist(userId, id)
  })()
}
