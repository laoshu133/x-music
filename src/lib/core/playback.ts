import { authorizedLocalAccount } from './auth'
import { requireActiveQQAccount } from '@/lib/qq/auth-state'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { extname } from 'node:path'
import { ensureTrack, getPlayableTrackFile, insertPlayEvent, upsertTrackFileStatus } from '@/lib/cache/store'
import { createUpstreamTeeResponse, streamLocalFile } from '@/lib/cache/stream'
import {
  encryptedQQAudioRequiresKeyMessage,
  isEncryptedQQAudioFileName,
  isEncryptedQQAudioRequiresKeyError,
} from '@/lib/cache/decrypt'
import { archivedMedia, type LocalFile } from '@/lib/media-library'
import {
  isMusicUrlUnavailableError,
  isMusicUrlUnavailableMessage,
  MusicUrlConfigError,
  MusicUrlEndpointGoneError,
  MusicUrlResolveError,
  qualityFallbacks,
  resolveMusicUrl,
} from '@/lib/music-url/resolve'
import { getCachedUnplayableQuality, markUnplayableQuality } from '@/lib/music-url/unplayable'
import { isHighestAvailableQuality } from '@/lib/quality'
import { syncQQPlayHistoryBestEffort } from '@/lib/qq'
import type { MusicInfo, MusicQuality, TrackRecord } from '@/lib/types'
import { enqueueWebdavTrackSync } from '@/lib/webdav/sync'
import { logServiceEvent, markRequestSource } from '@/lib/request-log'
import type { AccountRecord } from '@/lib/db/accounts'
import { relativeWebdavMusicPath, streamWebdavMedia } from '@/lib/webdav/webdav'
import { ensureMasterCachedBestEffort } from './master'
import { summarizeMediaUrl, errorMessage, availableSongQualities, highestAvailableSongQuality } from './shared'
import { shouldArchiveResolvedQuality, hasSyncableMedia } from './track-mapping'
import { prefetchLyricsBestEffort } from './lyrics'

