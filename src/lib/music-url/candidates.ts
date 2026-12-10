import { db } from '@/lib/db'
import type { MusicInfo } from '@/lib/types'
import { rankPlatformSongs } from './desktop-match'
import { desktopSearchSources, searchPlatformSongs, type PlatformSong, type SearchSource } from './platform-search'

export interface MusicUrlCandidate {
  source: string
  musicId: string
  matchedBy: 'source-id' | 'cache' | 'lookup'
  platformSong?: PlatformSong
}

interface CandidateCacheRecord {
  version: 2
  sources: SearchSource[]
  metadata: string
  songs: PlatformSong[]
  expiresAt: number
}

const CACHE_PREFIX = 'music-url.candidates.'
const SUCCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MISS_TTL_MS = 24 * 60 * 60 * 1000
const PARTIAL_TTL_MS = 60_000
const inflightLookups = new Map<string, Promise<PlatformSong[]>>()

export function cleanExpiredMusicUrlCandidates(now = Date.now()): number {
  return db.prepare(`
    DELETE FROM app_settings
    WHERE key GLOB ? AND CASE
      WHEN NOT json_valid(value_json) THEN 1
      WHEN COALESCE(json_extract(value_json, '$.version'), 0) <> 2 THEN 1
      WHEN COALESCE(json_type(value_json, '$.expiresAt'), '') NOT IN ('integer', 'real') THEN 1
      ELSE json_extract(value_json, '$.expiresAt') <= ?
    END
  `).run(`${CACHE_PREFIX}*`, now).changes
}

export async function* musicUrlCandidates(musicInfo: MusicInfo, sourceOrder: string[]): AsyncGenerator<MusicUrlCandidate> {
  yield { source: musicInfo.source, musicId: musicInfo.songmid, matchedBy: 'source-id' }

  const known = new Map<string, MusicUrlCandidate>()
  collectCandidatesFromUnknown(known, musicInfo.raw)
  for (const source of sourceOrder) {
    const candidate = known.get(source)
    if (candidate && source !== musicInfo.source) yield candidate
  }

  const sources = sourceOrder.filter((source): source is SearchSource =>
    desktopSearchSources.some(platform => platform === source) && !known.has(source))
  if (!sources.length || !musicInfo.name.trim()) return

  const metadata = JSON.stringify([musicInfo.name, musicInfo.singer, musicInfo.albumName, musicInfo.interval])
  const cached = readCandidateCache(musicInfo, sources, metadata)
  const songs = cached ?? await lookupCandidates(musicInfo, sources, metadata)
  for (const song of songs) {
    yield { source: song.source, musicId: song.musicId, platformSong: song, matchedBy: cached ? 'cache' : 'lookup' }
  }
}

function readCandidateCache(musicInfo: MusicInfo, sources: SearchSource[], metadata: string): PlatformSong[] | undefined {
  const row = db.prepare('SELECT value_json AS valueJson FROM app_settings WHERE key = ?')
    .get(cacheKey(musicInfo)) as { valueJson: string } | undefined
  if (!row) return undefined
  try {
    const cached = JSON.parse(row.valueJson) as CandidateCacheRecord
    if (cached.version !== 2 || cached.expiresAt <= Date.now() || cached.metadata !== metadata
      || cached.sources.join() !== sources.join()) return undefined
    if (Array.isArray(cached.songs)) return cached.songs
  } catch {
    return undefined
  }
}

function lookupCandidates(musicInfo: MusicInfo, sources: SearchSource[], metadata: string): Promise<PlatformSong[]> {
  const key = JSON.stringify([cacheKey(musicInfo), sources, metadata])
  const pending = inflightLookups.get(key)
  if (pending) return pending

  const lookup = searchCandidates(musicInfo, sources, metadata).finally(() => { inflightLookups.delete(key) })
  inflightLookups.set(key, lookup)
  return lookup
}

async function searchCandidates(musicInfo: MusicInfo, sources: SearchSource[], metadata: string): Promise<PlatformSong[]> {
  const keyword = [musicInfo.name.trim(), musicInfo.singer.trim()].filter(Boolean).join(' ')
  const signal = AbortSignal.timeout(15_000)
  const results = await Promise.allSettled(sources.map(source => searchPlatformSongs(source, keyword, signal)))
  const songs = rankPlatformSongs(musicInfo, results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []))
  const ttl = results.some(result => result.status === 'rejected') ? PARTIAL_TTL_MS : songs.length ? SUCCESS_TTL_MS : MISS_TTL_MS
  const cached: CandidateCacheRecord = { version: 2, sources, metadata, songs, expiresAt: Date.now() + ttl }
  db.prepare(`
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `).run(cacheKey(musicInfo), JSON.stringify(cached))
  return songs
}

function collectCandidatesFromUnknown(map: Map<string, MusicUrlCandidate>, value: unknown): void {
  if (!value || typeof value !== 'object') return
  const record = value as Record<string, unknown>
  for (const key of ['lxSources', 'alternateSources', 'otherSources', 'sourceIds', 'sources']) {
    collectCandidateContainer(map, record[key])
  }
}

function collectCandidateContainer(map: Map<string, MusicUrlCandidate>, value: unknown): void {
  if (!value) return
  if (Array.isArray(value)) {
    for (const item of value) collectCandidateItem(map, item)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if ('source' in record || 'platform' in record || 'musicId' in record || 'songmid' in record || 'id' in record) {
    collectCandidateItem(map, record)
    return
  }
  for (const [source, id] of Object.entries(record)) {
    if (typeof id === 'string') {
      collectCandidate(map, source, id)
    } else {
      collectCandidateItem(map, { source, ...(id && typeof id === 'object' ? id as Record<string, unknown> : {}) })
    }
  }
}

function collectCandidateItem(map: Map<string, MusicUrlCandidate>, value: unknown): void {
  if (!value || typeof value !== 'object') return
  const record = value as Record<string, unknown>
  const source = nonEmptyString(record.source) ?? nonEmptyString(record.platform)
  const musicId = nonEmptyString(record.musicId)
    ?? nonEmptyString(record.songmid)
    ?? nonEmptyString(record.songId)
    ?? nonEmptyString(record.id)
    ?? nonEmptyString(record.mid)
  if (source && musicId) {
    collectCandidate(map, source, musicId)
  }
}

function collectCandidate(
  map: Map<string, MusicUrlCandidate>,
  source: string | undefined,
  musicId: string | undefined,
): void {
  const normalizedSource = source?.trim()
  const normalizedMusicId = musicId?.trim()
  if (!normalizedSource || !normalizedMusicId || map.has(normalizedSource)) return
  map.set(normalizedSource, {
    source: normalizedSource,
    musicId: normalizedMusicId,
    matchedBy: 'source-id',
  })
}

function cacheKey(musicInfo: Pick<MusicInfo, 'source' | 'songmid'>): string {
  return `${CACHE_PREFIX}${musicInfo.source}.${musicInfo.songmid}`
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
