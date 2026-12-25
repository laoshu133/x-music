import { Webdav } from '@/lib/webdav/webdav'
import { mediaAccount, mediaPaths } from './storage'
import { readQQSongId } from '@/lib/qq/lyrics'
import { getQQLyrics } from '@/lib/qq'
import type { MusicInfo } from '@/lib/types'
import type { AccountRecord } from '@/lib/db/accounts'
import { loadOrFetchVirtualSong } from './track-mapping'

type LyricsDiagnosticContext = {
  request: Request
  endpoint: string
}

export async function fetchLyrics(
  songmid: string,
  playlistId?: string,
  account?: AccountRecord,
  _diagnostics?: LyricsDiagnosticContext,
): Promise<string | undefined> {
  const active = mediaAccount(account)
  const stored = await loadOrFetchVirtualSong(songmid, playlistId)
  const songId = readQQSongId(stored?.song)
  const lyrics = await getQQLyrics(songmid, { songId, timeoutMs: 10_000 }).catch(() => undefined)
  if (lyrics?.trim()) return normalizeLyrics(lyrics)
  if (active.webdavDsn && stored) {
    const response = await new Webdav(active.webdavDsn).read(mediaPaths(stored.song).lyrics).catch(() => undefined)
    if (response?.ok) return normalizeLyrics(await response.text()) || undefined
  }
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
  }).catch(() => undefined)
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
