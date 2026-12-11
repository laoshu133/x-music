import { ensureTrack, getPlayableTrackFile, insertPlayEvent, upsertTrackFileStatus } from '@/lib/cache/store'
import { createUpstreamTeeResponse } from '@/lib/cache/stream'
import {
  encryptedQQAudioRequiresKeyMessage,
  isEncryptedQQAudioFileName,
  isEncryptedQQAudioRequiresKeyError,
} from '@/lib/cache/decrypt'
import { db } from '@/lib/db'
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
import { isHighestAvailableQuality, isMusicQuality } from '@/lib/quality'
import { syncQQPlayHistoryBestEffort } from '@/lib/qq'
import type { MusicInfo, MusicQuality, TrackRecord } from '@/lib/types'
import { enqueueEmbyTrackSync } from '../sync'
import { logServiceEvent, markRequestSource, safeRequestPath } from '@/lib/request-log'
import { decodeVirtualId } from '../virtual-ids'
import { loadVirtualSong } from '../virtual-store'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import { ensureEmbyMasterCachedBestEffort } from '../master'
import type { AccountRecord } from '@/lib/db/accounts'
import { hasUpstreamEmbyConfigured } from '../auth'
import { relativeEmbyWebdavMusicPath, streamEmbyWebdavMedia, type WebdavPlaybackCandidate } from '../webdav'
import { extractNestedItemId } from '../local-route-patterns'
import crypto from 'node:crypto'
import path from 'node:path'
import {
  isUsableUpstreamResponse,
  audioQualityBitrate,
  summarizeMediaUrl,
  errorMessage,
  availableSongQualities,
  highestAvailableSongQuality,
  intervalToTicks,
} from './shared'
import { authorizedLocalAccount, accountForUpstreamFallback, qqCookieForRequest } from './auth'
import {
  enqueueArchiveAndSyncForSong,
  shouldSyncResolvedQualityToEmby,
  loadOrFetchVirtualSong,
  resolveSongVirtualId,
  shouldProxyUnknownExternalEmbyAudio,
  resolveEmbyTrackMapping,
  hasSyncableEmbyMedia,
} from './track-mapping'
import { prefetchLyricsBestEffort } from './lyrics'
import { songMediaSources } from './items'

export async function handlePlaybackReportRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const body = await request.clone().json().catch(() => undefined) as { ItemId?: unknown } | undefined
  const itemId = typeof body?.ItemId === 'string' ? body.ItemId : ''
  const account = authorizedLocalAccount(request)
  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded || decoded.kind !== 'qq-song') return undefined

  const stored = loadVirtualSong(decoded.songmid)
  if (stored && /\/Stopped$/i.test(embyPath)) {
    const playableQuality = playableQualityForSong(stored.song)
    const quality = playableQuality ?? '320k'
    const track = ensureTrack(stored.song)
    insertPlayEvent(track.id, quality, account?.userId)
    enqueueArchiveAndSyncForSong(account, stored.song, 'playback_completed', decoded.playlistId ?? stored.playlistId)
  }

  return new Response(null, { status: 204 })
}

export async function handlePlaybackInfoRequest(
  request: Request,
  embyPath: string,
  account?: AccountRecord,
): Promise<Response | undefined> {
  const itemId = extractNestedItemId(embyPath, 'PlaybackInfo')
  const decoded = itemId ? decodeVirtualId(itemId) : undefined
  if (!decoded || decoded.kind !== 'qq-song') return undefined

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) {
    return Response.json({ error: 'Virtual QQ song metadata is not cached. Search or open the virtual playlist again.' }, { status: 404 })
  }

  prefetchLyricsBestEffort(stored.song, decoded.playlistId ?? stored.playlistId, account, request, 'playback_info')
  const preferredQuality = await preferredPlaybackInfoQualityForRequest(request, stored.song)
  return Response.json({
    MediaSources: songMediaSources(stored.song, intervalToTicks(stored.song.interval), itemId, itemId, preferredQuality),
    PlaySessionId: crypto.randomUUID(),
    ErrorCode: 'NoError',
  })
}

