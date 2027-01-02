import { appConfig } from '@/lib/config'
import { getEffectiveSettings } from '@/lib/db/settings'
import { musicUrlCandidates, type MusicUrlCandidate } from '@/lib/music-url/candidates'
import { desktopSearchSources } from './platform-search'
import { isLxScriptUrl, readLxSourceConfig } from './source-script'
import { LxScriptUnavailableError, resolveMusicUrlViaScript } from './script-runner'
import { isKnownProviderNotice } from './provider-notice'
import { isMusicQuality, preferredQualities } from '@/lib/quality'
import { logServiceEvent, requestLoggingEnabled } from '@/lib/request-log'
import type { MusicInfo, MusicQuality, ResolvedMusicUrl } from '@/lib/types'

interface MusicUrlResponse {
  url?: unknown
  data?: unknown
  ekey?: unknown
  quality?: unknown
  type?: unknown
  code?: unknown
  message?: unknown
  msg?: unknown
  error?: unknown
}

interface LxApiConfig {
  apiUrl: string
  headers: Record<string, string>
  rawScript?: string
}

interface LxMusicUrlResult {
  url?: string
  ekey?: string
}

interface LxResolvedMusicUrlResult {
  url: string
  ekey?: string
  viaScriptRunner?: true
}

const responseUrlKeys = ['url', 'musicUrl', 'location', 'playUrl'] as const
const qqHttpsMediaHosts = new Set(['aqqmusic.tc.qq.com', 'wx.music.tc.qq.com'])
let retiredSource: { setting: string; retryAt: number; error: MusicUrlEndpointGoneError } | undefined
let purchaseNotices: { setting: string; retryByPlatform: Map<string, number> } | undefined
let retiredDirectScriptUrl: string | undefined

export class MusicUrlResolveError extends Error {
  constructor(
    message: string,
    readonly attempts: Array<{ quality: MusicQuality; error: string; source?: string; musicId?: string }>,
  ) {
    super(message)
    this.name = 'MusicUrlResolveError'
  }
}

export class MusicUrlConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MusicUrlConfigError'
  }
}

export class MusicUrlEndpointGoneError extends Error {
  constructor(message = 'music-url API returned HTTP 410 (endpoint retired)', readonly status: 404 | 410 = 410) {
    super(message)
    this.name = 'MusicUrlEndpointGoneError'
  }
}

export class MusicUrlUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly payload?: unknown,
  ) {
    super(message)
    this.name = 'MusicUrlUnavailableError'
  }
}

export const qualityFallbacks = (preferred?: MusicQuality): MusicQuality[] => {
  if (!preferred) return preferredQualities
  const startIndex = preferredQualities.indexOf(preferred)
  if (startIndex < 0) return preferredQualities
  return preferredQualities.slice(startIndex)
}

