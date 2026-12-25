import { db } from '@/lib/db'

export interface Snapshot<T> { value: T; updatedAt: number }

export function snapshotTime(user: string, scope: string, name: string) {
  return db.prepare('SELECT updated_at FROM music_snapshots WHERE user_id=? AND scope=? AND resource=?')
    .pluck().get(user, scope, name) as number | undefined
}

// A cold fetch also needs a timestamp so writes can fence it before the first value exists.
export function beginSnapshot(user: string, scope: string, name: string) {
  db.prepare(`INSERT OR IGNORE INTO music_snapshots(user_id,scope,resource,value_json,updated_at)
    VALUES (?,?,?,'null',?)`).run(user, scope, name, Date.now())
  return snapshotTime(user, scope, name)!
}

export function readSnapshot<T>(user: string, scope: string, name: string): Snapshot<T> | undefined {
  const row = db.prepare(`SELECT value_json, updated_at FROM music_snapshots
    WHERE user_id=? AND scope=? AND resource=?`).get(user, scope, name) as
    { value_json: string; updated_at: number } | undefined
  if (!row || row.value_json === 'null') return
  try {
    return { value: JSON.parse(row.value_json), updatedAt: row.updated_at }
  } catch {
    return
  }
}

export function saveSnapshot<T>(user: string, scope: string, name: string, value: T, expected: number) {
  const updatedAt = Math.max(Date.now(), expected + 1)
  const result = db.prepare(`UPDATE music_snapshots SET value_json=?,updated_at=?
    WHERE user_id=? AND scope=? AND resource=? AND updated_at=?`)
    .run(JSON.stringify(value), updatedAt, user, scope, name, expected)
  return result.changes ? { value, updatedAt } : undefined
}

export function clearSnapshots(user: string, scope: string, name: string) {
  db.prepare(`UPDATE music_snapshots SET value_json='null', updated_at=max(updated_at+1,?)
    WHERE user_id=? AND scope=? AND (resource=? OR instr(resource, ?)=1)`)
    .run(Date.now(), user, scope, name, name + ':')
}

export function updateSnapshots(fn: () => void) {
  db.transaction(fn).immediate()
}
