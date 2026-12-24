import { getPlayableTrackFile, isPlayableAudioPath } from './cache/store'
import { streamLocalFile } from './cache/stream'
import { db } from './db'
import { getAccountByUserId, type AccountRecord } from './db/accounts'
import { authenticatePlayer, authorizePlayerRequest, unauthorizedResponse } from './emby/handlers/auth'
import { handleAudioRequest } from './emby/handlers/playback'
import { encodeVirtualId } from './emby/virtual-ids'
import { loadVirtualSong, rememberVirtualSong } from './emby/virtual-store'
import { getQQLyrics, getQQPlaylistDetail, searchQQMusic, searchQQPlaylists } from './qq'
import { QQAuthExpiredError, qqAuthExpiredResponse } from './qq/auth-state'
import { isMusicQuality, preferredQualities } from './quality'
import { decryptSecret, encryptSecret } from './security'
import type { MusicInfo, MusicQuality } from './types'

const base = '/api/lx/music/'
const validMid = (mid: unknown): mid is string => typeof mid === 'string' && /^[\w-]{1,100}$/.test(mid)
const invalid = () => Response.json({ error: 'Invalid LX request' }, { status: 400 })

function player(headers: Headers) {
  const auth = headers.get('authorization') ?? ''
  if (/^Basic /i.test(auth)) {
    const pair = Buffer.from(auth.slice(6), 'base64').toString()
    const split = pair.indexOf(':')
    if (split > 0) return authenticatePlayer(pair.slice(0, split), pair.slice(split + 1))
    return undefined
  }
  return authenticatePlayer(headers.get('x-user-name') ?? '', headers.get('x-user-token') ?? '')
}

function cached(mid: string, quality: MusicQuality, exact = false) {
  for (const type of exact ? [quality] : new Set([quality, ...preferredQualities])) {
    const file = getPlayableTrackFile('tx', mid, type)
    const path = [file?.finalPath, file?.rawPath].find(p => p && isPlayableAudioPath(p))
    if (path) return { path, quality: type }
  }
}

// Reuse the instance's authenticated encryption. Never expose a general Emby session to the speaker.
function link(request: Request, account: AccountRecord, mid: string, quality: MusicQuality) {
  const url = new URL(base + 'stream', request.url)
  const host = request.headers.get('host')
  if (host) {
    url.port = ''
    url.host = host
  }
  if (request.headers.get('x-forwarded-proto') === 'https') url.protocol = 'https:'
  url.searchParams.set('ticket', encryptSecret(JSON.stringify({
    purpose: 'lx-stream', userId: account.userId, mid, quality, expires: Date.now() + 30 * 60_000,
  })))
  return { success: true, url: url.href, quality }
}

async function stream(request: Request, ticket: string) {
  let data
  try {
    data = JSON.parse(decryptSecret(ticket))
  } catch {
    return unauthorizedResponse()
  }
  if (data?.purpose !== 'lx-stream' || !(data.expires > Date.now()) ||
      !validMid(data.mid) || !isMusicQuality(data.quality)) return unauthorizedResponse()
  const account = getAccountByUserId(data.userId)
  if (account?.status !== 'active') return unauthorizedResponse()

  const file = cached(data.mid, data.quality)
  if (file) return streamLocalFile(file.path, request)

  const id = encodeVirtualId({ kind: 'qq-song', songmid: data.mid })
  const path = `/Audio/${id}/stream`
  const headers = new Headers()
  const range = request.headers.get('range')
  if (range) headers.set('range', range)
  const audio = new Request(new URL(path + '?quality=' + data.quality, request.url), { method: request.method, headers })
  await authorizePlayerRequest(audio, account)
  return await handleAudioRequest(audio, path) ?? new Response(null, { status: 404 })
}

function lxSong(song: MusicInfo) {
  rememberVirtualSong(song)
  const { source, songmid, name, singer, albumName, interval, img, types } = song
  return { source, songmid, name, singer, albumName, interval, img, types }
}

