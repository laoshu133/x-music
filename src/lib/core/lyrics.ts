import { Webdav } from '@/lib/webdav/webdav'
import { mediaAccount, mediaPaths } from './storage'
import { assetResult, normalizeLrc, sourceLyrics } from './track-assets'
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
  diagnostics?: LyricsDiagnosticContext,
): Promise<string | undefined> {
  const active = mediaAccount(account)
  const started = Date.now()
  const stored = await loadOrFetchVirtualSong(songmid, playlistId)
  const lyrics = await sourceLyrics(stored?.song ?? { songmid })
  if (lyrics) {
    assetResult(diagnostics?.request, songmid, 'lyrics', 'qq-cache', started, Buffer.byteLength(lyrics))
    return lyrics
  }
  if (active.webdavDsn && stored) {
    const response = await new Webdav(active.webdavDsn).read(mediaPaths(stored.song).lyrics).catch(() => undefined)
    const text = response?.ok ? await response.text().catch(() => '') : ''
    if (text.trim()) {
      assetResult(diagnostics?.request, songmid, 'lyrics', 'webdav', started, Buffer.byteLength(text))
      return normalizeLrc(text)
    }
  }
  assetResult(diagnostics?.request, songmid, 'lyrics', 'missing', started)
}

export function parseLrcLyrics(value: string): Array<{ Start: number; Text: string }> {
  const lines: Array<{ Start: number; Text: string }> = []
  for (const rawLine of normalizeLrc(value).split('\n')) {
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
