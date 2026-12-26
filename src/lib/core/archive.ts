import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseFile, type IAudioMetadata } from 'music-metadata'
import { getAccountByUserId } from '@/lib/db/accounts'
import { createJob } from '@/lib/jobs'
import { resolveMusicUrl } from '@/lib/music-url/resolve'
import { preferredQualities } from '@/lib/quality'
import { createTaggingProvider } from '@/lib/tagging/provider'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { Webdav, type RemoteFile } from '@/lib/webdav/webdav'
import { connected } from './account-scope'
import { openMaster } from './master'
import { intervalToTicks } from './shared'
import { mediaAccount, mediaPaths, safePathSegment, storageTarget, withArchiveTemp } from './storage'

export interface ArchiveTrackJobPayload {
  userId: string
  source: 'tx'
  songmid: string
  musicInfo: MusicInfo
  preferredQuality?: MusicQuality
  reason: 'playback_completed' | 'manual'
  playlistId?: string
  target: string
}

export function enqueueTrackArchive(input: Omit<ArchiveTrackJobPayload, 'target'>) {
  const account = getAccountByUserId(input.userId)
  if (!connected(account) || !account.webdavDsn) return
  const { source, songmid, name, singer, albumName, albumId, interval } = input.musicInfo
  if (!songmid || input.songmid !== songmid || source !== input.source || !safePathSegment(name, '')) return
  const musicInfo = { source, songmid, name, singer, albumName, albumId, interval }
  const target = storageTarget(account)
  const dedupeKey = createHash('sha256')
    .update(JSON.stringify([target, mediaPaths(musicInfo).base]))
    .digest('hex')
  createJob({
    type: 'archive.track',
    userId: input.userId,
    dedupeKey,
    payload: { userId: input.userId, source, songmid, musicInfo, reason: input.reason, target },
  })
}

async function save(response: Response, file: string) {
  if (!response.body || response.status !== 200) throw new Error('Missing audio')
  const limit = 512 * 1024 * 1024
  let bytes = 0
  async function* chunks(body: ReadableStream<Uint8Array>) {
    for await (const chunk of body) {
      bytes += chunk.byteLength
      if (bytes > limit) throw new Error('Audio too large')
      yield chunk
    }
  }
  await pipeline(chunks(response.body), createWriteStream(file, { flags: 'wx', mode: 0o600 }))
  const expected = Number(response.headers.get('content-length'))
  if (!bytes || (expected && expected !== bytes)) throw new Error('Incomplete audio')
  return parseFile(file, { skipCovers: true, duration: true })
}

function matches(metadata: IAudioMetadata, song: MusicInfo, existing: boolean) {
  const { title, artist, album } = metadata.common
  const duration = (intervalToTicks(song.interval) ?? 0) / 1e7
  const measured = metadata.format.duration
  if (!measured || (duration && Math.abs(measured - duration) > Math.max(3, duration * 0.02))) return false
  const normalize = (s?: string) => s?.normalize('NFKC').trim().toLowerCase()
  if (existing && (!artist || !title)) return false
  return (
    (!title || normalize(title) === normalize(song.name)) &&
    (!artist || normalize(artist) === normalize(song.singer)) &&
    (!album || !song.albumName || normalize(album) === normalize(song.albumName))
  )
}

async function verifyExisting(dav: Webdav, remote: RemoteFile, dir: string, song: MusicInfo) {
  if (!remote.etag || remote.size <= 0) throw new Error('Unverifiable existing audio')
  const response = await dav.read(remote.path)
  if (!response || response.headers.get('etag') !== remote.etag) {
    await response?.body?.cancel()
    throw new Error('Existing audio changed')
  }
  const file = path.join(dir, 'existing' + path.extname(remote.path))
  const metadata = await save(response, file)
  if ((await stat(file)).size !== remote.size || !matches(metadata, song, true))
    throw new Error('Conflicting audio at destination')
  return metadata.format
}

