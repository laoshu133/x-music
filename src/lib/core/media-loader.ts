import { createHash } from 'node:crypto'
import { getConfiguredLxScriptUrl, resolveMusicUrl } from '@/lib/music-url/resolve'
import type { MusicInfo, MusicQuality, ResolvedMusicUrl } from '@/lib/types'

// Next can bundle the two protocol routes separately. Share only public resources
// in this process, never an account, response stream, WebDAV result or permission.
type Entry = { promise: Promise<unknown>; until: number; value?: unknown }
const runtime = globalThis as typeof globalThis & { xMusicPublicMedia?: Map<string, Entry> }
const entries = runtime.xMusicPublicMedia ??= new Map<string, Entry>()

export function sharedMedia<T>(kind: 'audio' | 'cover' | 'lyrics', identity: unknown[], load: () => Promise<T>,
  lifetime: (value: T) => number = () => 0, fresh = false) {
  const key = createHash('sha256').update(JSON.stringify([kind, ...identity])).digest('hex')
  const existing = entries.get(key)
  if (existing && existing.until > Date.now() && (!fresh || existing.until === Infinity)) {
    return { state: existing.until === Infinity ? 'joined' : 'hit', promise: existing.promise as Promise<T> }
  }
  if (entries.size >= 512) {
    for (const [id, entry] of entries) if (entry.until <= Date.now()) entries.delete(id)
    if (entries.size >= 512) entries.delete(entries.keys().next().value!)
  }
  const entry: Entry = { until: Infinity, promise: Promise.resolve() }
  const discard = () => { if (entries.get(key) === entry) entries.delete(key) }
  const promise = Promise.resolve().then(load).then(value => {
    const ttl = lifetime(value)
    if (ttl > 0 && entries.get(key) === entry) {
      entry.value = value
      entry.until = Date.now() + ttl
      setTimeout(discard, ttl).unref()
    } else discard()
    return value
  }).catch(error => { discard(); throw error })
  entry.promise = promise
  entries.set(key, entry)
  return { state: 'miss', promise }
}

export function loadAudio(song: MusicInfo, quality: MusicQuality, fresh = false) {
  return sharedMedia('audio', [song.source, song.songmid, quality, getConfiguredLxScriptUrl(),
    process.env.LX_MUSIC_SOURCE_ORDER, process.env.LX_SCRIPT_RUNNER_SOCKET], async () => {
    const value = await resolveMusicUrl(song, quality)
    const url = new URL(value.url)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error('Invalid media URL')
    if (value.expiresAt && new Date(value.expiresAt).getTime() <= Date.now()) throw new Error('Expired media URL')
    return value
  }, value => value.expiresAt ? Math.min(5000, new Date(value.expiresAt).getTime() - Date.now()) : 5000, fresh)
}

export function invalidateAudio(source: ResolvedMusicUrl) {
  // A late error on a former session must not evict a newer resolution.
  for (const [id, entry] of entries) if (entry.value === source) entries.delete(id)
}
