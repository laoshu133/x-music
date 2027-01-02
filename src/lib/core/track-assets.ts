import { sharedMedia } from './media-loader'
import { getCachedResource } from '@/lib/cache/resources'
import { qqArtworkHeaders, qqArtworkUrl } from '@/lib/qq/artwork'
import { getQQLyrics, readQQSongId } from '@/lib/qq/lyrics'
import { logServiceEvent } from '@/lib/request-log'
import type { MusicInfo } from '@/lib/types'

export function sourceCover(song: MusicInfo, timeoutMs = 10000) {
  const url = song.img || qqArtworkUrl(song.albumId)
  if (!url) return
  return sharedMedia('cover', [url], () => getCachedResource({ source: 'tx', resourceType: 'image', url, headers: qqArtworkHeaders, timeoutMs })).promise
    .catch(() => undefined)
}

export async function sourceLyrics(song: Pick<MusicInfo, 'songmid' | 'raw'>, timeoutMs = 10000) {
  const songId = readQQSongId(song)
  const value = await sharedMedia('lyrics', ['tx', song.songmid, songId],
    () => getQQLyrics(song.songmid, { songId, timeoutMs })).promise.catch(() => undefined)
  return value?.trim() ? normalizeLrc(value) : undefined
}

// QQ can return the original, translation and transliteration at the same instant.
// Apply this to old cached LRC and WebDAV too, without losing untimed lines.
export function normalizeLrc(value: string) {
  const lines: string[] = []
  const groups = new Map<string, { index: number; texts: Set<string> }>()
  for (const line of value.replace(/\r\n?/g, '\n').trimEnd().split('\n')) {
    const match = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\](?!\[\d+:)(.+)$/.exec(line)
    if (!match) { lines.push(line); continue }
    const key = match[1].padStart(2, '0') + ':' + match[2] + '.' + (match[3] ?? '').padEnd(3, '0')
    const group = groups.get(key) ?? { index: lines.length, texts: new Set<string>() }
    group.texts.add(match[4].trim())
    groups.set(key, group)
    lines[group.index] = '[' + key + ']' + [...group.texts].join(' / ')
  }
  return lines.join('\n')
}

export function prefetchAssets(song: MusicInfo) {
  void sourceCover(song)
  if (readQQSongId(song)) void sourceLyrics(song).catch(() => undefined)
}

export function assetResult(request: Request | undefined, songmid: string, kind: 'cover' | 'lyrics',
  source: 'qq-cache' | 'webdav' | 'artist' | 'missing', started: number, size?: number) {
  if (!request) return
  const url = new URL(request.url)
  const client = [url.searchParams.get('c'), request.headers.get('user-agent'), request.headers.get('x-emby-client')].join(' ')
    .match(/amperfy|amcfy|ampcast|narjo/i)?.[0]?.toLowerCase() ?? 'other'
  logServiceEvent('track_asset', { songmid, kind, client, source, size, durationMs: Date.now() - started,
    method: request.method, protocol: url.pathname.includes('/rest/') ? 'subsonic' : 'emby',
    endpoint: url.pathname.match(/\/(getLyricsBySongId|getLyrics|getCoverArt|Images|Lyrics|Subtitles)(?=[./]|$)/i)?.[1] })
}
