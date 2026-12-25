import { ensureTrack, insertPlayEvent } from '@/lib/cache/store'
import { syncQQPlayHistoryBestEffort } from '@/lib/qq/history'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { enqueueArchiveAndSyncForSong } from './track-mapping'

export function recordPlay(account: AccountRecord, song: MusicInfo, quality: MusicQuality, playedAt?: string, playlistId?: string) {
  const track = ensureTrack(song)
  if (playedAt && db.prepare('SELECT 1 FROM play_events WHERE user_id=? AND track_id=? AND played_at=?')
    .get(account.userId, track.id, playedAt)) return false
  insertPlayEvent(track.id, quality, account.userId, playedAt)
  enqueueArchiveAndSyncForSong(account, song, 'playback_completed', playlistId)
  return true
}

export function playHistory(account: AccountRecord) {
  return db.prepare(`SELECT t.source, t.songmid, t.name, t.singer, t.album_id AS albumId,
    t.album_name AS albumName, t.interval, t.image_url AS img, COUNT(*) AS playCount,
    strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(e.played_at))) AS played
    FROM play_events e JOIN tracks t ON t.id=e.track_id
    WHERE e.user_id=? AND t.source='tx' GROUP BY t.id`).all(account.userId) as
    (MusicInfo & { playCount: number; played: string })[]
}

type SubmittedPlay = { song: MusicInfo; quality: MusicQuality; playedAt?: string; playlistId?: string }

// Only callers that defer reporting until submission use this path. Send after commit
// so retries and rolled-back batches never generate extra QQ play reports.
export function submitPlays(account: AccountRecord, plays: SubmittedPlay[]) {
  const inserted = db.transaction(() => plays.filter(({ song, quality, playedAt, playlistId }) =>
    recordPlay(account, song, quality, playedAt, playlistId)))()
  if (account.qqAuthState !== 'active' || !account.qqCookie) return
  for (const { song, quality, playedAt } of inserted) {
    syncQQPlayHistoryBestEffort({ cookie: account.qqCookie, musicInfo: song, quality, playedAt })
  }
}