export async function handleAudioRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const itemId = decodeURIComponent(embyPath.split('/')[2] ?? '')
  const account = accountForUpstreamFallback(request)

  if (shouldProxyUnknownExternalEmbyAudio(itemId, account)) {
    const proxied: Response | undefined = await proxyToUpstreamEmby(request, embyPath).catch((error: unknown) => {
      logVirtualAudioEvent('external_emby_audio_proxy_failed', request, {
        itemId,
        error: errorMessage(error),
      }, 'error')
      return undefined
    })
    const upstreamStatus = proxied?.status
    if (isUsableUpstreamResponse(proxied)) return proxied
    logVirtualAudioEvent('external_emby_audio_proxy_unusable', request, {
      itemId,
      upstreamStatus,
    })
  }

  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded || decoded.kind !== 'qq-song') return undefined

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) {
    logVirtualAudioEvent('virtual_audio_metadata_missing', request, {
      itemId,
      songmid: decoded.songmid,
      playlistId: decoded.playlistId,
    }, 'error')
    return Response.json({ error: 'Virtual QQ song metadata is not cached. Search or open the virtual playlist again.' }, { status: 404 })
  }

  const musicInfo = stored.song
  if (request.method === 'HEAD') {
    const playableHeaders = await virtualAudioHeadHeaders(musicInfo, preferredAudioQualityForRequest(request, musicInfo))
    return markRequestSource(new Response(null, { status: 200, headers: playableHeaders }), playableHeaders.get('content-length') ? 'local' : 'upstream')
  }
  prefetchLyricsBestEffort(musicInfo, decoded.playlistId ?? stored.playlistId, account, request, 'audio')

  const preferredQuality = preferredAudioQualityForRequest(request, musicInfo)
  const track = ensureTrack(musicInfo)
  try {
    const resolved = await resolvePlayableUpstreamResponse(musicInfo, preferredQuality, track, request)
    const account = authorizedLocalAccount(request)
    if (isPlaybackStartRequest(request)) {
      insertPlayEvent(track.id, resolved.quality, account?.userId)
      syncQQPlayHistoryBestEffort({
        cookie: qqCookieForRequest(request),
        musicInfo,
      })
    }
    if (hasSyncableEmbyMedia(musicInfo)) {
      if (account) enqueueEmbyTrackSync(account.userId, {
        source: musicInfo.source,
        songmid: musicInfo.songmid,
        playlistId: decoded.playlistId ?? stored.playlistId,
        musicInfo,
      })
    } else if (!isHighestAvailableQuality(musicInfo, resolved.quality)) {
      ensureEmbyMasterCachedBestEffort({ musicInfo, track })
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
      itemId,
      songmid: decoded.songmid,
      playlistId: decoded.playlistId ?? stored.playlistId,
      preferredQuality,
      availableQualities: availableSongQualities(musicInfo),
      error: message,
      attempts: error instanceof MusicUrlResolveError ? error.attempts : undefined,
    }, 'error')
    const webdavFallback = await proxyWebdavAudioAfterLxFailure({
      request,
      account,
      musicInfo,
      songmid: decoded.songmid,
      preferredQuality,
      error: message,
    })
    if (webdavFallback) return webdavFallback
    const embyFallback = await proxyMappedEmbyAudioAfterLxFailure({
      request,
      embyPath,
      itemId,
      account,
      musicInfo,
      songmid: decoded.songmid,
      preferredQuality,
      error: message,
    })
    if (embyFallback) return embyFallback
    return Response.json({ error: message }, { status: isUnplayableResolveError(error) ? 451 : 502 })
  }
}

async function proxyWebdavAudioAfterLxFailure(input: {
  request: Request
  account?: AccountRecord
  musicInfo: MusicInfo
  songmid: string
  preferredQuality: MusicQuality
  error: string
}): Promise<Response | undefined> {
  const candidates = webdavPlaybackCandidates(input.musicInfo, input.preferredQuality, input.account)
  for (const candidate of candidates) {
    const response = await streamEmbyWebdavMedia({
      candidate,
      request: input.request,
      account: input.account,
    }).catch((error: unknown) => {
      logVirtualAudioEvent('virtual_audio_webdav_fallback_failed', input.request, {
        songmid: input.songmid,
        preferredQuality: input.preferredQuality,
        quality: candidate.quality,
        relativePath: candidate.relativePath,
        lxError: input.error,
        error: errorMessage(error),
      }, 'error')
      return undefined
    })
    if (!response) continue
    if (isUsableUpstreamResponse(response)) {
      return markRequestSource(response, 'upstream')
    }
  }
  return undefined
}

