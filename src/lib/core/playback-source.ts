import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo, ResolvedMusicUrl } from '@/lib/types'
import { intervalToTicks } from './shared'
import { storageTarget } from './storage'

type Context = { client?: string; sessionId?: string }
type Entry = { target: string; song: MusicInfo; started: number; until: number; source: ResolvedMusicUrl | WeakRef<ResolvedMusicUrl> | null }
const sessions = new Map<string, Entry>()

function key(account: AccountRecord, songmid: string, context: Context) {
  const scope = context.sessionId ? ['session', context.sessionId] : ['client', context.client ?? '']
  return createHash('sha256').update(JSON.stringify([storageTarget(account), songmid, ...scope])).digest('hex')
}

function prune(now: number) {
  for (const [id, item] of sessions) if (item.until <= now) sessions.delete(id)
}
setInterval(() => prune(Date.now()), 60000).unref()

export function rememberPlayback(account: AccountRecord, song: MusicInfo, context: Context, source: ResolvedMusicUrl | null) {
  const started = Date.now()
  const id = key(account, song.songmid, context)
  const duration = (intervalToTicks(song.interval) ?? 300 * 1e7) / 10000
  sessions.delete(id)
  if (sessions.size >= 4096) sessions.delete(sessions.keys().next().value!)
  sessions.set(id, {
    target: storageTarget(account), song, started, until: started + Math.min(21600000, duration + 300000),
    source: source && !account.webdavDsn ? new WeakRef(source) : source,
  })
}

export function playingSongs(account: AccountRecord) {
  const target = storageTarget(account)
  const now = Date.now()
  return [...sessions.values()].filter(item => item.target === target && item.until > now).map(item => item.song)
}

export function playbackSource(account: AccountRecord, songmid: string, context: Context, playedAt?: string) {
  const id = key(account, songmid, context)
  const exact = sessions.get(id)
  // Some clients only send a session identifier with the progress report.
  const entry = exact ?? (context.sessionId ? sessions.get(key(account, songmid, {client: context.client})) : undefined)
  if (!entry || entry.until <= Date.now() || (playedAt && Date.parse(playedAt) < entry.started - 30000)) return
  return entry.source instanceof WeakRef ? entry.source.deref() : entry.source
}

export function releasePlayback(account: AccountRecord, songmid: string, context: Context, source: ResolvedMusicUrl) {
  const exact = key(account, songmid, context)
  const id = sessions.has(exact) ? exact : key(account, songmid, { client: context.client })
  const stored = sessions.get(id)?.source
  if ((stored instanceof WeakRef ? stored.deref() : stored) === source) sessions.delete(id)
}

export function isWebdavFallback(account: AccountRecord, songmid: string, context: Context = {}) {
  return playbackSource(account, songmid, context) === null
}