export const resolveMusicUrlWithFallback = async (
  musicInfo: MusicInfo,
  preferred?: MusicQuality,
): Promise<ResolvedMusicUrl> => {
  const attempts: Array<{ quality: MusicQuality; error: string; source?: string; musicId?: string }> = []

  for (const quality of qualityFallbacks(preferred)) {
    try {
      return await resolveMusicUrl(musicInfo, quality)
    } catch (error) {
      if (error instanceof MusicUrlEndpointGoneError) throw error
      if (error instanceof MusicUrlResolveError) {
        attempts.push(...error.attempts)
      } else {
        attempts.push({
          quality,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  throw new MusicUrlResolveError('Unable to resolve a playable music URL', attempts)
}

export const resolveMusicUrl = async (
  musicInfo: MusicInfo,
  quality: MusicQuality,
): Promise<ResolvedMusicUrl> => {
  const scriptUrl = getConfiguredLxScriptUrl()
  if (!scriptUrl) {
    throw new MusicUrlConfigError('LX_MUSIC_SOURCE_SCRIPT is not configured')
  }
  if (retiredSource?.setting === scriptUrl && retiredSource.retryAt > Date.now()) {
    throw retiredSource.error
  }

  const config = await readLxSourceConfig(scriptUrl)
  if (!config) throw new MusicUrlConfigError('LX_MUSIC_SOURCE_SCRIPT must provide a valid API URL and key or apiKey')
  const attempts: Array<{ quality: MusicQuality; error: string; source?: string; musicId?: string }> = []
  let providerNotice: MusicUrlEndpointGoneError | undefined
  const scriptSource = isLxScriptUrl(scriptUrl)
  // Script credentials configure the LX session. A legacy /music/url API may not exist.
  const useObscura = scriptSource && Boolean(process.env.LX_SCRIPT_RUNNER_SOCKET?.trim())
  const sourceOrder = configuredSourceOrder().filter(source => !config.qualities || config.qualities.has(source))

  for await (const candidate of musicUrlCandidates(musicInfo, sourceOrder)) {
    if (config.qualities && !config.qualities.get(candidate.source)?.has(quality)) continue
    if (candidate.platformSong && !candidate.platformSong.qualities.includes(quality)) continue
    if (purchaseNotices?.setting === scriptUrl
      && (purchaseNotices.retryByPlatform.get(candidate.source) ?? 0) > Date.now()) {
      providerNotice = new MusicUrlEndpointGoneError('LX provider returned a purchase notice instead of track audio')
      continue
    }
    try {
      const { viaScriptRunner, ...resolved } = useObscura || (scriptSource && retiredDirectScriptUrl === scriptUrl)
        ? await requestMusicUrlFromScriptRunner(scriptUrl, candidate, musicInfo, quality, config.rawScript)
        : await requestMusicUrlWithScriptFallback(scriptUrl, scriptSource, config, candidate, musicInfo, quality)
      const mediaUrl = new URL(resolved.url)
      if (isKnownProviderNotice(mediaUrl)) {
        providerNotice = new MusicUrlEndpointGoneError('LX provider returned a purchase notice instead of track audio')
        if (purchaseNotices?.setting !== scriptUrl) {
          purchaseNotices = { setting: scriptUrl, retryByPlatform: new Map() }
        }
        purchaseNotices.retryByPlatform.set(candidate.source, Date.now() + 60_000)
        throw new MusicUrlUnavailableError(providerNotice.message, 'purchase_notice')
      }

      if (viaScriptRunner) {
        if (mediaUrl.protocol === 'http:' && !mediaUrl.username && !mediaUrl.password && !mediaUrl.port
          && qqHttpsMediaHosts.has(mediaUrl.hostname)) {
          mediaUrl.protocol = 'https:'
          resolved.url = mediaUrl.href
        }
        logMusicUrlEvent('music_url_script_resolved', musicUrlLogBase(musicInfo, quality, {
          source: candidate.source,
          runner: process.env.LX_SCRIPT_RUNNER_SOCKET?.trim() ? 'obscura' : 'node',
          mediaHost: mediaUrl.hostname,
        }))
      }

      return {
        ...resolved,
        quality,
        source: musicInfo.source,
        songmid: musicInfo.songmid,
        upstreamSource: candidate.source,
        upstreamMusicId: candidate.musicId,
      }
    } catch (error) {
      if (error instanceof MusicUrlConfigError) throw error
      const message = error instanceof Error ? error.message : String(error)
      logMusicUrlEvent('music_url_resolve_attempt', musicUrlLogBase(musicInfo, quality, {
        source: candidate.source,
        musicId: candidate.musicId,
        found: false,
        error: message,
        candidateMatchedBy: candidate.matchedBy,
      }), 'error')
      if (error instanceof MusicUrlEndpointGoneError) {
        retiredSource = { setting: scriptUrl, retryAt: Date.now() + 60_000, error }
        throw error
      }
      attempts.push({
        quality,
        source: candidate.source,
        musicId: candidate.musicId,
        error: message,
      })
    }
  }

  if (providerNotice) throw providerNotice

  logMusicUrlEvent('music_url_resolve_failed', musicUrlLogBase(musicInfo, quality, {
    attempts,
  }), 'error')
  throw new MusicUrlResolveError('Unable to resolve a playable music URL', attempts)
}

export const getConfiguredLxScriptUrl = (): string | undefined => {
  return getEffectiveSettings().lx.sourceScriptUrl
    || process.env.LX_MUSIC_SOURCE_SCRIPT?.trim()
    || appConfig.lxMusicSourceScript
}

const requestMusicUrlWithScriptFallback = async (
  scriptUrl: string,
  scriptSource: boolean,
  config: LxApiConfig,
  candidate: MusicUrlCandidate,
  musicInfo: MusicInfo,
  quality: MusicQuality,
): Promise<LxResolvedMusicUrlResult> => {
  try {
    return await requestMusicUrlFromApi(config, candidate, quality, scriptSource)
  } catch (error) {
    if (error instanceof MusicUrlEndpointGoneError && scriptSource) {
      retiredDirectScriptUrl = scriptUrl
      logMusicUrlEvent('music_url_script_runner_fallback', musicUrlLogBase(musicInfo, quality, {
        source: candidate.source,
        musicId: candidate.musicId,
        reason: `direct_endpoint_${error.status}`,
      }))
      return requestMusicUrlFromScriptRunner(scriptUrl, candidate, musicInfo, quality, config.rawScript)
    }
    throw error
  }
}

const requestMusicUrlFromScriptRunner = async (
  scriptUrl: string,
  candidate: MusicUrlCandidate,
  musicInfo: MusicInfo,
  quality: MusicQuality,
  preloadedScript?: string,
): Promise<LxResolvedMusicUrlResult> => {
  try {
    const result = await resolveMusicUrlViaScript(scriptUrl, candidate, musicInfo, quality, { preloadedScript })
    return { ...result, viaScriptRunner: true }
  } catch (error) {
    if (error instanceof LxScriptUnavailableError) {
      throw new MusicUrlUnavailableError(`music-url script unavailable: ${error.message}`, error.message)
    }
    throw error
  }
}

const requestMusicUrlFromApi = async (
  config: LxApiConfig,
  candidate: MusicUrlCandidate,
  quality: MusicQuality,
  scriptSource: boolean,
): Promise<LxResolvedMusicUrlResult> => {
  const response = await fetch(config.apiUrl, {
    method: 'POST',
    headers: config.headers,
    body: JSON.stringify({
      source: candidate.source,
      musicId: candidate.musicId,
      quality,
    }),
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  })

  if (response.status === 410) {
    await response.body?.cancel().catch(() => undefined)
    throw new MusicUrlEndpointGoneError()
  }
  if (scriptSource && response.status === 404) {
    await response.body?.cancel().catch(() => undefined)
    throw new MusicUrlEndpointGoneError('music-url API returned HTTP 404 (endpoint missing)', 404)
  }
  const body = await response.text()
  if (!response.ok) {
    throw new Error(`music-url API returned ${response.status}: ${body.slice(0, 160)}`)
  }

  const result = extractMusicUrlResult(body)
  if (!result.url) {
    const unavailable = musicUrlUnavailableReason(body)
    if (unavailable) {
      throw new MusicUrlUnavailableError(`music-url API unavailable: ${unavailable.reason}`, unavailable.reason, unavailable.payload)
    }
    throw new Error(`music-url API did not return a URL: ${body.slice(0, 160)}`)
  }

  return {
    url: result.url,
    ekey: result.ekey,
  }
}

function configuredSourceOrder(): string[] {
  const raw = process.env.LX_MUSIC_SOURCE_ORDER?.trim()
  const configured = raw ? raw.split(/[,;\s]+/).filter(Boolean) : []
  return [...new Set([...configured, ...desktopSearchSources])]
}

function musicUrlLogBase(
  musicInfo: MusicInfo,
  quality: MusicQuality,
  details: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    songSource: musicInfo.source,
    songmid: musicInfo.songmid,
    songName: musicInfo.name,
    singer: musicInfo.singer,
    requestedQuality: quality,
    ...details,
  }
}

function logMusicUrlEvent(
  event: string,
  details: Record<string, unknown>,
  level: 'info' | 'error' = 'info',
): void {
  const dedicatedSetting = process.env.X_MUSIC_MUSIC_URL_LOGS?.trim().toLowerCase()
  if (dedicatedSetting) {
    if (!['1', 'true', 'on', 'yes'].includes(dedicatedSetting)) return
    console[level](JSON.stringify(cleanLogPayload({ event, ...details })))
    return
  }
  if (requestLoggingEnabled()) logServiceEvent(event, details, level)
}

function cleanLogPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      ts: new Date().toISOString(),
      service: 'x-music',
      ...payload,
    }).filter(([, value]) => value !== undefined && value !== ''),
  )
}

