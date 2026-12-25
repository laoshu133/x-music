import { db } from '@/lib/db'
import type { MusicQuality, PlayHistoryRecord } from '@/lib/types'

export function currentBinding(userId: string) {
  return (db.prepare('SELECT qq_uin FROM qq_authorizations WHERE user_id=?').get(userId) as
    { qq_uin: string } | undefined)?.qq_uin ?? ''
}

export function addEvent(userId: string, binding: string, trackId: number, quality: MusicQuality,
  playedAt: string, origin: 'local' | 'qq') {
  return Number(db.prepare(`INSERT INTO play_events(user_id,binding,track_id,quality,played_at,origin)
    VALUES (?,?,?,?,?,?)`).run(userId, binding, trackId, quality, playedAt, origin).lastInsertRowid)
}

// QQ only preserves seconds. Keep distinct millisecond submissions from local clients.
export function matchingEvent(userId: string, binding: string, trackId: number, playedAt: string, remote: boolean) {
  return (db.prepare(`SELECT id FROM play_events WHERE user_id=? AND binding=? AND track_id=?
    AND (played_at=? OR ((? OR origin='qq') AND unixepoch(played_at)=unixepoch(?))) LIMIT 1`)
    .get(userId, binding, trackId, playedAt, Number(remote), playedAt) as { id: number } | undefined)?.id
}

export function historyEvents(userId: string, binding: string, limit: number, eventId?: number) {
  return db.prepare(`SELECT e.id AS playEventId, e.quality, e.origin, e.reported_at AS reportedAt,
    strftime('%Y-%m-%dT%H:%M:%fZ',e.played_at) AS playedAt, t.source,t.songmid,t.name,t.singer,
    t.album_id AS albumId,t.album_name AS albumName,t.interval,t.image_url AS img,t.raw_json AS rawJson
    FROM play_events e JOIN tracks t ON t.id=e.track_id WHERE e.user_id=? AND e.binding=?
    ${eventId === undefined ? '' : 'AND e.id=?'}
    ORDER BY julianday(e.played_at) DESC,e.id DESC LIMIT ?`)
    .all(userId, binding, ...eventId === undefined ? [] : [eventId], limit)
    .map(row => {
      const { rawJson, ...event } = row as PlayHistoryRecord & { rawJson: string; origin: string; reportedAt: string | null }
      let raw: unknown
      try { raw = JSON.parse(rawJson) } catch { /* legacy tracks may lack metadata */ }
      return { ...event, raw }
    })
}

export type Session = { max_position_ms: number; event_id: number | null; updated_ms: number; ended: number }
export type SessionKey = [userId: string, binding: string, trackId: number, key: string]

export function readSession(key: SessionKey) {
  return db.prepare(`SELECT max_position_ms,event_id,updated_ms,ended FROM playback_sessions
    WHERE user_id=? AND binding=? AND track_id=? AND session_key=?`).get(...key) as Session | undefined
}

export function saveSession(key: SessionKey, position: number, eventId: number | null, ended: boolean, now: number) {
  db.prepare(`INSERT INTO playback_sessions(user_id,binding,track_id,session_key,max_position_ms,event_id,ended,updated_ms)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id,binding,track_id,session_key) DO UPDATE SET
    max_position_ms=excluded.max_position_ms,event_id=excluded.event_id,ended=excluded.ended,updated_ms=excluded.updated_ms`)
    .run(...key, position, eventId, Number(ended), now)
}
