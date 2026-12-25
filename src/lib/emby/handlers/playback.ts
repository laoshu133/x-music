import { reportPlayback } from '@/lib/core/play-events'
import { prefetchLyricsBestEffort } from '@/lib/core/lyrics'
import { playableQualityForSong, streamTrack } from '@/lib/core/playback'
import { isMusicQuality } from '@/lib/quality'
import { logServiceEvent, safeRequestPath } from '@/lib/request-log'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { decodeVirtualId } from '../virtual-ids'
import type { AccountRecord } from '@/lib/db/accounts'
import { extractNestedItemId } from '../local-route-patterns'
import crypto from 'node:crypto'
import path from 'node:path'
import {
  audioQualityBitrate,
  availableSongQualities,
  intervalToTicks,
} from './shared'
import { authorizedLocalAccount, playerAccountForRequest } from './auth'
import { loadOrFetchVirtualSong, resolveSongVirtualId } from './track-mapping'
import { songMediaSources } from './items'

export async function handlePlaybackReportRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  const body = await request.clone().json().catch(() => undefined) as Record<string, unknown> | undefined
  const params = new URL(request.url).searchParams
  const field = (key: string) => body?.[key] ?? params.get(key)
  const itemId = field('ItemId')
  const account = authorizedLocalAccount(request)
  if (!account || typeof itemId !== 'string') return undefined
  const decoded = await resolveSongVirtualId(itemId, account)
  if (decoded?.kind !== 'qq-song') return undefined
  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) {
    logServiceEvent('playback_failed', { userId: account.userId, songmid: decoded.songmid, reason: 'metadata_missing' }, 'error')
    return new Response(null, { status: 404 })
  }
  const ticks = field('PositionTicks')
  const sessionId = field('PlaySessionId')
  const stopped = /\/Stopped$/i.test(embyPath)
  const flag = (name: string) => /^(true|1)$/i.test(String(field(name)))
  const failed = flag('Failed') || flag('PlaybackFailed') || !!field('ErrorMessage')
  const completed = stopped && flag('IsCompleted') && !failed
  reportPlayback(account, {
    failed,
    song: stored.song, quality: playableQualityForSong(stored.song) ?? '320k',
    playlistId: decoded.playlistId ?? stored.playlistId,
    client: request.headers.get('x-emby-device-id') || request.headers.get('user-agent') || '',
    sessionId: typeof sessionId === 'string' ? sessionId : undefined,
    state: completed ? 'completed' : stopped ? 'stopped' : /\/Progress$/i.test(embyPath) ? 'playing' : 'starting',
    positionMs: (typeof ticks === 'number' || typeof ticks === 'string') && /^\d+$/.test(String(ticks))
      && Number.isSafeInteger(Number(ticks)) ? Math.floor(Number(ticks) / 10000) : undefined,
  })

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
  const account = playerAccountForRequest(request)

  const decoded = await resolveSongVirtualId(itemId, account)
  if (!decoded || decoded.kind !== 'qq-song') return undefined

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (!stored) {
    logServiceEvent('virtual_audio_metadata_missing', {
      method: request.method,
      path: safeRequestPath(request.url),
      itemId,
      songmid: decoded.songmid,
      playlistId: decoded.playlistId,
    }, 'error')
    return Response.json({ error: 'Virtual QQ song metadata is not cached. Search or open the virtual playlist again.' }, { status: 404 })
  }

  const url = new URL(request.url)
  const bitrate = requestAudioBitrateLimit(url)
  const mp3 = preferredAudioQualityForPath(url.pathname) === '320k' ||
    (url.searchParams.get('AudioCodec') ?? url.searchParams.get('Container'))?.toLowerCase() === 'mp3'
  return streamTrack(request, stored.song, account, preferredAudioQualityForRequest(request, stored.song), {
    client: request.headers.get('x-emby-device-id') || request.headers.get('user-agent') || '',
    sessionId: url.searchParams.get('PlaySessionId') || url.searchParams.get('playSessionId') || undefined,
    mp3Rate: mp3 || (bitrate && bitrate <= 320000) ? Math.min(320, Math.max(1, Math.floor((bitrate ?? 320000) / 1000))) : undefined,
  })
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

function containerSupportsFlac(container: string): boolean {
  return container
    .split(',')
    .flatMap(item => item.split('|'))
    .map(item => item.trim())
    .includes('flac')
}