const extractMusicUrlResult = (body: string): LxMusicUrlResult => {
  const trimmed = body.trim()
  if (isProbablyHttpUrl(trimmed)) return { url: trimmed }

  const parsed = parseJson(trimmed)
  if (!parsed) return {}

  return extractMusicUrlFromUnknown(parsed)
}

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

export const isMusicUrlUnavailableError = (error: unknown): error is MusicUrlUnavailableError => {
  if (error instanceof MusicUrlUnavailableError) return true
  return typeof error === 'object'
    && error !== null
    && (error as { name?: unknown }).name === 'MusicUrlUnavailableError'
}

export const isMusicUrlUnavailableMessage = (value: string): boolean => {
  const normalized = value.toLowerCase()
  return value.includes('ERR无版权')
    || value.includes('无版权')
    || value.includes('未获取到URL')
    || value.includes('未获取到 URL')
    || normalized.includes('no copyright')
    || normalized.includes('copyright unavailable')
    || normalized.includes('did not return a url')
}

function musicUrlUnavailableReason(body: string): { reason: string; payload?: unknown } | undefined {
  const parsed = parseJson(body.trim())
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  const message = String(record.message ?? record.msg ?? record.error ?? '')
  if (!isMusicUrlUnavailableMessage(message)) return undefined
  return { reason: message || 'unavailable', payload: parsed }
}

const extractMusicUrlFromUnknown = (value: unknown): LxMusicUrlResult => {
  if (typeof value === 'string') return isProbablyHttpUrl(value) ? { url: value } : {}
  if (!value || typeof value !== 'object') return {}

  const response = value as MusicUrlResponse & Record<string, unknown>
  const ekey = typeof response.ekey === 'string' && response.ekey.length > 0 ? response.ekey : undefined

  for (const key of responseUrlKeys) {
    const candidate = response[key]
    if (typeof candidate === 'string' && isProbablyHttpUrl(candidate)) return { url: candidate, ekey }
  }

  const dataResult = extractMusicUrlFromUnknown(response.data)
  if (dataResult.url) return { url: dataResult.url, ekey: dataResult.ekey ?? ekey }

  for (const candidate of Object.values(response)) {
    if (typeof candidate === 'string' && isProbablyHttpUrl(candidate)) return { url: candidate, ekey }
  }

  return {}
}

const isProbablyHttpUrl = (value: string): boolean => {
  return value.startsWith('http://') || value.startsWith('https://')
}

export const parseRequestedQuality = (value: string | null | undefined): MusicQuality | undefined => {
  if (!value) return undefined
  return isMusicQuality(value) ? value : undefined
}
