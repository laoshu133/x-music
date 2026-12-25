import { markRequestSource } from '@/lib/request-log'
import { fetchLyrics, parseLrcLyrics } from '@/lib/core/lyrics'
import { resolveSongVirtualId } from '@/lib/core/track-mapping'
import { extractNestedItemId, extractSubtitleItemId } from '../local-route-patterns'
import { playerAccountForRequest, isAuthorizedLocalRequest, unauthorizedResponse } from './auth'

export { fetchLyrics, parseLrcLyrics, prefetchLyricsBestEffort } from '@/lib/core/lyrics'

export async function handleLyricsRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  if (!await isAuthorizedLocalRequest(request)) return unauthorizedResponse()
  const itemId = extractNestedItemId(embyPath, 'Lyrics')
  const account = playerAccountForRequest(request)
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

export async function handleSubtitleStreamRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = extractSubtitleItemId(embyPath)
  const account = playerAccountForRequest(request)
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