async function search(name: string, page: number, limit: number) {
  const rows = db.prepare(`
    SELECT DISTINCT t.source, t.songmid, t.name, t.singer, t.album_name AS albumName,
      t.interval, t.image_url AS img
    FROM tracks t JOIN track_files f ON f.track_id = t.id
    WHERE t.source = 'tx' AND f.status = 'ready'
      AND instr(lower(t.name || ' ' || t.singer || ' ' || coalesce(t.album_name, '')), lower(?)) > 0
    ORDER BY t.name, t.songmid
  `).all(name) as MusicInfo[]
  const local = rows.filter(song => cached(song.songmid, '320k'))
  const offset = (page - 1) * limit
  const results = local.slice(offset, offset + limit)
  const seen = new Set(local.map(song => song.songmid))
  // Offset QQ pagination by the local prefix, including duplicates from the QQ results.
  let skip = Math.max(0, offset - local.length)
  for (let i = local.length ? 1 : page; results.length < limit; i++) {
    const remote = await searchQQMusic(name, i, limit).catch(error => {
      if (!results.length) throw error
      return undefined
    })
    if (!remote) break
    for (const song of remote.list) {
      if (seen.has(song.songmid)) continue
      seen.add(song.songmid)
      if (skip > 0) skip--
      else results.push(lxSong(song))
      if (results.length === limit) break
    }
    if (!remote.list.length || i * limit >= remote.total || i >= 10) break
  }
  return Response.json(results)
}

async function dispatch(request: Request) {
  const { pathname, searchParams: params } = new URL(request.url)
  const route = pathname.slice(base.length)
  if (route === 'stream' && request.method !== 'POST') return stream(request, params.get('ticket') ?? '')
  const account = player(request.headers)
  if (!account) return unauthorizedResponse()
  if (route === 'url' && request.method === 'POST') {
    const body = await request.json().catch(() => null)
    const mid = body?.songInfo?.songmid
    if (!validMid(mid)) return invalid()
    const quality = isMusicQuality(body.quality) ? body.quality : '320k'
    const file = cached(mid, quality)
    if (!file && !loadVirtualSong(mid)) return new Response(null, { status: 404 })
    return Response.json(link(request, account, mid, file?.quality ?? quality))
  }
  if (request.method !== 'GET') return new Response(null, { status: 405 })
  const page = Math.max(1, parseInt(params.get('page') ?? '') || 1)
  if (page > 10) return invalid()
  const limit = Math.max(1, Math.min(50, parseInt(params.get('limit') ?? '') || 20))
  const mid = params.get('songmid')
  switch (route) {
    case 'config':
      return Response.json({ 'player.enableAuth': true, 'user.enablePublicRestriction': true })
    case 'search': {
      const name = params.get('name')?.trim()
      return name ? search(name, page, limit) : invalid()
    }
    case 'songList/search': {
      const text = params.get('text')?.trim()
      if (!text) return invalid()
      return Response.json(await searchQQPlaylists(text, page, limit))
    }
    case 'songList/detail': {
      const id = params.get('id') ?? ''
      if (!/^\d+$/.test(id)) return invalid()
      const detail = await getQQPlaylistDetail(id)
      return Response.json({ list: detail.list.map(lxSong), total: detail.total })
    }
    case 'lyric':
      return validMid(mid) ? Response.json({ lyric: await getQQLyrics(mid) ?? '' }) : invalid()
    case 'cache/check': {
      if (!validMid(mid)) return invalid()
      const quality = params.get('quality') ?? ''
      const file = cached(mid, isMusicQuality(quality) ? quality : '320k', params.get('exactQuality') === '1')
      return Response.json(file ? { exists: true, ...link(request, account, mid, file.quality) } : { exists: false })
    }
    case 'progress':
      // URL issuance is synchronous. XiaoMusic cancels this optional SSE subscription after POST.
      return new Response(': ready\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    default:
      return new Response(null, { status: 404 })
  }
}

export async function handleLX(request: Request): Promise<Response> {
  try {
    const response = await dispatch(request)
    response.headers.set('Cache-Control', 'private, no-store')
    return response
  } catch (error) {
    if (error instanceof QQAuthExpiredError) return qqAuthExpiredResponse(error)
    return Response.json({ error: 'Music source unavailable' }, { status: 502 })
  }
}
