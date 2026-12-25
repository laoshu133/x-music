import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { normalizeDbDateTime } from '@/lib/db/time'
import { isPlayableAudioPath } from '@/lib/cache/store'
import { isMusicQuality } from '@/lib/quality'
import type { MusicInfo, MusicQuality } from '@/lib/types'

export function archivedMedia(account?: AccountRecord, mid?: string) {
  const media = new Map<string, LocalFile>()
  if (!account?.webdavDsn) return media
  const rows = db.prepare(`
    SELECT json_extract(payload_json, '$.songmid') AS songmid,
      coalesce(json_extract(payload_json, '$.relativePath'), json_extract(payload_json, '$.embyPath')) AS path,
      json_extract(payload_json, '$.quality') AS quality, updated_at AS created
    FROM sync_events WHERE user_id=? AND type='webdav' AND status IN ('uploaded','skipped_existing')
      AND json_valid(payload_json) AND json_extract(payload_json, '$.source')='tx'
      ${mid ? "AND json_extract(payload_json, '$.songmid')=?" : ''}
    ORDER BY id DESC
  `).iterate(account.userId, ...(mid ? [mid] : [])) as Iterable<LocalFile & { songmid: string }>
  for (const row of rows) {
    if (media.has(row.songmid) || typeof row.path !== 'string') continue
    const path = row.path.replace(/^\/+/, '')
    if (!path || path.split('/').some(part => part === '..' || part === '.')) continue
    const quality = isMusicQuality(row.quality) ? row.quality : /\.flac$/i.test(path) ? 'flac' : '320k'
    media.set(row.songmid, { path, quality, created: normalizeDbDateTime(row.created) })
    if (mid) break
  }
  return media
}

type LocalRow = MusicInfo & {
  quality: MusicQuality
  finalPath?: string
  rawPath?: string
  size?: number
  created: string
}
export type LocalFile = { path: string; quality: MusicQuality; size?: number; created: string }

export function library(account?: AccountRecord, mid?: string) {
  const rows = db.prepare(`
    SELECT t.source, t.songmid, t.name, t.singer, t.album_name AS albumName,
      t.album_id AS albumId, t.interval, t.image_url AS img, t.created_at AS created,
      f.quality, f.final_path AS finalPath, f.raw_path AS rawPath, f.size_bytes AS size
    FROM track_files f JOIN tracks t ON t.id=f.track_id
    WHERE t.source='tx' AND f.status IN ('ready','cached_raw','tagging')
      ${mid ? 'AND t.songmid = ?' : ''}
    ORDER BY t.id, CASE f.quality WHEN 'flac' THEN 0 WHEN '320k' THEN 1 ELSE 2 END
  `).all(...(mid ? [mid] : [])) as LocalRow[]
  const songs = new Map<string, MusicInfo>()
  const files = new Map<string, LocalFile[]>()
  for (const row of rows) {
    const path = [row.finalPath, row.rawPath].find(p => p && isPlayableAudioPath(p))
    if (!path) continue
    const { source, songmid, name, singer, albumName, albumId, interval, img } = row
    songs.set(songmid, { source, songmid, name, singer, albumName, albumId, interval, img })
    const list = files.get(songmid) ?? []
    list.push({ path, quality: row.quality, size: row.size ?? undefined, created: normalizeDbDateTime(row.created) })
    files.set(songmid, list)
  }
  const remote = archivedMedia(account, mid)
  if (remote.size) {
    const archived = db.prepare(`
      SELECT source, songmid, name, singer, album_name AS albumName,
        album_id AS albumId, interval, image_url AS img
      FROM tracks WHERE source='tx' AND songmid IN (SELECT value FROM json_each(?))
      ORDER BY id
    `).iterate(JSON.stringify([...remote.keys()])) as Iterable<MusicInfo>
    for (const song of archived) {
      if (!songs.has(song.songmid)) songs.set(song.songmid, song)
    }
  }
  return { songs, files, remote }
}

export type Library = ReturnType<typeof library>