function webdavPlaybackCandidates(musicInfo: MusicInfo, preferredQuality: MusicQuality, account?: AccountRecord): WebdavPlaybackCandidate[] {
  const candidates = qualityFallbacks(preferredQuality).flatMap((quality) => {
    const file = getPlayableTrackFile(musicInfo.source, musicInfo.songmid, quality)
    const finalPath = file?.finalPath
    const relativePath = finalPath ? relativeEmbyWebdavMusicPath(finalPath) : undefined
    return relativePath ? [{ quality, relativePath }] : []
  })
  const seen = new Set(candidates.map(candidate => `${candidate.quality}:${candidate.relativePath}`))
  for (const candidate of syncedWebdavPlaybackCandidates(musicInfo, preferredQuality, account)) {
    const key = `${candidate.quality}:${candidate.relativePath}`
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(candidate)
  }
  return candidates
}

function syncedWebdavPlaybackCandidates(musicInfo: MusicInfo, preferredQuality: MusicQuality, account?: AccountRecord): WebdavPlaybackCandidate[] {
  const rows = db.prepare(`
    SELECT payload_json AS payloadJson
    FROM sync_events
    WHERE type = 'emby_webdav'
      AND status IN ('uploaded', 'skipped_existing')
    ORDER BY updated_at DESC, id DESC
    LIMIT 50
  `).all() as Array<{ payloadJson: string }>
  const quality = qualityFallbacks(preferredQuality)[0] ?? preferredQuality
  const result: WebdavPlaybackCandidate[] = []
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payloadJson) as {
        userId?: string
        source?: string
        songmid?: string
        embyPath?: string
      }
      if (payload.source !== musicInfo.source || payload.songmid !== musicInfo.songmid) continue
      if ((payload.userId ?? '') !== (account?.userId ?? '')) continue
      const relativePath = payload.embyPath?.replace(/^\/+/, '')
      if (relativePath) result.push({ quality, relativePath })
    } catch {
      continue
    }
  }
  return result
}

async function proxyMappedEmbyAudioAfterLxFailure(input: {
  request: Request
  embyPath: string
  itemId: string
  account?: AccountRecord
  musicInfo: MusicInfo
  songmid: string
  preferredQuality: MusicQuality
  error: string
}): Promise<Response | undefined> {
  if (!hasUpstreamEmbyConfigured(input.account)) return undefined
  const mappedItemId = await resolveEmbyTrackMapping(input.musicInfo, input.account)
  if (!mappedItemId) return undefined

  const action = input.embyPath.split('/')[3] ?? 'universal'
  const proxied: Response | undefined = await proxyToUpstreamEmby(input.request, `/Audio/${encodeURIComponent(mappedItemId)}/${action}`).catch((error: unknown) => {
    logVirtualAudioEvent('virtual_audio_mapped_fallback_proxy_failed', input.request, {
      itemId: input.itemId,
      songmid: input.songmid,
      mappedItemId,
      action,
      preferredQuality: input.preferredQuality,
      lxError: input.error,
      error: errorMessage(error),
    }, 'error')
    return undefined
  })
  const upstreamStatus = proxied?.status
  if (isUsableUpstreamResponse(proxied)) return proxied
  logVirtualAudioEvent('virtual_audio_mapped_fallback_proxy_unusable', input.request, {
    itemId: input.itemId,
    songmid: input.songmid,
    mappedItemId,
    action,
    preferredQuality: input.preferredQuality,
    lxError: input.error,
    upstreamStatus,
  }, 'error')
  return undefined
}

