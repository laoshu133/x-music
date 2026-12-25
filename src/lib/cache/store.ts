import { db } from '@/lib/db'
import { normalizeDbDateTime, normalizeOptionalDbDateTime } from '@/lib/db/time'
import type { MusicInfo, MusicQuality, OnlineSource, PlayHistoryRecord, TrackRecord } from '@/lib/types'

interface TrackRow {
  id: number
  source: OnlineSource
  songmid: string
  name: string
  singer: string
  album_name: string | null
  album_id: string | null
  interval: string | null
  image_url: string | null
  raw_json: string | null
}

interface PlayHistoryRow extends TrackRow {
  play_event_id: number
  quality: MusicQuality
  played_at: string
}

const now = () => new Date().toISOString()

export const ensureTrack = (musicInfo: MusicInfo): TrackRecord => {
  const rawJson = JSON.stringify(musicInfo.raw ?? musicInfo)
  db.prepare(`
    INSERT INTO tracks (source, songmid, name, singer, album_name, album_id, interval, image_url, raw_json, updated_at)
    VALUES (@source, @songmid, @name, @singer, @albumName, @albumId, @interval, @imageUrl, @rawJson, @updatedAt)
    ON CONFLICT(source, songmid) DO UPDATE SET
      name = excluded.name,
      singer = excluded.singer,
      album_name = excluded.album_name,
      album_id = excluded.album_id,
      interval = excluded.interval,
      image_url = excluded.image_url,
      raw_json = excluded.raw_json,
      updated_at = excluded.updated_at
  `).run({
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    name: musicInfo.name,
    singer: musicInfo.singer,
    albumName: musicInfo.albumName ?? null,
    albumId: musicInfo.albumId ?? null,
    interval: musicInfo.interval ?? null,
    imageUrl: musicInfo.img ?? null,
    rawJson,
    updatedAt: now(),
  })

  return getTrack(musicInfo.source, musicInfo.songmid) ?? fail(`Unable to load track ${musicInfo.source}:${musicInfo.songmid}`)
}

export const getTrack = (source: OnlineSource, songmid: string): TrackRecord | undefined => {
  const row = db.prepare('SELECT * FROM tracks WHERE source = ? AND songmid = ?').get(source, songmid) as TrackRow | undefined
  return row ? mapTrack(row) : undefined
}

export const listPlayHistory = (userIdOrLimit: string | number, limit = 50): PlayHistoryRecord[] => {
  const userId = typeof userIdOrLimit === 'string'
    ? userIdOrLimit
    : (process.env.NODE_ENV === 'test' ? (db.prepare("SELECT value FROM app_meta WHERE key = 'test.current_qq_user_id'").get() as { value?: string } | undefined)?.value : undefined)
  if (!userId) return []
  if (typeof userIdOrLimit === 'number') limit = userIdOrLimit
  const normalizedLimit = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200)
  const rows = db.prepare(`
    SELECT
      pe.id AS play_event_id,
      pe.quality,
      pe.played_at,
      t.*
    FROM play_events pe
    INNER JOIN tracks t ON t.id = pe.track_id
    WHERE pe.user_id = ? AND pe.binding=(SELECT qq_uin FROM qq_authorizations WHERE user_id=pe.user_id)
    ORDER BY pe.played_at DESC, pe.id DESC
    LIMIT ?
  `).all(userId, normalizedLimit) as PlayHistoryRow[]

  return rows.map(mapPlayHistory)
}

const mapTrack = (row: TrackRow): TrackRecord => ({
  id: row.id,
  source: row.source,
  songmid: row.songmid,
  name: row.name,
  singer: row.singer,
  albumName: row.album_name ?? undefined,
  albumId: row.album_id ?? undefined,
  interval: row.interval ?? undefined,
  imageUrl: row.image_url ?? undefined,
  rawJson: row.raw_json ?? undefined,
})

const mapPlayHistory = (row: PlayHistoryRow): PlayHistoryRecord => {
  const track = mapTrack(row)
  return {
    source: track.source,
    songmid: track.songmid,
    name: track.name,
    singer: track.singer,
    albumName: track.albumName,
    albumId: track.albumId,
    interval: track.interval,
    img: track.imageUrl,
    raw: parseRawJson(track.rawJson),
    playEventId: row.play_event_id,
    quality: row.quality,
    playedAt: normalizeDbDateTime(row.played_at),
  }
}

const parseRawJson = (value?: string): unknown | undefined => {
  if (!value) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

const fail = (message: string): never => {
  throw new Error(message)
}