async function mp3(request: Request, file: LocalFile, rate: number) {
  const headers = { 'content-type': 'audio/mpeg', 'accept-ranges': 'none' }
  if (request.method === 'HEAD') return new Response(null, { headers })
  const process = spawn('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', file.path,
    '-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-b:a', rate + 'k', '-f', 'mp3', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'] })
  const stop = () => { process.kill() }
  request.signal.addEventListener('abort', stop, { once: true })
  process.stdout.on('close', stop)
  process.once('close', () => request.signal.removeEventListener('abort', stop))
  await once(process, 'spawn')
  return new Response(Readable.toWeb(process.stdout) as BodyInit, { headers })
}

export async function streamTrack(
  input: Request,
  musicInfo: MusicInfo,
  account: AccountRecord | undefined,
  preferredQuality: MusicQuality,
  options: { recordStart?: boolean; files?: LocalFile[]; mp3Rate?: number; playlistId?: string; qqCookie?: string } = {},
): Promise<Response> {
  // Keep player credentials out of storage requests, cache workers and diagnostics.
  const range = input.headers.get('range')
  const request = new Request('http://x-music.local/internal/audio', {
    method: input.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: range ? { range } : {},
    signal: input.signal,
  })
  const { files = [], mp3Rate: rate, playlistId } = options
  if (files.length) {
    if (!rate) return streamLocalFile(files[0].path, request)
    const match = files.find(f => extname(f.path).toLowerCase() === '.mp3' && Number.parseInt(f.quality, 10) <= rate)
    if (match) return streamLocalFile(match.path, request)
    return mp3(request, files[0], Math.max(32, Math.min(320, rate)))
  }
  // Some adapters submit a separate play event. Range probes and downloads
  // must not also increment their play count or report history to QQ.
  const recordStart = options.recordStart !== false && request.method === 'GET' && isPlaybackStartRequest(request)
  const archived = archivedMedia(account, musicInfo.songmid).get(musicInfo.songmid)
  const local = qualityFallbacks(preferredQuality)
    .map(quality => getPlayableTrackFile(musicInfo.source, musicInfo.songmid, quality))
    .find(file => file?.finalPath && relativeWebdavMusicPath(file.finalPath))
  const relativePath = archived?.path ?? (local?.finalPath && relativeWebdavMusicPath(local.finalPath))
  if (account?.webdavDsn && relativePath) {
    const quality = archived?.quality ?? local?.quality ?? preferredQuality
    const response = await streamWebdavMedia({ request, account, candidate: { relativePath, quality } })
      .catch((error: unknown) => {
        logVirtualAudioEvent('virtual_audio_webdav_failed', request, { songmid: musicInfo.songmid, error: errorMessage(error) }, 'error')
      })
    if (response) {
      if (recordStart) insertPlayEvent(ensureTrack(musicInfo).id, quality, account.userId)
      return markRequestSource(response, 'upstream')
    }
  }
  if (local?.finalPath) {
    if (recordStart) insertPlayEvent(ensureTrack(musicInfo).id, local.quality, account?.userId)
    return markRequestSource(await streamLocalFile(local.finalPath, request), 'local')
  }
  // Check provider access only after local and archived sources are exhausted.
  if (account && authorizedLocalAccount(input)?.userId !== account.userId) {
    account = await requireActiveQQAccount(account)
  }
  if (request.method === 'HEAD') {
    return markRequestSource(new Response(null, {
      headers: { 'content-type': 'audio/mpeg', 'accept-ranges': 'none', 'cache-control': 'max-age=30' },
    }), 'upstream')
  }
  prefetchLyricsBestEffort(musicInfo, playlistId, account, request, 'audio')

  const track = ensureTrack(musicInfo)
  try {
    const resolved = await resolvePlayableUpstreamResponse(musicInfo, preferredQuality, track, request, account)
    if (recordStart) {
      insertPlayEvent(track.id, resolved.quality, account?.userId)
      syncQQPlayHistoryBestEffort({
        cookie: account?.qqCookie ?? options.qqCookie,
        musicInfo,
      })
    }
    if (hasSyncableMedia(musicInfo)) {
      if (account) enqueueWebdavTrackSync(account.userId, {
        source: musicInfo.source,
        songmid: musicInfo.songmid,
        playlistId,
        musicInfo,
      })
    } else if (!isHighestAvailableQuality(musicInfo, resolved.quality)) {
      ensureMasterCachedBestEffort({ musicInfo, track })
    }
    resolved.completion.catch((error: unknown) => {
      upsertTrackFileStatus(track.id, resolved.quality, 'failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    return markRequestSource(resolved.response, 'upstream')
  } catch (error) {
    const message = playbackErrorMessage(error)
    upsertTrackFileStatus(track.id, preferredQuality, 'failed', { error: message })
    logVirtualAudioEvent('virtual_audio_playback_failed', request, {
      songmid: musicInfo.songmid,
      playlistId,
      preferredQuality,
      availableQualities: availableSongQualities(musicInfo),
      error: message,
      attempts: error instanceof MusicUrlResolveError ? error.attempts : undefined,
    }, 'error')
    return Response.json({ error: message }, { status: isUnplayableResolveError(error) ? 451 : 502 })
  }
}

async function resolvePlayableUpstreamResponse(
  musicInfo: MusicInfo,
  preferredQuality: MusicQuality,
  track: TrackRecord,
  request: Request,
  account?: AccountRecord,
): Promise<{
  url: string
  quality: MusicQuality
  response: Response
  completion: Promise<void>
}> {
  const attempts: Array<{ quality: MusicQuality; error: string; source?: string; musicId?: string }> = []
  const cachedSkippedQualities: MusicQuality[] = []
  let networkAttempts = 0
  let encryptedQQRequiresKey = false

  const tryQuality = async (quality: MusicQuality): Promise<{
    url: string
    quality: MusicQuality
    response: Response
    completion: Promise<void>
  } | undefined> => {
    networkAttempts += 1
    upsertTrackFileStatus(track.id, quality, 'resolving_url')
    try {
      const resolved = await resolveMusicUrl(musicInfo, quality)
      if (encryptedQQRequiresKey && isEncryptedQQAudioFileName(resolved.url)) {
        const message = 'Skipped encrypted QQ audio because a previous encrypted quality already required a local QQ Music key'
        attempts.push({ quality, error: message })
        upsertTrackFileStatus(track.id, quality, 'failed', { error: message })
        logVirtualAudioEvent('virtual_audio_quality_failed', request, {
          songmid: musicInfo.songmid,
          preferredQuality,
          quality,
          upstream: summarizeMediaUrl(resolved.url),
          error: message,
        }, 'error')
        return undefined
      }
      if (!isEncryptedQQAudioFileName(resolved.url)) {
        upsertTrackFileStatus(track.id, resolved.quality, 'failed', {
          error: 'Redirected to non-encrypted upstream without local cache',
        })
        return {
          url: resolved.url,
          quality: resolved.quality,
          response: redirectToAudioUrl(resolved.url),
          completion: Promise.resolve(),
        }
      }
      const { response, completion } = await createUpstreamTeeResponse(
        resolved.url,
        track,
        resolved.quality,
        request,
        resolved.ekey,
        {
          librarySync: shouldArchiveResolvedQuality(musicInfo, preferredQuality, resolved.quality, attempts),
          userId: account?.userId,
        },
      )
      return {
        url: resolved.url,
        quality: resolved.quality,
        response,
        completion,
      }
    } catch (error) {
      if (error instanceof MusicUrlConfigError) throw error
      const message = musicUrlErrorMessage(error)
      if (error instanceof MusicUrlResolveError) {
        attempts.push(...error.attempts)
      } else {
        attempts.push({ quality, error: message })
      }
      upsertTrackFileStatus(track.id, quality, 'failed', { error: message })
      if (error instanceof MusicUrlEndpointGoneError) throw error
      if (isMusicUrlUnavailableError(error) || isMusicUrlUnavailableMessage(message)) {
        markUnplayableQuality(musicInfo, quality, unplayableReason(error) ?? message)
      }
      logVirtualAudioEvent('virtual_audio_quality_failed', request, {
        songmid: musicInfo.songmid,
        preferredQuality,
        quality,
        error: message,
        encryptedQQRequiresKey: isEncryptedQQAudioRequiresKeyError(error) || undefined,
      }, 'error')
      if (isEncryptedQQAudioRequiresKeyError(error)) encryptedQQRequiresKey = true
      return undefined
    }
  }

  const qualities = audioQualityFallbacks(preferredQuality, musicInfo)
  for (const quality of qualities) {
    const cachedUnplayable = getCachedUnplayableQuality(musicInfo, quality)
    if (cachedUnplayable) {
      cachedSkippedQualities.push(quality)
      attempts.push({ quality, error: cachedUnplayable.reason })
      logVirtualAudioEvent('virtual_audio_quality_skipped_unplayable_cache', request, {
        songmid: musicInfo.songmid,
        preferredQuality,
        quality,
        reason: cachedUnplayable.reason,
        expiresAt: cachedUnplayable.expiresAt,
      }, 'error')
      continue
    }

    const result = await tryQuality(quality)
    if (result) return result
  }

  if (networkAttempts === 0 && cachedSkippedQualities.length > 0) {
    for (const quality of cachedSkippedQualities) {
      logVirtualAudioEvent('virtual_audio_quality_retrying_stale_unplayable_cache', request, {
        songmid: musicInfo.songmid,
        preferredQuality,
        quality,
      })
      const result = await tryQuality(quality)
      if (result) return result
    }
  }

  throw new MusicUrlResolveError('Unable to resolve a playable music URL', attempts)
}

function redirectToAudioUrl(url: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location: url,
      'cache-control': 'no-store',
      'x-x-music-stream-mode': 'redirect',
    },
  })
}

function isPlaybackStartRequest(request: Request): boolean {
  const range = request.headers.get('range')
  if (!range) return true
  const match = /^bytes=(\d*)-/.exec(range.trim())
  return match?.[1] === '0'
}

export function playableQualityForSong(musicInfo: MusicInfo): MusicQuality | undefined {
  return qualityFallbacks('flac')
    .find((quality) => getPlayableTrackFile(musicInfo.source, musicInfo.songmid, quality) !== undefined)
}

function audioQualityFallbacks(
  preferredQuality: MusicQuality,
  musicInfo: MusicInfo,
): MusicQuality[] {
  return [preferredQuality, highestAvailableSongQuality(musicInfo)]
    .filter((quality, index, values) => values.indexOf(quality) === index)
}

function logVirtualAudioEvent(
  event: string,
  request: Request,
  details: Record<string, unknown> = {},
  level: 'info' | 'error' = 'info',
): void {
  logServiceEvent(event, {
    method: request.method,
    range: request.headers.get('range') ?? undefined,
    ...details,
  }, level)
}

function playbackErrorMessage(error: unknown): string {
  if (error instanceof MusicUrlConfigError) {
    return `${error.message}. Check the configured LX source URL and its static API settings.`
  }

  if (error instanceof MusicUrlResolveError) {
    const detail = error.attempts.map((attempt) => `${attempt.quality}${attempt.source ? `/${attempt.source}` : ''}: ${attempt.error}`).join('; ')
    if (error.attempts.some(attempt => attempt.error.includes('QQ encrypted audio requires a matching QQ Music local key'))) {
      return `${encryptedQQAudioRequiresKeyMessage} ${detail}`
    }
    return `Unable to resolve a playable music URL. ${detail}`
  }

  return error instanceof Error ? error.message : 'Unable to play track'
}

function musicUrlErrorMessage(error: unknown): string {
  if (error instanceof MusicUrlResolveError && error.attempts.length) {
    return error.attempts
      .map(attempt => `${attempt.source ? `${attempt.source}: ` : ''}${attempt.error}`)
      .join('; ')
  }
  return error instanceof Error ? error.message : String(error)
}

function isUnplayableResolveError(error: unknown): boolean {
  if (!(error instanceof MusicUrlResolveError)) return false
  return error.attempts.length > 0 && error.attempts.every(attempt => isMusicUrlUnavailableAttempt(attempt.error))
}

function unplayableReason(error: unknown): string | undefined {
  if (isMusicUrlUnavailableError(error)) return error.reason
  if (error instanceof MusicUrlResolveError) {
    const attempt = error.attempts.find(item => isMusicUrlUnavailableAttempt(item.error))
    return attempt?.error
  }
  return undefined
}

function isMusicUrlUnavailableAttempt(message: string): boolean {
  if (isMusicUrlUnavailableMessage(message)) return true
  return message.includes('Unable to resolve a playable music URL')
    && message.includes('未获取到URL')
}
