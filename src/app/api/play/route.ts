import { QQAuthExpiredError, qqAuthExpiredResponse } from '@/lib/qq/auth-state'
import { streamTrack } from '@/lib/core/playback'
import { parseRequestedQuality } from '@/lib/music-url/resolve'
import { logCompletedRequest, logFailedRequest } from '@/lib/request-log'
import { getCurrentAccount } from '@/lib/session'
import type { MusicInfo, OnlineSource } from '@/lib/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type PlayRequest = Partial<MusicInfo> & {
  quality?: string
  source?: string
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url)
  return handleLoggedPlayRequest(request, Object.fromEntries(url.searchParams.entries()))
}

export async function POST(request: Request): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    return jsonError('POST /api/play expects application/json', 415)
  }

  const body = (await request.json().catch(() => undefined)) as PlayRequest | undefined
  if (!body) return jsonError('Invalid JSON body', 400)

  return handleLoggedPlayRequest(request, body)
}

const handleLoggedPlayRequest = async (request: Request, input: PlayRequest): Promise<Response> => {
  const startedAt = Date.now()
  try {
    const response = await handlePlayRequest(request, input)
    return logCompletedRequest(request, response, startedAt, {
      route: '/api/play',
      songmid: typeof input.songmid === 'string' ? input.songmid : undefined,
      quality: typeof input.quality === 'string' ? input.quality : undefined,
    })
  } catch (error) {
    if (error instanceof QQAuthExpiredError) return qqAuthExpiredResponse(error)
    logFailedRequest(request, startedAt, error, { route: '/api/play' })
    throw error
  }
}

const handlePlayRequest = async (request: Request, input: PlayRequest): Promise<Response> => {
  const musicInfo = parseMusicInfo(input)
  if (!musicInfo) return jsonError('Missing required parameters: source, songmid, name, singer', 400)

  const requestedQuality = parseRequestedQuality(input.quality)
  const preferredQuality = requestedQuality ?? 'flac'
  const account = await getCurrentAccount()
  if (!account) return jsonError('Login required', 401)
  return streamTrack(request, musicInfo, account, preferredQuality)
}

const parseMusicInfo = (input: PlayRequest): MusicInfo | undefined => {
  if (input.source !== 'tx') return undefined
  if (!isNonEmptyString(input.songmid) || !isNonEmptyString(input.name) || !isNonEmptyString(input.singer)) {
    return undefined
  }

  return {
    source: input.source as OnlineSource,
    songmid: input.songmid,
    name: input.name,
    singer: input.singer,
    albumName: normalizeOptional(input.albumName),
    albumId: normalizeOptional(input.albumId),
    interval: normalizeOptional(input.interval),
    img: normalizeOptional(input.img),
    raw: input,
  }
}

const isNonEmptyString = (value: unknown): value is string => {
  return typeof value === 'string' && value.trim().length > 0
}

const normalizeOptional = (value: unknown): string | undefined => {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const jsonError = (message: string, status: number): Response => {
  return Response.json({ error: message }, { status })
}
