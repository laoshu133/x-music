import { getPlayableTrackFile } from '@/lib/cache/store'
import { isResourceCached } from '@/lib/cache/resources'
import { qqDesktopLyricsRequest, readQQSongId } from '@/lib/qq/lyrics'
import { db } from '@/lib/db'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import { getQQLyrics } from '@/lib/qq'
import type { MusicInfo } from '@/lib/types'
import { enqueuePendingEmbyTrackSyncs } from '../sync'
import { logServiceEvent, markRequestSource } from '@/lib/request-log'
import { songVirtualId } from '../virtual-ids'
import { fetchEmbyJson, fetchEmbyText } from '../upstream-api'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import type { AccountRecord } from '@/lib/db/accounts'
import { extractNestedItemId, extractSubtitleItemId } from '../local-route-patterns'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isUsableUpstreamResponse, errorMessage, replaceAudioExtension, intervalToTicks, compactRecord } from './shared'
import {
  accountForUpstreamFallback,
  subsonicAccountForRequest,
  isAuthorizedLocalRequest,
  accountForSubsonicRequest,
  unauthorizedResponse,
} from './auth'
import {
  loadOrFetchVirtualSong,
  resolveSongVirtualId,
  mappingForExternalTrackItemId,
  deleteStaleTrackMapping,
  resolveEmbyTrackMapping,
} from './track-mapping'
import { preferredSongQuality } from './items'

export async function handleLyricsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  if (!await isAuthorizedLocalRequest(request) && !subsonicAccountForRequest(request)) return unauthorizedResponse()
  const itemId = extractNestedItemId(embyPath, 'Lyrics')
  const account = accountForUpstreamFallback(request)
  const mapped = itemId ? mappingForExternalTrackItemId(itemId, account) : undefined
  if (mapped) {
    const upstream = await proxyToUpstreamEmby(request, embyPath).catch(() => undefined)
    if (isUsableUpstreamResponse(upstream)) return upstream
    deleteStaleTrackMapping(mapped)
  }

  const decoded = itemId ? await resolveSongVirtualId(itemId, account) : undefined
  if (!decoded) return undefined

  const lyrics = await fetchLyrics(decoded.songmid, decoded.playlistId, account, { request, endpoint: 'lyrics' })
  if (wantsRawLyrics(request)) {
    return markRequestSource(new Response(lyrics ?? '', {
      status: lyrics ? 200 : 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': lyrics ? 'public, max-age=86400' : 'no-store',
      },
    }), 'local')
  }

  if (!lyrics) {
    return markRequestSource(Response.json({
      Lyrics: [],
      Lines: [],
      Metadata: {
        Provider: 'XMusic',
      },
    }, { headers: { 'cache-control': 'no-store' } }), 'local')
  }

  const lines = parseLrcLyrics(lyrics)
  return markRequestSource(Response.json({
    Lyrics: lines,
    Lines: lines,
    Text: lyrics,
    Metadata: {
      Provider: 'QQ Music',
      IsSynced: true,
    },
  }), 'local')
}

export async function handleSubsonicGetSongRequest(request: Request): Promise<Response> {
  const account = await accountForSubsonicRequest(request)
  if (!account) return subsonicResponse(request, { error: { code: 40, message: 'Unauthorized' } }, 401)
  const url = new URL(request.url)
  const rawId = url.searchParams.get('id') ?? ''
  const decoded = await resolveSongVirtualId(rawId, account)
  if (!decoded) return subsonicResponse(request, { error: { code: 70, message: 'Song not found' } }, 404)

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) return subsonicResponse(request, { error: { code: 70, message: 'Song not found' } }, 404)

  return subsonicResponse(request, { song: songToSubsonicChild(stored.song) })
}

