import { randomUUID } from 'node:crypto'
import { loadAudio, invalidateAudio } from './media-loader'
import { logServiceEvent } from '@/lib/request-log'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { isEncryptedQQAudioFileName } from '@/lib/cache/decrypt'
import type { AccountRecord } from '@/lib/db/accounts'
import {
  MusicUrlConfigError,
  MusicUrlEndpointGoneError,
  qualityFallbacks,
} from '@/lib/music-url/resolve'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo, MusicQuality, ResolvedMusicUrl } from '@/lib/types'
import { contentType, Webdav } from '@/lib/webdav/webdav'
import { decodedRange, openMaster } from './master'
import { prefetchAssets } from './track-assets'
import { startPlayback } from './play-events'
import { rememberPlayback } from './playback-source'
export { isWebdavFallback } from './playback-source'
import { mediaAccount, mediaPaths } from './storage'

type PlaybackContext = { client?: string; sessionId?: string }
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
  const head = request.method === 'HEAD'
  const range = request.headers.get('range')
  const started = Date.now()
  const details = { requestId: randomUUID(), songmid: song.songmid, preferred, method: request.method, range: !!range }
  let reason = 'unavailable'
  const finish = (response: Response, source: ResolvedMusicUrl | null) => {
    if (!source) logServiceEvent('playback_fallback', { ...details, reason, status: response.status,
      format: response.headers.get('content-type'), durationMs: Date.now() - started })
    if (!head && !options.download && (response.ok || response.status === 302)) {
      rememberPlayback(account, song, options, source)
      if (!range || /^bytes=0-/.test(range)) prefetchAssets(song)
      if (source && options.recordStart !== false && (!range || /^bytes=0-/.test(range))) {
        startPlayback(account, song, source.quality, options)
      }
    }
    return response
  }
  const candidates = qualityFallbacks(preferred)
  for (const alternate of ['320k', 'flac'] as const) if (!candidates.includes(alternate)) candidates.push(alternate)
  for (const quality of candidates) {
    request.signal.throwIfAborted()
    let stage = 'resolve'
    let resolved: ResolvedMusicUrl | undefined
    try {
      const load = loadAudio(song, quality)
      resolved = await load.promise
      request.signal.throwIfAborted()
      logServiceEvent('playback_resolved', { ...details, quality, reuse: load.state, upstream: resolved.upstreamSource,
        durationMs: Date.now() - started })
      stage = 'open'
      const url = new URL(resolved.url)
      const mime = contentType(url.pathname)
      const actual =
        mime === 'application/octet-stream' ? (resolved.quality === 'flac' ? 'audio/flac' : 'audio/mpeg') : mime
      const resolvedRate = resolved.quality === '128k' ? 128 : 320
      const convert = (type: string) =>
        rate && (type !== 'audio/mpeg' || resolvedRate > rate)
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
          resolved,
        )
      }
      const { response } = await openMaster(resolved, request.signal)
      stage = rate && convert(response.headers.get('content-type')!) ? 'transcode' : 'range'
      return finish(
        rate && convert(response.headers.get('content-type')!)
          ? await mp3(request, response, rate)
          : await decodedRange(response, request),
        resolved,
      )
    } catch (error) {
      request.signal.throwIfAborted()
      if (resolved && stage === 'open') invalidateAudio(resolved)
      reason = stage
      const message = error instanceof Error ? error.message : ''
      logServiceEvent('playback_source_failed', { ...details, quality, stage,
        status: /^Audio download failed: (\d{3})$/.exec(message)?.[1],
        reason: message === 'Unrecognized audio format' ? 'format' : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed' })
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
        const transcode = rate && (file !== paths.mp3 || rate < 320)
        const input = transcode
          ? new Request('http://internal/audio', { method: head ? 'HEAD' : 'GET', signal: request.signal })
          : request
        const response = await dav.read(file, input)
        if (!response) continue
        return finish(transcode && response.ok ? await mp3(request, response, rate!) : response, null)
      }
    } catch {
      reason = 'webdav'
    }
  }
  request.signal.throwIfAborted()
  logServiceEvent('playback_fallback', { ...details, reason, status: 502, durationMs: Date.now() - started })
  return new Response(head ? null : 'Audio unavailable', { status: 502 })
}

export const playableQualityForSong = highestAvailableQuality