async function resolvePlayableUpstreamResponse(
  musicInfo: MusicInfo,
  preferredQuality: MusicQuality,
  track: TrackRecord,
  request: Request,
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
          librarySync: shouldSyncResolvedQualityToEmby(musicInfo, preferredQuality, resolved.quality, attempts),
          userId: authorizedLocalAccount(request)?.userId,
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

async function virtualAudioHeadHeaders(_musicInfo: MusicInfo, _preferredQuality: MusicQuality = 'flac'): Promise<Headers> {
  return new Headers({
    'content-type': 'audio/mpeg',
    'accept-ranges': 'none',
    'cache-control': 'max-age=30',
  })
}

function playableQualityForSong(musicInfo: MusicInfo): MusicQuality | undefined {
  return qualityFallbacks('flac')
    .find((quality) => getPlayableTrackFile(musicInfo.source, musicInfo.songmid, quality) !== undefined)
}

function preferredAudioQualityForRequest(request: Request, musicInfo: MusicInfo): MusicQuality {
  const url = new URL(request.url)
  const explicitQuality = (url.searchParams.get('quality') ?? url.searchParams.get('Quality') ?? '').toLowerCase()
  if (isMusicQuality(explicitQuality)) return explicitQuality

  const available = availableSongQualities(musicInfo)
  const bitrateLimit = requestAudioBitrateLimit(url)
  if (bitrateLimit !== undefined) {
    return audioQualityForBitrateLimit(available, bitrateLimit)
  }

  const pathQuality = preferredAudioQualityForPath(url.pathname)
  if (pathQuality && available.includes(pathQuality)) return pathQuality
  const container = (url.searchParams.get('Container') ?? url.searchParams.get('container') ?? '').toLowerCase()
  const audioCodec = (url.searchParams.get('AudioCodec') ?? url.searchParams.get('audioCodec') ?? '').toLowerCase()
  if (containerSupportsFlac(container) && available.includes('flac')) return 'flac'
  if ((container.includes('mp3') || audioCodec.includes('mp3')) && available.includes('320k')) return '320k'
  if ((container.includes('mp3') || audioCodec.includes('mp3')) && available.includes('128k')) return '128k'
  return available[0] ?? 'flac'
}

async function preferredPlaybackInfoQualityForRequest(request: Request, musicInfo: MusicInfo): Promise<MusicQuality> {
  const bodyBitrateLimit = await playbackInfoBodyBitrateLimit(request)
  if (bodyBitrateLimit !== undefined) {
    return audioQualityForBitrateLimit(availableSongQualities(musicInfo), bodyBitrateLimit)
  }
  return preferredAudioQualityForRequest(request, musicInfo)
}

async function playbackInfoBodyBitrateLimit(request: Request): Promise<number | undefined> {
  if (request.method !== 'POST') return undefined
  try {
    const body = await request.clone().json() as Record<string, unknown>
    const deviceProfile = body.DeviceProfile && typeof body.DeviceProfile === 'object'
      ? body.DeviceProfile as Record<string, unknown>
      : undefined
    for (const value of [
      body.MaxStreamingBitrate,
      body.maxStreamingBitrate,
      body.AudioBitrate,
      body.audioBitrate,
      deviceProfile?.MaxStreamingBitrate,
    ]) {
      const bitrate = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
      if (Number.isFinite(bitrate) && bitrate > 0) return bitrate
    }
  } catch {
    // Some clients send an empty POST body and keep playback limits in the URL.
  }
  return undefined
}

function audioQualityForBitrateLimit(available: MusicQuality[], bitrateLimit: number): MusicQuality {
  return available.find(quality => audioQualityBitrate(quality) <= bitrateLimit)
    ?? available[available.length - 1]
    ?? 'flac'
}

function requestAudioBitrateLimit(url: URL): number | undefined {
  for (const key of ['MaxStreamingBitrate', 'maxStreamingBitrate', 'AudioBitrate', 'audioBitrate']) {
    const value = Number.parseInt(url.searchParams.get(key) ?? '', 10)
    if (Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

function preferredAudioQualityForPath(pathname: string): MusicQuality | undefined {
  const ext = path.extname(pathname).toLowerCase()
  if (ext === '.flac') return 'flac'
  if (ext === '.mp3') return '320k'
  return undefined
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
  const url = new URL(request.url)
  logServiceEvent(event, {
    method: request.method,
    path: safeRequestPath(request.url),
    userAgent: request.headers.get('user-agent') ?? undefined,
    range: request.headers.get('range') ?? undefined,
    container: url.searchParams.get('Container') ?? url.searchParams.get('container') ?? undefined,
    audioCodec: url.searchParams.get('AudioCodec') ?? url.searchParams.get('audioCodec') ?? undefined,
    transcodingProtocol: url.searchParams.get('TranscodingProtocol') ?? url.searchParams.get('transcodingProtocol') ?? undefined,
    transcodingContainer: url.searchParams.get('TranscodingContainer') ?? url.searchParams.get('transcodingContainer') ?? undefined,
    deviceId: url.searchParams.get('DeviceId') ?? url.searchParams.get('deviceId') ?? undefined,
    playSessionId: url.searchParams.get('PlaySessionId') ?? url.searchParams.get('playSessionId') ?? undefined,
    ...details,
  }, level)
}

function containerSupportsFlac(container: string): boolean {
  return container
    .split(',')
    .flatMap(item => item.split('|'))
    .map(item => item.trim())
    .includes('flac')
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
