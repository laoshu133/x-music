import { getPlayableTrackFile } from '@/lib/cache/store'
import { isResourceCached } from '@/lib/cache/resources'
import { qqDesktopLyricsRequest, readQQSongId } from '@/lib/qq/lyrics'
import { db } from '@/lib/db'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import { getQQLyrics } from '@/lib/qq'
import type { MusicInfo } from '@/lib/types'
import { enqueuePendingWebdavTrackSyncs } from '@/lib/webdav/sync'
import { logServiceEvent } from '@/lib/request-log'
import type { AccountRecord } from '@/lib/db/accounts'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorMessage, replaceAudioExtension } from './shared'
import { loadOrFetchVirtualSong } from './track-mapping'

type LyricsDiagnosticContext = {
  request: Request
  endpoint: string
}

export async function fetchLyrics(
  songmid: string,
  playlistId?: string,
  account?: AccountRecord,
  diagnostics?: LyricsDiagnosticContext,
): Promise<string | undefined> {
  const startedAt = Date.now()
  const finish = (lyrics: string | undefined, source: 'local' | 'qq' | 'none', cacheHit: boolean): string | undefined => {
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
    return finish(cachedLyrics, 'local', true)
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

  enqueuePendingWebdavTrackSyncs(song)
}

function firstWritableTrackFile(song: Pick<MusicInfo, 'source' | 'songmid'>): ReturnType<typeof getPlayableTrackFile> {
  for (const quality of qualityFallbacks('flac')) {
    const file = getPlayableTrackFile(song.source, song.songmid, quality)
    if (file?.finalPath || file?.rawPath) return file
  }
  return undefined
}

async function readTextFileIfPresent(filePath?: string): Promise<string | undefined> {
  if (!filePath) return undefined
  const text = await readFile(filePath, 'utf8').catch(() => undefined)
  return text?.trim() ? text : undefined
}

function normalizeLyrics(value: string): string {
  return value.replace(/\r\n?/g, '\n').trimEnd()
}

export function parseLrcLyrics(value: string): Array<{ Start: number; Text: string }> {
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