export async function handleSubsonicLyricsRequest(request: Request): Promise<Response> {
  const account = await accountForSubsonicRequest(request)
  if (!account) return subsonicResponse(request, { error: { code: 40, message: 'Unauthorized' } }, 401)
  const url = new URL(request.url)
  const rawId = url.searchParams.get('id') ?? ''
  const decoded = await resolveSongVirtualId(rawId, account)
  if (!decoded) return subsonicResponse(request, { lyricsList: { structuredLyrics: [] } })

  const lyrics = await fetchLyrics(decoded.songmid, decoded.playlistId, account, { request, endpoint: 'subsonic_lyrics' })
  return subsonicResponse(request, {
    lyricsList: {
      structuredLyrics: lyrics ? [subsonicStructuredLyrics(lyrics)] : [],
    },
  })
}

export async function handleSubtitleStreamRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = extractSubtitleItemId(embyPath)
  const account = accountForUpstreamFallback(request)
  const mapped = itemId ? mappingForExternalTrackItemId(itemId, account) : undefined
  if (mapped) {
    const upstream = await proxyToUpstreamEmby(request, embyPath).catch(() => undefined)
    if (isUsableUpstreamResponse(upstream)) return upstream
    deleteStaleTrackMapping(mapped)
  }

  const decoded = itemId ? await resolveSongVirtualId(itemId, account) : undefined
  if (!decoded) return undefined

  const format = subtitleStreamFormat(embyPath)
  const lyrics = await fetchLyrics(decoded.songmid, decoded.playlistId, account, { request, endpoint: `subtitle_${format}` })
  const headers = {
    'content-type': subtitleContentType(format),
    'cache-control': lyrics ? 'public, max-age=86400' : 'no-store',
  }
  const isJsonSubtitle = format === 'js' || format === 'json'
  if (request.method === 'HEAD') return new Response(null, { status: lyrics || isJsonSubtitle ? 200 : 404, headers })
  if (!lyrics && isJsonSubtitle) return new Response(formatSubtitleStream('', format), { status: 200, headers })
  return new Response(lyrics ? formatSubtitleStream(lyrics, format) : '', { status: lyrics ? 200 : 404, headers })
}

type LyricsDiagnosticContext = {
  request: Request
  endpoint: string
}

async function fetchLyrics(
  songmid: string,
  playlistId?: string,
  account?: AccountRecord,
  diagnostics?: LyricsDiagnosticContext,
): Promise<string | undefined> {
  const startedAt = Date.now()
  const finish = (lyrics: string | undefined, source: 'local' | 'emby' | 'qq' | 'none', cacheHit: boolean): string | undefined => {
    if (diagnostics) {
      logServiceEvent('virtual_lyrics_resolved', {
        songmid,
        endpoint: diagnostics.endpoint,
        source,
        cacheHit,
        found: Boolean(lyrics),
        durationMs: Date.now() - startedAt,
        userAgent: diagnostics.request.headers.get('user-agent') ?? undefined,
      })
    }
    return lyrics
  }

  const stored = await loadOrFetchVirtualSong(songmid, playlistId)
  const cachedLyrics = await readCachedTrackLyrics({ source: 'tx', songmid })
  if (cachedLyrics) {
    void cleanupCachedLyricsIfEmbyHasLyrics(stored?.song, account).catch(() => undefined)
    return finish(cachedLyrics, 'local', true)
  }

  if (stored) {
    const embyLyrics = await fetchEmbyLyrics(stored.song, account)
    if (embyLyrics) {
      await cleanupCachedTrackLyrics({ source: 'tx', songmid }).catch(() => undefined)
      return finish(embyLyrics, 'emby', false)
    }
  }

  const songId = readQQSongId(stored?.song)
  const qqCacheHit = songId
    ? isResourceCached({ ...qqDesktopLyricsRequest(songId), source: 'tx', resourceType: 'lyrics' })
    : false
  const qqLyrics = await getQQLyrics(songmid, { songId, timeoutMs: 10_000 })
  if (qqLyrics) await persistQQLyricsToLocalCache(stored?.song, qqLyrics).catch(() => undefined)
  return finish(qqLyrics, qqLyrics ? 'qq' : 'none', qqCacheHit)
}