async function download(song: MusicInfo, dir: string, previousBitrate: number) {
  for (const quality of preferredQualities) {
    if (quality !== 'flac' && parseInt(quality, 10) * 1000 <= previousBitrate) continue
    try {
      const resolved = await resolveMusicUrl(song, quality)
      const { ext, response } = await openMaster(resolved, AbortSignal.timeout(180_000))
      if (ext !== '.flac' && ext !== '.mp3') {
        await response.body?.cancel()
        continue
      }
      const file = path.join(dir, quality + ext)
      const metadata = await save(response, file)
      if (!matches(metadata, song, false)) continue
      const bitrate = metadata.format.bitrate ?? 0
      if (ext === '.flac' && metadata.format.codec === 'FLAC') return { file, quality: 'flac' as const }
      if (
        ext === '.mp3' &&
        metadata.format.codec?.includes('Layer 3') &&
        bitrate > previousBitrate &&
        bitrate >= 120000 &&
        (quality === '128k' || bitrate >= 300000)
      ) {
        return { file, quality: bitrate >= 300000 ? ('320k' as const) : ('128k' as const) }
      }
    } catch {
      // Try a lower quality only for source and decode failures, never after a write.
    }
  }
}

export async function archiveTrack(payload: ArchiveTrackJobPayload) {
  const account = mediaAccount(getAccountByUserId(payload.userId))
  const song = payload.musicInfo
  const target = storageTarget(account)
  if (
    !account.webdavDsn ||
    target !== payload.target ||
    song.source !== 'tx' ||
    song.songmid !== payload.songmid ||
    payload.source !== song.source
  )
    throw new Error('Archive target changed')
  const assertTarget = () => {
    const current = getAccountByUserId(payload.userId)
    if (!connected(current) || storageTarget(current) !== target) throw new Error('Archive authorization changed')
  }
  const paths = mediaPaths(song)
  const dav = new Webdav(account.webdavDsn)
  return withArchiveTemp(async (dir) => {
    const flac = await dav.inspect(paths.flac)
    const mp3 = await dav.inspect(paths.mp3)
    if (flac && !mp3) return '已有 FLAC，无需转存'
    const ogg = !mp3 && !flac ? await dav.inspect(paths.ogg) : undefined
    const existing = mp3 ?? ogg
    const old = existing && (await verifyExisting(dav, existing, dir, song))
    if (mp3 && old && (!old.bitrate || !old.codec?.includes('Layer 3'))) throw new Error('Unknown existing MP3 quality')
    if (flac && mp3) {
      const best = await verifyExisting(dav, flac, dir, song)
      if (best.codec !== 'FLAC' || flac.size <= mp3.size || (await dav.inspect(paths.flac))?.etag !== flac.etag)
        throw new Error('Conflicting FLAC')
      assertTarget()
      await dav.remove(mp3)
      return '已保留 FLAC，移除重复 MP3'
    }
    const audio = await download(song, dir, ogg ? Infinity : old?.bitrate ?? 0)
    if (!audio) {
      if (existing) return mp3 ? '保留已有 MP3' : '保留已有 OGG'
      throw new Error('No usable archive audio')
    }
    const tagged = await createTaggingProvider().tagFile({
      rawPath: audio.file,
      source: song.source,
      songmid: song.songmid,
      quality: audio.quality,
      title: song.name,
      artist: song.singer,
      album: song.albumName,
      albumId: song.albumId,
    })
    const lossless = audio.quality === 'flac'
    if (existing && (await stat(tagged.finalPath)).size <= existing.size) return '新文件未超过原大小，保留原文件'
    assertTarget()
    const latest = await dav.inspect(paths.flac)
    if (latest) throw new Error('Concurrent archive detected')
    for (const [local, remote] of [
      [tagged.lyricsPath, paths.lyrics],
      [tagged.coverPath, paths.directory + '/' + path.basename(tagged.coverPath ?? '')],
    ]) {
      if (local && remote && !(await dav.inspect(remote))) await dav.publish(local, remote)
    }
    assertTarget()
    await dav.publish(tagged.finalPath, lossless ? paths.flac : paths.mp3, lossless ? undefined : mp3)
    if (existing && lossless) {
      assertTarget()
      await dav.remove(existing)
    }
    return (existing ? '已升级为 ' : '已上传 ') + audio.quality.toUpperCase()
  }).catch(() => {
    throw new Error('Archive failed: check source, destination conflicts and WebDAV permissions')
  })
}
