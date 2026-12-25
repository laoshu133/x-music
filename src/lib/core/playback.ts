import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { isEncryptedQQAudioFileName } from '@/lib/cache/decrypt'
import type { AccountRecord } from '@/lib/db/accounts'
import {
  MusicUrlConfigError,
  MusicUrlEndpointGoneError,
  qualityFallbacks,
  resolveMusicUrl,
} from '@/lib/music-url/resolve'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { contentType, Webdav } from '@/lib/webdav/webdav'
import { decodedRange, openMaster } from './master'
import { startPlayback } from './play-events'
import { intervalToTicks } from './shared'
import { mediaAccount, mediaPaths, storageTarget } from './storage'

type PlaybackContext = { client?: string; sessionId?: string }
const fallback = new Map<string, number>()
function key(account: AccountRecord, songmid: string, context: PlaybackContext) {
  const scope = context.sessionId ? ['session', context.sessionId] : ['client', context.client ?? '']
  return createHash('sha256')
    .update(JSON.stringify([storageTarget(account), songmid, ...scope]))
    .digest('hex')
}
export function isWebdavFallback(account: AccountRecord, songmid: string, context: PlaybackContext = {}) {
  const now = Date.now()
  const session = key(account, songmid, context)
  if ((fallback.get(session) ?? 0) > now) return true
  // Clients may attach a session only to the progress report.
  return !!context.sessionId && (fallback.get(key(account, songmid, { client: context.client })) ?? 0) > now
}

async function mp3(request: Request, input: Response, rate: number) {
  const headers = { 'content-type': 'audio/mpeg', 'accept-ranges': 'none', 'cache-control': 'no-store' }
  if (request.method === 'HEAD') {
    await input.body?.cancel()
    return new Response(null, { headers })
  }
  if (!input.body) throw new Error('Missing audio')
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-protocol_whitelist',
      'pipe',
      '-i',
      'pipe:0',
      '-map',
      '0:a:0',
      '-vn',
      '-c:a',
      'libmp3lame',
      '-b:a',
      Math.max(32, Math.min(320, rate)) + 'k',
      '-f',
      'mp3',
      'pipe:1',
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const stop = () => {
    ffmpeg.kill()
  }
  request.signal.addEventListener('abort', stop, { once: true })
  ffmpeg.stdout.on('close', stop)
  ffmpeg.once('close', () => request.signal.removeEventListener('abort', stop))
  try {
    await once(ffmpeg, 'spawn')
  } catch (error) {
    await input.body.cancel()
    throw error
  }
  const source = Readable.fromWeb(input.body as import('node:stream/web').ReadableStream)
  source.on('error', stop)
  ffmpeg.stdin.on('error', () => source.destroy())
  ffmpeg.once('close', () => source.destroy())
  source.pipe(ffmpeg.stdin)
  return new Response(Readable.toWeb(ffmpeg.stdout) as BodyInit, { headers })
}

export async function streamTrack(
  request: Request,
  song: MusicInfo,
  identity: AccountRecord | undefined,
  preferred: MusicQuality,
  options: PlaybackContext & { download?: boolean; recordStart?: boolean; mp3Rate?: number } = {},
) {
  const account = mediaAccount(identity)
  const rate = options.mp3Rate
  const id = key(account, song.songmid, options)
  const head = request.method === 'HEAD'
  const range = request.headers.get('range')
  const finish = (response: Response, quality: MusicQuality, remote = false) => {
    if (!head && !options.download && (response.ok || response.status === 302)) {
      if (remote) {
        const now = Date.now()
        for (const [k, expires] of fallback) if (expires <= now) fallback.delete(k)
        const durationMs = (intervalToTicks(song.interval) ?? 300 * 1e7) / 10000
        fallback.set(id, now + Math.min(6 * 3600_000, durationMs + 300_000))
      } else {
        fallback.delete(id)
        if (options.recordStart !== false && (!range || /^bytes=0-/.test(range)))
          startPlayback(account, song, quality, options)
      }
    }
    return response
  }
  const candidates = qualityFallbacks(preferred)
  for (const alternate of ['320k', 'flac'] as const) if (!candidates.includes(alternate)) candidates.push(alternate)
  for (const quality of candidates) {
    request.signal.throwIfAborted()
    try {
      const resolved = await resolveMusicUrl(song, quality)
      const url = new URL(resolved.url)
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue
      const mime = contentType(url.pathname)
      const actual =
        mime === 'application/octet-stream' ? (resolved.quality === 'flac' ? 'audio/flac' : 'audio/mpeg') : mime
      const convert = (type: string) =>
        rate && (type !== 'audio/mpeg' || (resolved.quality === '128k' ? 128 : 320) > rate)
      if (!isEncryptedQQAudioFileName(resolved.url) && !convert(actual)) {
        return finish(
          new Response(null, {
            status: 302,
            headers: {
              location: resolved.url,
              'content-type': actual,
              'cache-control': 'no-store',
              'x-x-music-stream-mode': 'redirect',
            },
          }),
          resolved.quality,
        )
      }
      const { response } = await openMaster(resolved, request.signal)
      return finish(
        rate && convert(response.headers.get('content-type')!)
          ? await mp3(request, response, rate)
          : await decodedRange(response, request),
        resolved.quality,
      )
    } catch (error) {
      if (error instanceof MusicUrlConfigError || error instanceof MusicUrlEndpointGoneError) break
    }
  }
  if (account.webdavDsn) {
    try {
      const dav = new Webdav(account.webdavDsn)
      const paths = mediaPaths(song)
      const files = rate || preferred !== 'flac'
        ? [paths.mp3, paths.flac, paths.ogg] : [paths.flac, paths.mp3, paths.ogg]
      for (const file of files) {
        request.signal.throwIfAborted()
        const quality = file === paths.flac ? 'flac' : '320k'
        const transcode = rate && (file !== paths.mp3 || rate < 320)
        const input = transcode
          ? new Request('http://internal/audio', { method: head ? 'HEAD' : 'GET', signal: request.signal })
          : request
        const response = await dav.read(file, input)
        if (!response) continue
        return finish(transcode && response.ok ? await mp3(request, response, rate!) : response, quality, true)
      }
    } catch {
      // Storage errors can contain credentials or signed URLs.
    }
  }
  request.signal.throwIfAborted()
  return new Response(head ? null : 'Audio unavailable', { status: 502 })
}

export const playableQualityForSong = highestAvailableQuality