export function prefetchLyricsBestEffort(
  song: MusicInfo,
  playlistId: string | undefined,
  account: AccountRecord | undefined,
  request: Request,
  endpoint: string,
): void {
  void fetchLyrics(song.songmid, playlistId, account, {
    request,
    endpoint: `${endpoint}_prefetch`,
  }).catch((error: unknown) => {
    logServiceEvent('virtual_lyrics_prefetch_failed', {
      songmid: song.songmid,
      endpoint,
      error: errorMessage(error),
      userAgent: request.headers.get('user-agent') ?? undefined,
    }, 'error')
  })
}

async function readCachedTrackLyrics(song: Pick<MusicInfo, 'source' | 'songmid'>): Promise<string | undefined> {
  const qualities = qualityFallbacks('flac')
  for (const quality of qualities) {
    const file = getPlayableTrackFile(song.source, song.songmid, quality)
    const explicitLyrics = await readTextFileIfPresent(file?.lyricsPath)
    if (explicitLyrics) return normalizeLyrics(explicitLyrics)

    const audioPath = file?.finalPath ?? file?.rawPath
    const sidecar = audioPath ? await readTextFileIfPresent(replaceAudioExtension(audioPath, '.lrc')) : undefined
    if (sidecar) return normalizeLyrics(sidecar)
  }
  return undefined
}

async function persistQQLyricsToLocalCache(song: MusicInfo | undefined, lyrics: string): Promise<void> {
  if (!song || song.source !== 'tx') return
  const file = firstWritableTrackFile(song)
  const audioPath = file?.finalPath ?? file?.rawPath
  if (!file || !audioPath) return

  const lyricsPath = file.lyricsPath ?? replaceAudioExtension(audioPath, '.lrc')
  await mkdir(path.dirname(lyricsPath), { recursive: true })
  await writeFile(lyricsPath, `${normalizeLyrics(lyrics)}\n`, 'utf8')
  db.prepare(`
    UPDATE track_files
    SET lyrics_path = @lyricsPath,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id: file.id,
    lyricsPath,
  })

  enqueuePendingEmbyTrackSyncs(song)
}

function firstWritableTrackFile(song: Pick<MusicInfo, 'source' | 'songmid'>): ReturnType<typeof getPlayableTrackFile> {
  for (const quality of qualityFallbacks('flac')) {
    const file = getPlayableTrackFile(song.source, song.songmid, quality)
    if (file?.finalPath || file?.rawPath) return file
  }
  return undefined
}

async function cleanupCachedLyricsIfEmbyHasLyrics(song: MusicInfo | undefined, account?: AccountRecord): Promise<void> {
  if (!song) return
  const embyLyrics = await fetchEmbyLyrics(song, account).catch(() => undefined)
  if (embyLyrics) await cleanupCachedTrackLyrics(song)
}

async function cleanupCachedTrackLyrics(song: Pick<MusicInfo, 'source' | 'songmid'>): Promise<void> {
  const rows = db.prepare(`
    SELECT tf.id, tf.lyrics_path AS lyricsPath
    FROM track_files tf
    INNER JOIN tracks t ON t.id = tf.track_id
    WHERE t.source = ? AND t.songmid = ?
  `).all(song.source, song.songmid) as Array<{ id: number; lyricsPath?: string | null }>

  for (const row of rows) {
    if (row.lyricsPath) await rm(row.lyricsPath, { force: true }).catch(() => undefined)
    db.prepare(`
      UPDATE track_files
      SET lyrics_path = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(row.id)
  }
}

async function fetchEmbyLyrics(song: MusicInfo, account?: AccountRecord): Promise<string | undefined> {
  const mapped = await resolveEmbyTrackMapping(song, account)
  if (!mapped) return undefined

  const raw = await fetchEmbyRawLyrics(mapped, account)
  if (raw) return raw

  const json = await fetchEmbyStructuredLyrics(mapped, account)
  if (json) return json

  return undefined
}

