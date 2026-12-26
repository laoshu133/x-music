import { ensureTrack, getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { getAccountByUserId, type AccountRecord } from '@/lib/db/accounts'
import { addEvent, currentBinding, historyEvents, matchingEvent } from '@/lib/db/play-events'
import { getQQPlayHistory, resolveNumericSongId, syncQQPlayHistory } from '@/lib/qq/history'
import { mapQQSong } from '@/lib/qq/mapper'
import { QQMusicError } from '@/lib/qq/http'
import { getQQSongDetail } from '@/lib/qq/song'
import { logServiceEvent } from '@/lib/request-log'
import type { MusicInfo, MusicQuality, PlayHistoryRecord } from '@/lib/types'
import { reportPlayback } from './play-events'

export function playHistory(account: AccountRecord) {
  return db.prepare(`SELECT t.source, t.songmid, t.name, t.singer, t.album_id AS albumId,
    t.album_name AS albumName, t.interval, t.image_url AS img, COUNT(*) AS playCount,
    strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(e.played_at))) AS played
    FROM play_events e JOIN tracks t ON t.id=e.track_id
    WHERE e.user_id=? AND e.binding=? AND t.source='tx' GROUP BY t.id`).all(account.userId, account.qqUin) as
    (MusicInfo & { playCount: number; played: string })[]
}

type SubmittedPlay = { song: MusicInfo; quality: MusicQuality; playedAt?: string; playlistId?: string }

export function submitPlays(account: AccountRecord, plays: SubmittedPlay[], client = '', submitted = true) {
  db.transaction(() => {
    for (const play of plays) reportPlayback(account, { ...play, client, state: submitted ? 'submitted' : 'starting',
      playedAt: submitted ? play.playedAt : undefined })
  }).immediate()
}

export function recentPlays(account: AccountRecord, limit: number) {
  const grouped = new Map<string, { song: PlayHistoryRecord; playCount: number; lastPlayedAt: string }>()
  for (const event of historyEvents(account.userId, account.qqUin, limit)) {
    const key = `${event.source}:${event.songmid}`
    const existing = grouped.get(key)
    if (existing) {
      existing.playCount += 1
      if (event.playedAt > existing.lastPlayedAt) existing.lastPlayedAt = event.playedAt
      continue
    }
    grouped.set(key, {
      song: event,
      playCount: 1,
      lastPlayedAt: event.playedAt,
    })
  }

  return [...grouped.values()]
}

function activeAccount(userId: string, binding: string) {
  const account = getAccountByUserId(userId)
  return account?.status === 'active' && account.qqAuthState === 'active' && account.qqCookie &&
    binding && account.qqUin === binding ? account : undefined
}

export async function reportQQPlay({ eventId }: { eventId: number }, userId: string) {
  if (!Number.isSafeInteger(eventId) || eventId <= 0 || !userId) throw Error('Invalid history event')
  const binding = currentBinding(userId)
  const [event] = historyEvents(userId, binding, 1, eventId)
  if (!event || event.origin !== 'local' || event.reportedAt) {
    logServiceEvent('history_report_skipped', { userId, eventId, reason: !event ? 'missing_or_rebound' : 'already_synced' })
    return !event ? '记录已移除或绑定已变更，跳过上报' : '已同步，无需重复上报'
  }
  let reason = 'authorization_unavailable'
  try {
    if (!activeAccount(userId, binding)) throw Error()
    reason = 'song_metadata_unavailable'
    const musicInfo = resolveNumericSongId(event) ? event : await getQQSongDetail(event.songmid)
    if (musicInfo.songmid !== event.songmid || !resolveNumericSongId(musicInfo)) throw Error()
    const account = activeAccount(userId, binding)
    reason = 'authorization_changed'
    if (!account) throw Error()
    reason = 'qq_request_failed'
    const result = await syncQQPlayHistory({ cookie: account.qqCookie, musicInfo, playedAt: event.playedAt })
    if (!result.synced) throw Error()
    reason = 'report_status_write_failed'
    db.prepare('UPDATE play_events SET reported_at=CURRENT_TIMESTAMP WHERE user_id=? AND binding=? AND id=?')
      .run(userId, binding, eventId)
    logServiceEvent('history_reported', { eventId, userId, songmid: event.songmid })
    return '已上报 QQ 音乐'
  } catch {
    logServiceEvent('history_report_failed', { eventId, userId, songmid: event.songmid, reason }, 'error')
    throw Error('QQ history event ' + eventId + ' failed: ' + reason)
  }
}

async function importHistory(account: AccountRecord, limit: number) {
  const { userId, qqUin: binding } = account
  const current = activeAccount(userId, binding)
  if (!current) throw Error('QQ authorization unavailable')
  const remote = await getQQPlayHistory({ cookie: current.qqCookie, limit })
  return db.transaction(() => {
    if (!activeAccount(userId, binding)) throw Error('QQ binding changed')
    let pulled = 0
    let invalid = 0
    for (const item of remote.list.slice(0, limit)) {
      const song = item.track && mapQQSong(item.track)
      const seconds = Math.trunc(Number(item.lastTime))
      const date = new Date(seconds * 1000)
      if (!song || !(seconds > 0) || !Number.isFinite(date.getTime())) {
        invalid++
        continue
      }
      const track = getTrack(song.source, song.songmid) ?? ensureTrack(song)
      const playedAt = date.toISOString()
      if (matchingEvent(userId, binding, track.id, playedAt, true)) continue
      addEvent(userId, binding, track.id, '320k', playedAt, 'qq')
      pulled++
    }
    return { pulled, skipped: Math.min(remote.list.length, limit) - pulled, invalid }
  }).immediate()
}

export async function activatePlayHistory(account: AccountRecord) {
  try {
    const result = await importHistory(account, 100)
    logServiceEvent('history_imported', { userId: account.userId, ...result })
    return { result }
  } catch (error) {
    const payload = error instanceof QQMusicError ? error.payload as { requestCode?: number; historyCode?: number } : undefined
    const code = payload?.historyCode ?? payload?.requestCode
    const detail = Number.isSafeInteger(code) ? '（QQ ' + code + '）' : ''
    logServiceEvent('history_import_failed', { userId: account.userId, reason: 'qq_read_or_merge_failed', code }, 'error')
    return { warning: '最近播放拉取失败' + detail + '，已保留本地历史' }
  }
}
