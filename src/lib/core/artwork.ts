import { getTrack } from '@/lib/cache/store'
import { qqArtworkUrl } from '@/lib/qq/artwork'
import { db } from '@/lib/db'
import { loadVirtualAlbumSongs, loadVirtualSong } from './virtual-store'
import { getPlayableTrackFile } from '@/lib/cache/store'
import { cachedResourceResponse } from '@/lib/cache/resources'
import type { AccountRecord } from '@/lib/db/accounts'
import { qqArtworkHeaders } from '@/lib/qq/artwork'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import type { MusicInfo } from '@/lib/types'
import { markRequestSource } from '@/lib/request-log'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import fs from 'node:fs'
import { summarizeMediaUrl, errorMessage } from './shared'
import { loadOrFetchVirtualSong } from './track-mapping'

export function emptyImageResponse(): Response {
  return new Response(null, { status: 204, headers: { 'x-x-music-source': 'local' } })
}

// Covers are shared by track. Only provider headers are sent to the image source.
export async function getTrackArtwork(request: Request, song: MusicInfo, _account: AccountRecord): Promise<Response> {
  return trackArtwork(request, song, async () => song.img)
}

export async function getArtworkBySongId(request: Request, songmid: string, playlistId?: string): Promise<Response> {
  return trackArtwork(request, { source: 'tx', songmid }, async () =>
    (await loadOrFetchVirtualSong(songmid, playlistId))?.song.img)
}

async function trackArtwork(
  request: Request,
  song: Pick<MusicInfo, 'source' | 'songmid'>,
  resolveImage: () => Promise<string | undefined>,
): Promise<Response> {
  const local = await readCachedTrackCover(song, request.method === 'HEAD')
  if (local) return markRequestSource(local, 'local')
  const url = await resolveImage()
  return url ? fetchVirtualImageResponse(url, request) : emptyImageResponse()
}

export async function fetchVirtualImageResponse(imageUrl: string, request: Request): Promise<Response> {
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
  if (request.method === 'HEAD') {
    void cached.response.body?.cancel().catch(() => undefined)
    return markRequestSource(new Response(null, cached.response), 'local')
  }
  return markRequestSource(cached.response, 'local')
}

async function readCachedTrackCover(song: Pick<MusicInfo, 'source' | 'songmid'>, head: boolean): Promise<Response | undefined> {
  for (const quality of qualityFallbacks('flac')) {
    const file = getPlayableTrackFile(song.source, song.songmid, quality)
    const coverPath = file?.coverPath ?? await firstExistingImageSidecar(file?.finalPath ?? file?.rawPath)
    if (!coverPath) continue
    const fileStat = await stat(/* turbopackIgnore: true */ coverPath).catch(() => undefined)
    if (!fileStat) continue
    return new Response(head ? null : fs.createReadStream(/* turbopackIgnore: true */ coverPath) as unknown as BodyInit, {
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
  const dir = path.dirname(/* turbopackIgnore: true */ audioPath)
  for (const candidate of ['cover.jpg', 'cover.jpeg', 'cover.png']) {
    const filePath = path.join(/* turbopackIgnore: true */ dir, candidate)
    if (await stat(/* turbopackIgnore: true */ filePath).then(stat => stat.isFile()).catch(() => false)) return filePath
  }
  return undefined
}

function imageContentTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  return 'image/jpeg'
}

export function albumArtworkUrl(albumId: string, taggedSongMid?: string): string | undefined {
  if (taggedSongMid) {
    const song = loadVirtualSong(taggedSongMid)?.song ?? getTrack('tx', taggedSongMid)
    if (song?.albumId === albumId) return qqArtworkUrl(albumId)
  }
  const albumSongs = loadVirtualAlbumSongs(albumId)
  if (albumSongs.length) return albumSongs.find(song => song.img)?.img ?? qqArtworkUrl(albumId)
  const knownAlbum = db.prepare("SELECT 1 FROM tracks WHERE source = 'tx' AND album_id = ? LIMIT 1").get(albumId)
  if (knownAlbum && !getTrack('tx', albumId)) return qqArtworkUrl(albumId)
}