async function fetchEmbyRawLyrics(itemId: string, account?: AccountRecord): Promise<string | undefined> {
  for (const path of [
    `/Items/${encodeURIComponent(itemId)}/Lyrics?format=lrc`,
    `/Items/${encodeURIComponent(itemId)}/Subtitles/2/Stream.lrc`,
  ]) {
    const text = await fetchEmbyText(path, {}, { account }).catch(() => undefined)
    const normalized = text?.trim()
    if (normalized && !looksLikeJson(normalized)) return normalizeLyrics(normalized)
  }
  return undefined
}

async function fetchEmbyStructuredLyrics(itemId: string, account?: AccountRecord): Promise<string | undefined> {
  const data = await fetchEmbyJson<any>(`/Items/${encodeURIComponent(itemId)}/Lyrics`, {}, { account }).catch(() => undefined)
  const text = typeof data?.Text === 'string' ? data.Text : undefined
  if (text?.trim()) return normalizeLyrics(text)

  const lines = Array.isArray(data?.Lyrics) ? data.Lyrics : Array.isArray(data?.Lines) ? data.Lines : []
  const lrc = structuredLyricsToLrc(lines)
  return lrc || undefined
}

function structuredLyricsToLrc(lines: unknown[]): string | undefined {
  const result: string[] = []
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue
    const record = line as Record<string, unknown>
    const text = typeof record.Text === 'string' ? record.Text : ''
    const start = Number(record.Start ?? record.StartPositionTicks ?? record.start)
    if (!text || !Number.isFinite(start)) continue
    result.push(`[${ticksToLrcTime(start)}]${text}`)
  }
  return result.length ? result.join('\n') : undefined
}

