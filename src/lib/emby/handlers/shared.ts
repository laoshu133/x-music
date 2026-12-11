import { qqArtworkUrl } from '@/lib/qq/artwork'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import type { MusicInfo, MusicQuality, QQPlaylistInfo } from '@/lib/types'
import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { loadVirtualAlbumSongs, loadVirtualPlaylist, loadVirtualSong } from '../virtual-store'
import crypto from 'node:crypto'
import path from 'node:path'
import { MUSIC_LIBRARY_ID, LOCAL_LIBRARY_CACHE_TTL_MS } from './constants'

export type TimedResult<T> = {
  result: T
  durationMs: number
}

export type CachedValue<T> = {
  value?: T
  expiresAt: number
  promise?: Promise<T>
}

export function readFirstString(values: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = values[key]
    if (typeof value === 'string') return value
  }
  return ''
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function pathEquals(path: string, expected: string): boolean {
  return path.toLowerCase() === expected.toLowerCase()
}

export function emptyItemsResponse(): Response {
  return Response.json({ Items: [], TotalRecordCount: 0 })
}

export function isUsableUpstreamResponse(response: Response | undefined): response is Response {
  if (!response) return false
  return response.ok || response.status === 206
}

function debugBackgroundSync(message: string, error?: unknown): void {
  if (process.env.X_MUSIC_DEBUG_BACKGROUND_SYNC === '1') console.debug(message, error ?? '')
}

export function audioQualityBitrate(quality: MusicQuality): number {
  if (quality === 'flac') return 900_000
  if (quality === '320k') return 320_000
  return 128_000
}

export function summarizeMediaUrl(value: string): Record<string, unknown> {
  try {
    const url = new URL(value)
    return {
      protocol: url.protocol.replace(/:$/, ''),
      host: url.host,
      pathnameExt: path.extname(url.pathname).toLowerCase() || undefined,
    }
  } catch {
    return {
      pathnameExt: path.extname(value).toLowerCase() || undefined,
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function availableSongQualities(musicInfo: MusicInfo): MusicQuality[] {
  const available = new Set((musicInfo.types ?? [])
    .map(item => item.type)
    .filter((quality): quality is MusicQuality => quality === 'flac' || quality === '320k' || quality === '128k'))
  const ordered = qualityFallbacks('flac').filter(quality => available.has(quality))
  return ordered.length ? ordered : qualityFallbacks('flac')
}

export async function readCachedValue<T>(
  cache: Map<string, CachedValue<T>>,
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const now = Date.now()
  const cached = cache.get(key)
  if (cached?.value !== undefined && cached.expiresAt > now) return cached.value
  if (cached?.promise) return cached.promise

  const promise = loader()
    .then(value => {
      cache.set(key, { value, expiresAt: Date.now() + LOCAL_LIBRARY_CACHE_TTL_MS })
      return value
    })
    .catch(error => {
      cache.delete(key)
      throw error
    })
  cache.set(key, { value: cached?.value, expiresAt: cached?.expiresAt ?? 0, promise })
  return promise
}

export function randomShuffle<T>(items: T[]): T[] {
  const result = [...items]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1)
    const current = result[index]
    result[index] = result[swapIndex]
    result[swapIndex] = current
  }
  return result
}

export function parseTimeMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return normalizeTimestampMs(value)
  if (typeof value !== 'string' || !value.trim()) return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return normalizeTimestampMs(numeric)
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

function normalizeTimestampMs(value: number): number {
  if (value <= 0) return 0
  return value < 100_000_000_000 ? value * 1000 : value
}

export function virtualImageUrl(id: ReturnType<typeof decodeVirtualId>): string | undefined {
  if (!id) return undefined
  if (id.kind === 'qq-song') return loadVirtualSong(id.songmid)?.song.img || undefined
  if (id.kind === 'qq-playlist') return loadVirtualPlaylist(id.id)?.img || undefined
  if (id.kind === 'qq-album') {
    return loadVirtualAlbumSongs(id.id).find(song => song.img)?.img
      ?? (looksLikeQQSongMid(id.id) ? qqArtworkUrl(id.id) : undefined)
  }
  if (id.kind === 'qq-daily') return loadVirtualPlaylist('__daily__')?.img || undefined
  if (id.kind === 'qq-guess') return loadVirtualPlaylist('__guess__')?.img || undefined
  return undefined
}

export function decodeClientVirtualId(id: string): VirtualId | undefined {
  return decodeVirtualId(id.startsWith('pl-') ? id.slice(3) : id)
}

export function looksLikeQQSongMid(value: string): boolean {
  return /^[A-Za-z0-9]{14}$/.test(value) && /[A-Za-z]/.test(value)
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'undefined') return undefined
  return trimmed
}

export function readNestedRawValue(raw: unknown, keys: string[]): unknown {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  for (const key of keys) {
    if (record[key] !== undefined) return record[key]
  }
  return undefined
}

export function highestAvailableSongQuality(song: MusicInfo): MusicQuality {
  const available = song.types?.map(item => item.type) ?? []
  if (available.includes('flac')) return 'flac'
  if (available.includes('320k')) return '320k'
  return '128k'
}

export function readNestedString(record: Record<string, unknown>, keys: string[]): string | undefined {
  let current: unknown = record
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return typeof current === 'string' && current.trim() ? current.trim() : undefined
}

export function replaceAudioExtension(filePath: string, ext: string): string {
  return filePath.slice(0, -path.extname(filePath).length) + ext
}

export function dedupeSongs(songs: MusicInfo[]): MusicInfo[] {
  const seen = new Set<string>()
  const result: MusicInfo[] = []
  for (const song of songs) {
    const key = `${song.source}:${song.songmid}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(song)
  }
  return result
}

export function dedupePlaylists(playlists: QQPlaylistInfo[]): QQPlaylistInfo[] {
  const seen = new Set<string>()
  const result: QQPlaylistInfo[] = []
  for (const playlist of playlists) {
    const key = playlist.id || normalizeText(playlist.name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(playlist)
  }
  return result
}

export function splitArtists(value?: string): string[] {
  return value
    ?.split(/[、,，/;；]+/)
    .map(item => item.trim())
    .filter(Boolean) ?? []
}

export function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const key = normalizeText(value)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

export function intervalToTicks(interval?: string): number | undefined {
  if (!interval) return undefined
  const parts = interval.split(':').map(Number)
  if (parts.some(part => !Number.isFinite(part))) return undefined
  const seconds = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0]
  return seconds * 10_000_000
}

export async function timedResult<T>(promise: Promise<T>): Promise<TimedResult<T>> {
  const startedAt = Date.now()
  return {
    result: await promise,
    durationMs: Date.now() - startedAt,
  }
}

export function isMusicLibraryId(value: string): boolean {
  return value === MUSIC_LIBRARY_ID
}

export function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

export function compactRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== ''))
}
