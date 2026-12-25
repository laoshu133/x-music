import { getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { getQQSongDetail } from '@/lib/qq/song'
import { schedule } from './resources'
import type { MusicInfo, TrackRecord } from '@/lib/types'
import type { VirtualId } from './virtual-ids'
import { loadVirtualSong, rememberVirtualSong } from './virtual-store'
import type { AccountRecord } from '@/lib/db/accounts'
import { decodeClientVirtualId } from './shared'

export function trackRecordToMusicInfo(track: TrackRecord): MusicInfo {
  return {
    source: track.source,
    songmid: track.songmid,
    name: track.name,
    singer: track.singer,
    albumName: track.albumName,
    albumId: track.albumId,
    interval: track.interval,
    img: track.imageUrl,
    raw: parseTrackRawJson(track.rawJson),
  }
}

function parseTrackRawJson(rawJson: string | undefined): unknown {
  if (!rawJson) return undefined
  try {
    return JSON.parse(rawJson) as unknown
  } catch {
    return undefined
  }
}

export async function loadOrFetchVirtualSong(songmid: string, playlistId?: string): Promise<{ song: MusicInfo; playlistId?: string } | undefined> {
  const stored = loadVirtualSong(songmid)
  if (stored) return stored

  const tracked = getTrack('tx', songmid)
  if (tracked) {
    const song = trackRecordToMusicInfo(tracked)
    rememberVirtualSong(song, playlistId)
    return { song, playlistId }
  }

  const song = await schedule(() => getQQSongDetail(songmid)).catch(() => undefined)
  if (!song || song.songmid !== songmid) return undefined
  rememberVirtualSong(song, playlistId)
  return { song, playlistId }
}

export async function resolveSongVirtualId(itemId: string, account?: AccountRecord): Promise<Extract<VirtualId, { kind: 'qq-song' }> | undefined> {
  const decoded = decodeClientVirtualId(itemId)
  if (decoded?.kind === 'qq-song') return decoded

  const songmid = localSongmidForExternalItemId(itemId, account)
  if (songmid) return { kind: 'qq-song', songmid }

  return undefined
}

export function localSongmidForExternalItemId(itemId: string, account?: AccountRecord): string | undefined {
  const track = db.prepare(`
    SELECT t.songmid
    FROM tracks t
    WHERE t.source = 'tx'
      AND (t.songmid = @itemId OR json_extract(t.raw_json, '$.songId') = @numericItemId)
    LIMIT 1
  `).get({ itemId, numericItemId: Number(itemId) }) as { songmid?: string } | undefined
  return track?.songmid
}