function ticksToLrcTime(ticks: number): string {
  const totalMs = Math.max(0, Math.floor(ticks / 10_000))
  const minutes = Math.floor(totalMs / 60_000)
  const seconds = Math.floor((totalMs % 60_000) / 1000)
  const centiseconds = Math.floor((totalMs % 1000) / 10)
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centiseconds).padStart(2, '0')}`
}

function looksLikeJson(value: string): boolean {
  const trimmed = value.trimStart()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

async function readTextFileIfPresent(filePath?: string): Promise<string | undefined> {
  if (!filePath) return undefined
  const text = await readFile(filePath, 'utf8').catch(() => undefined)
  return text?.trim() ? text : undefined
}

function normalizeLyrics(value: string): string {
  return value.replace(/\r\n?/g, '\n').trimEnd()
}

function parseLrcLyrics(value: string): Array<{ Start: number; Text: string }> {
  const lines: Array<{ Start: number; Text: string }> = []
  for (const rawLine of normalizeLyrics(value).split('\n')) {
    const matches = [...rawLine.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?]/g)]
    if (!matches.length) continue
    const text = rawLine.replace(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?]/g, '').trim()
    if (!text) continue
    for (const match of matches) {
      const minutes = Number(match[1])
      const seconds = Number(match[2])
      const fraction = match[3] ?? '0'
      if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) continue
      const milliseconds = Number(fraction.padEnd(3, '0').slice(0, 3))
      const startTicks = Math.round((minutes * 60 + seconds) * 10_000_000 + milliseconds * 10_000)
      lines.push({ Start: startTicks, Text: text })
    }
  }
  return lines.sort((a, b) => a.Start - b.Start)
}

function wantsRawLyrics(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  const format = new URL(request.url).searchParams.get('format')?.toLowerCase()
  return format === 'lrc' || format === 'text' || accept.includes('text/plain')
}

function subtitleStreamFormat(path: string): string {
  const pathname = path.split('?', 1)[0] ?? path
  return pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? 'lrc'
}

function subtitleContentType(format: string): string {
  if (format === 'js' || format === 'json') return 'application/json; charset=utf-8'
  if (format === 'vtt') return 'text/vtt; charset=utf-8'
  if (format === 'srt') return 'application/x-subrip; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

function formatSubtitleStream(lyrics: string, format: string): string {
  if (format === 'js' || format === 'json') return JSON.stringify({ TrackEvents: lrcToTrackEvents(lyrics) })
  return lyrics
}

function lrcToTrackEvents(value: string): Array<{ Id: string; Text: string; StartPositionTicks: number; EndPositionTicks: number }> {
  const lines: ReturnType<typeof parseLrcLyrics> = []
  for (const line of parseLrcLyrics(value)) {
    const previous = lines.at(-1)
    if (previous?.Start === line.Start) previous.Text += '\n' + line.Text
    else lines.push(line)
  }
  return lines.map((line, index) => ({
    Id: String(index + 1),
    Text: line.Text,
    StartPositionTicks: line.Start,
    EndPositionTicks: lines[index + 1]?.Start ?? line.Start + 30_000_000,
  }))
}

function subsonicResponse(request: Request, body: Record<string, unknown>, status = 200): Response {
  const payload = {
    'subsonic-response': {
      status: status >= 400 ? 'failed' : 'ok',
      version: '1.16.1',
      type: 'x-music',
      serverVersion: '0.1.0',
      ...body,
    },
  }

  return wantsSubsonicXml(request)
    ? markRequestSource(new Response(subsonicXml(payload), {
      status,
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'no-store' },
    }), 'local')
    : markRequestSource(Response.json(payload, { status, headers: { 'cache-control': 'no-store' } }), 'local')
}

function wantsSubsonicXml(request: Request): boolean {
  const url = new URL(request.url)
  const format = (url.searchParams.get('f') ?? url.searchParams.get('format') ?? '').toLowerCase()
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  return format === 'xml' || (!format && accept.includes('xml') && !accept.includes('json'))
}

function songToSubsonicChild(song: MusicInfo): Record<string, unknown> {
  const runtimeTicks = intervalToTicks(song.interval)
  const duration = runtimeTicks ? Math.round(runtimeTicks / 10_000_000) : undefined
  return compactRecord({
    id: songVirtualId(song),
    title: song.name,
    artist: song.singer,
    album: song.albumName,
    duration,
    isDir: false,
    type: 'music',
    suffix: preferredSongQuality(song) === 'flac' ? 'flac' : 'mp3',
    contentType: preferredSongQuality(song) === 'flac' ? 'audio/flac' : 'audio/mpeg',
    path: `/Audio/${encodeURIComponent(songVirtualId(song))}/universal`,
  })
}

function subsonicStructuredLyrics(lyrics: string): Record<string, unknown> {
  return {
    displayArtist: '',
    displayTitle: '',
    lang: 'zho',
    synced: true,
    line: parseLrcLyrics(lyrics).map(line => ({
      start: Math.floor(line.Start / 10_000),
      value: line.Text,
    })),
  }
}

function subsonicXml(payload: Record<string, unknown>): string {
  const body = Object.entries(payload).map(([key, value]) => xmlNode(key, value)).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>${body}`
}

function xmlNode(key: string, value: unknown): string {
  if (Array.isArray(value)) return value.map(item => xmlNode(key, item)).join('')
  if (!value || typeof value !== 'object') return `<${key}>${escapeXml(String(value ?? ''))}</${key}>`

  const attributes: string[] = []
  const children: string[] = []
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(childValue) || (childValue && typeof childValue === 'object')) {
      children.push(xmlNode(childKey, childValue))
    } else if (childValue !== undefined) {
      attributes.push(`${childKey}="${escapeXml(String(childValue))}"`)
    }
  }
  const open = attributes.length ? `<${key} ${attributes.join(' ')}>` : `<${key}>`
  return `${open}${children.join('')}</${key}>`
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}
