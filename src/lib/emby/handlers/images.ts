import { getPlayableTrackFile, getTrack } from '@/lib/cache/store'
import { cachedResourceResponse } from '@/lib/cache/resources'
import { qqArtworkHeaders, qqArtworkUrl } from '@/lib/qq/artwork'
import { db } from '@/lib/db'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import type { MusicInfo } from '@/lib/types'
import { markRequestSource } from '@/lib/request-log'
import type { VirtualId } from '../virtual-ids'
import { loadVirtualAlbumSongs, loadVirtualSong } from '../virtual-store'
import { proxyToUpstreamEmby } from '../upstream-proxy'
import { hasUpstreamEmbyConfigured } from '../auth'
import { extractImageItemId } from '../local-route-patterns'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import fs from 'node:fs'
import {
  summarizeMediaUrl,
  errorMessage,
  virtualImageUrl,
  decodeClientVirtualId,
  looksLikeQQSongMid,
  isMusicLibraryId,
} from './shared'
import { accountForUpstreamFallback, findAccountByLocalOrUpstreamUserId } from './auth'
import { loadOrFetchVirtualSong, localSongmidForExternalItemId, resolveEmbyTrackMapping } from './track-mapping'

function emptyImageResponse(): Response {
  return new Response(null, { status: 204, headers: { 'x-x-music-source': 'local' } })
}

export async function handleImageRequest(request: Request, embyPath: string): Promise<Response> {
  const itemId = extractImageItemId(embyPath)
  if (!itemId) return emptyImageResponse()
  if (isMusicLibraryId(itemId)) return emptyImageResponse()
  if (/^\/Users\/[^/]+\/Images\//i.test(embyPath) && findAccountByLocalOrUpstreamUserId(itemId)) return emptyImageResponse()

  const decoded = decodeClientVirtualId(itemId)
  if (!decoded) {
    const legacyAlbumImage = legacyQQAlbumImageUrl(request, itemId)
    if (legacyAlbumImage) return fetchVirtualImageResponse(legacyAlbumImage)
    const songmid = localSongmidForExternalItemId(itemId, accountForUpstreamFallback(request)) ?? (looksLikeQQSongMid(itemId) ? itemId : undefined)
    if (!songmid) {
      const account = accountForUpstreamFallback(request)
      return hasUpstreamEmbyConfigured(account) ? proxyToUpstreamEmby(request, embyPath) : emptyImageResponse()
    }
    const localCover = await readCachedTrackCover({ source: 'tx', songmid })
    if (localCover) return markRequestSource(localCover, 'local')
    const stored = await loadOrFetchVirtualSong(songmid)
    const imageUrl = stored?.song.img
    return imageUrl ? fetchVirtualImageResponse(imageUrl) : markRequestSource(emptyImageResponse(), 'local')
  }

  if (decoded.kind === 'qq-song') {
    const response = await virtualSongImageResponse(request, decoded)
    if (response) return response
  }

  const imageUrl = virtualImageUrl(decoded)
  if (!imageUrl) return emptyImageResponse()

  return fetchVirtualImageResponse(imageUrl)
}

function legacyQQAlbumImageUrl(request: Request, albumId: string): string | undefined {
  if (!looksLikeQQSongMid(albumId)) return undefined
  const tag = new URL(request.url).searchParams.get('tag')
  const taggedSong = tag ? decodeClientVirtualId(tag) : undefined
  if (taggedSong?.kind === 'qq-song') {
    const song = loadVirtualSong(taggedSong.songmid)?.song ?? getTrack('tx', taggedSong.songmid)
    if (song?.albumId === albumId) return qqArtworkUrl(albumId)
  }
  const albumSongs = loadVirtualAlbumSongs(albumId)
  if (albumSongs.length) return albumSongs.find(song => song.img)?.img ?? qqArtworkUrl(albumId)
  const knownAlbum = db.prepare("SELECT 1 FROM tracks WHERE source = 'tx' AND album_id = ? LIMIT 1").get(albumId)
  if (knownAlbum && !getTrack('tx', albumId)) return qqArtworkUrl(albumId)
}

async function virtualSongImageResponse(
  request: Request,
  decoded: Extract<VirtualId, { kind: 'qq-song' }>,
): Promise<Response | undefined> {
  const localCover = await readCachedTrackCover({ source: 'tx', songmid: decoded.songmid })
  if (localCover) return markRequestSource(localCover, 'local')

  const stored = await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId)
  if (stored) {
    const mapped = await resolveEmbyTrackMapping(stored.song, accountForUpstreamFallback(request))
    if (mapped) {
      const proxied = await proxyToUpstreamEmby(request, `/Items/${encodeURIComponent(mapped)}/Images/Primary`).catch(() => undefined)
      if (proxied?.ok || proxied?.status === 304) return proxied
    }
    if (stored.song.img) return fetchVirtualImageResponse(stored.song.img)
  }

  return undefined
}

async function fetchVirtualImageResponse(imageUrl: string): Promise<Response> {
  const cached = await cachedResourceResponse({
    source: 'tx',
    resourceType: 'image',
    url: imageUrl,
    headers: qqArtworkHeaders,
    timeoutMs: 10_000,
  }).catch(() => undefined)
  if (!cached) return emptyImageResponse()

  cached.completion?.catch((error: unknown) => {
    console.warn('QQ image cache failed', {
      ...summarizeMediaUrl(imageUrl),
      error: errorMessage(error),
    })
  })
  return markRequestSource(cached.response, 'local')
}

async function readCachedTrackCover(song: Pick<MusicInfo, 'source' | 'songmid'>): Promise<Response | undefined> {
  for (const quality of qualityFallbacks('flac')) {
    const file = getPlayableTrackFile(song.source, song.songmid, quality)
    const coverPath = file?.coverPath ?? await firstExistingImageSidecar(file?.finalPath ?? file?.rawPath)
    if (!coverPath) continue
    const fileStat = await stat(coverPath).catch(() => undefined)
    if (!fileStat) continue
    return new Response(fs.createReadStream(coverPath) as unknown as BodyInit, {
      status: 200,
      headers: {
        'content-type': imageContentTypeFromPath(coverPath),
        'content-length': String(fileStat.size),
        'cache-control': 'public, max-age=86400',
      },
    })
  }
  return undefined
}

async function firstExistingImageSidecar(audioPath?: string): Promise<string | undefined> {
  if (!audioPath) return undefined
  const dir = path.dirname(audioPath)
  for (const candidate of ['cover.jpg', 'cover.jpeg', 'cover.png']) {
    const filePath = path.join(dir, candidate)
    if (await stat(filePath).then(stat => stat.isFile()).catch(() => false)) return filePath
  }
  return undefined
}

function imageContentTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  return 'image/jpeg'
}
