import { invalidateAudio } from './media-loader'
import { createHash } from 'node:crypto'
import { enqueueTrackArchive } from '@/lib/archive/track'
import { ensureTrack, getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import { addEvent, currentBinding, matchingEvent, readSession, saveSession, type SessionKey } from '@/lib/db/play-events'
import { createJob } from '@/lib/jobs'
import { logServiceEvent } from '@/lib/request-log'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { storageTarget } from './storage'
import { playbackSource, releasePlayback } from './playback-source'
import { intervalToTicks } from './shared'
import { connected } from './account-scope'

type Playback = {
  song: MusicInfo
  quality: MusicQuality
  playlistId?: string
  client: string
  sessionId?: string
  state: 'starting' | 'playing' | 'paused' | 'stopped' | 'completed' | 'submitted'
  positionMs?: number
  failed?: boolean
  ignoreScrobble?: boolean
  playbackRate?: number
  playedAt?: string
}

export function startPlayback(account: AccountRecord, song: MusicInfo, quality: MusicQuality,
  { client = '', sessionId }: { client?: string; sessionId?: string }) {
  reportPlayback(account, { song, quality, state: 'starting', client, sessionId })
}

export function reportPlayback(account: AccountRecord, input: Playback) {
  const { song, quality, state, positionMs, playedAt, sessionId } = input
  const { userId, qqUin: binding } = account
  const session = createHash('sha256').update(sessionId ? 'session:' + sessionId : 'client:' + input.client).digest('hex')
  const details = { userId, songmid: song.songmid, session: session.slice(0, 16), state }
  if (!connected(account)) return false
  const source = playbackSource(account, song.songmid, input, playedAt)
  const fallback = source === null
  if (input.failed) {
    if (source) invalidateAudio(source)
    logServiceEvent('playback_failed', { ...details, reason: 'client_report', positionMs, quality,
      webdavFallback: fallback, device: createHash('sha256').update(input.client).digest('hex').slice(0, 16) }, 'error')
  }
  try {
    const recorded = db.transaction(() => {
      if (currentBinding(userId) !== binding) {
        logServiceEvent('playback_ignored', { ...details, reason: 'binding_changed' })
        return false
      }
      const track = getTrack(song.source, song.songmid) ?? ensureTrack(song)
      const key: SessionKey = [userId, binding, track.id, session]
      const now = Date.now()
      let previous = readSession(key)
      const duration = (intervalToTicks(song.interval ?? track.interval) ?? 0) / 10000
      const submitted = state === 'submitted'
      const ended = submitted || state === 'completed' || state === 'stopped'
      // A timestamp identifies an offline submission. A submission after a progress
      // report may carry the start time instead of the time playback crossed 50%.
      if (playedAt && matchingEvent(userId, binding, track.id, playedAt, false)) return false
      if (!sessionId && previous) {
        const remaining = Math.max(0, duration - previous.max_position_ms) / (input.playbackRate ?? 1)
        const expired = now - previous.updated_ms > remaining + 30 * 60_000
        const newSubmission = submitted && playedAt && previous.ended && !previous.max_position_ms
        if (state === 'starting' || expired || newSubmission) previous = undefined
      }
      const position = Math.max(previous?.max_position_ms ?? 0, state === 'starting' || input.ignoreScrobble ? 0 : positionMs ?? 0)
      const qualified = !input.failed && !input.ignoreScrobble && (submitted || state === 'completed' ||
        (state !== 'starting' && duration > 0 && position > duration / 2))
      let eventId = previous?.event_id ?? null
      const inserted = qualified && !eventId
      if (inserted) {
        eventId = addEvent(userId, binding, track.id, source?.quality ?? quality, playedAt ?? new Date(now).toISOString(), 'local')
        createJob({ type: 'history.report', userId, payload: { eventId }, dedupeKey: String(eventId) })
        if (account.webdavDsn && source !== undefined && enqueueTrackArchive({ userId, source: song.source, songmid: song.songmid, musicInfo: song,
            reason: fallback ? 'webdav_assets' : 'playback_completed', playlistId: input.playlistId }, source ?? undefined, storageTarget(account))) {
          db.prepare('UPDATE play_events SET archive_requested=1 WHERE id=?').run(eventId)
        }
      }
      saveSession(key, position, eventId, ended || Boolean(previous?.ended), now)
      logServiceEvent('playback_report', { ...details, positionMs, maxPositionMs: position, durationMs: duration,
        eventId, inserted, webdavFallback: fallback, reason: input.ignoreScrobble ? 'ignored' : inserted ? 'qualified' : eventId ? 'duplicate' : !position ? 'no_progress' :
          !duration ? 'unknown_duration' : 'below_threshold' })
      return inserted
    }).immediate()
    if (source && (recorded || input.failed)) releasePlayback(account, song.songmid, input, source)
    return recorded
  } catch (error) {
    logServiceEvent('playback_failed', { ...details, reason: 'transaction_failed' }, 'error')
    throw error
  }
}
