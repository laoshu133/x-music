import { ArchiveFailure, archiveFailure } from './archive-errors'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseFile, type IAudioMetadata } from 'music-metadata'
import { getAccountByUserId } from '@/lib/db/accounts'
import { queueArchive, type readArchiveSource } from './archive-source'
import { resolveMusicUrl } from '@/lib/music-url/resolve'
import { preferredQualities } from '@/lib/quality'
import { createTaggingProvider } from '@/lib/tagging/provider'
import type { MusicInfo, MusicQuality, ResolvedMusicUrl } from '@/lib/types'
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

export function enqueueTrackArchive(input: Omit<ArchiveTrackJobPayload, 'target'>, resolved?: ResolvedMusicUrl, expectedTarget?: string) {
  const account = getAccountByUserId(input.userId)
  if (!connected(account) || !account.webdavDsn) return
  const { source, songmid, name, singer, albumName, albumId, interval } = input.musicInfo
  if (!songmid || input.songmid !== songmid || source !== input.source || !safePathSegment(name, '')) return
  const musicInfo = { source, songmid, name, singer, albumName, albumId, interval }
  const target = storageTarget(account)
  if (expectedTarget && target !== expectedTarget) return false
  const dedupeKey = createHash('sha256')
    .update(JSON.stringify([target, mediaPaths(musicInfo).base]))
    .digest('hex')
  return queueArchive({ userId: input.userId, source, songmid, musicInfo, reason: input.reason, target,
    preferredQuality: resolved?.quality }, dedupeKey, resolved)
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

function verifyMetadata(metadata: IAudioMetadata, song: MusicInfo, existing: boolean) {
  const { title, artist, album } = metadata.common
  const duration = (intervalToTicks(song.interval) ?? 0) / 1e7
  const measured = metadata.format.duration
  if (!measured || !Number.isFinite(measured)) throw new ArchiveFailure('音频校验 · 缺少时长', false)
  if (duration && Math.abs(measured - duration) > Math.max(3, duration * 0.02)) {
    throw new ArchiveFailure(`时长不符 · 预期 ${duration} 秒，实际 ${Math.round(measured)} 秒`, false)
  }
  // New tags and paths both come from QQ. Never overwrite an ambiguous existing file.
  if (!existing) return
  const normalize = (s?: string) => s?.normalize('NFKC').trim().toLowerCase()
  if (!artist || !title || normalize(title) !== normalize(song.name) || normalize(artist) !== normalize(song.singer)
    || (album && song.albumName && normalize(album) !== normalize(song.albumName))) {
    throw new ArchiveFailure('已有文件 · 歌曲信息冲突，保留原文件', false)
  }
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
  verifyMetadata(metadata, song, true)
  if ((await stat(file)).size !== remote.size)
    throw new Error('Conflicting audio at destination')
  return metadata.format
}

type PlaybackSource = ReturnType<typeof readArchiveSource>

async function downloadOne(song: MusicInfo, dir: string, previousBitrate: number, resolved: ResolvedMusicUrl) {
  const { ext, response } = await openMaster(resolved, AbortSignal.timeout(180_000))
  if (ext !== '.flac' && ext !== '.mp3') {
    await response.body?.cancel()
    throw new ArchiveFailure('格式不支持 · ' + ext, false)
  }
  const file = path.join(dir, resolved.quality + ext)
  const metadata = await save(response, file).catch(error => {
    throw archiveFailure('文件写入或音频解析', error)
  })
  verifyMetadata(metadata, song, false)
  const bitrate = metadata.format.bitrate ?? 0
  if (ext === '.flac' && metadata.format.codec === 'FLAC') return { file, quality: 'flac' as const }
  if (ext === '.mp3' && metadata.format.codec?.includes('Layer 3') &&
      bitrate > previousBitrate && bitrate >= 120000 && (resolved.quality === '128k' || bitrate >= 300000)) {
    return { file, quality: bitrate >= 300000 ? ('320k' as const) : ('128k' as const) }
  }
  throw new ArchiveFailure('音质校验 · 编码或码率不满足要求', false)
}

async function download(song: MusicInfo, dir: string, previousBitrate: number, playback?: PlaybackSource) {
  const improves = (quality: MusicQuality) => quality === 'flac' ||
    (quality === '320k' ? previousBitrate < 300000 : !previousBitrate)
  if (playback) {
    if (!improves(playback.resolved.quality)) return
    const expiresAt = playback.resolved.expiresAt
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      if (playback.refreshed) throw new ArchiveFailure('重新获取的音频地址已过期', false)
    } else {
      try {
        return await downloadOne(song, dir, previousBitrate, playback.resolved)
      } catch (cause) {
        if (playback.refreshed || !(cause instanceof Error) || !/^Audio download failed: (401|403|410)$/.test(cause.message)) {
          throw archiveFailure('音频下载', cause)
        }
      }
    }
    playback.markRefreshed()
  }

  // Manual jobs and expired links use the same highest-first search.
  const fields: Record<string, string> = {}
  let retryable = false
  let delay = 0
  for (const quality of preferredQualities.filter(improves)) {
    let stage = '音源取址'
    try {
      const resolved = await resolveMusicUrl(song, quality)
      stage = '音频下载'
      const audio = await downloadOne(song, dir, previousBitrate, resolved)
      playback?.markRefreshed(resolved)
      return audio
    } catch (cause) {
      const failure = archiveFailure(stage, cause)
      fields[quality === 'flac' ? 'FLAC' : quality] = failure.message
      retryable ||= failure.retryable
      delay = Math.max(delay, failure.delaySeconds ?? 0)
    }
  }
  if (previousBitrate && !playback) return
  const reasons = [...new Set(Object.values(fields))]
  throw new ArchiveFailure(reasons.length === 1 ? reasons[0] : '各档音质均不可用，请查看分档结果', retryable && !playback, fields, delay)
}

export async function archiveTrack(payload: ArchiveTrackJobPayload, playback?: PlaybackSource) {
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
    throw new ArchiveFailure('账号或存储目标已变更', false)
  const assertTarget = () => {
    const current = getAccountByUserId(payload.userId)
    if (!connected(current) || storageTarget(current) !== target) throw new Error('Archive authorization changed')
  }
  const paths = mediaPaths(song)
  const dav = new Webdav(account.webdavDsn)
  let stage = '创建转存临时目录'
  return withArchiveTemp(async (dir) => {
    stage = '检查 WebDAV 文件'
    const flac = await dav.inspect(paths.flac)
    const mp3 = await dav.inspect(paths.mp3)
    if (flac && !mp3) return '已有 FLAC，无需转存'
    const ogg = !mp3 && !flac ? await dav.inspect(paths.ogg) : undefined
    const existing = mp3 ?? ogg
    if (!flac && existing && playback && (playback.resolved.quality === '128k' ||
      (ogg && playback.resolved.quality !== 'flac'))) return mp3 ? '保留已有 MP3' : '保留已有 OGG'
    stage = '校验已有文件'
    const old = existing && (await verifyExisting(dav, existing, dir, song))
    if (mp3 && old && (!old.bitrate || !old.codec?.includes('Layer 3'))) throw new Error('Unknown existing MP3 quality')
    if (flac && mp3) {
      const best = await verifyExisting(dav, flac, dir, song)
      if (best.codec !== 'FLAC' || flac.size <= mp3.size || (await dav.inspect(paths.flac))?.etag !== flac.etag)
        throw new Error('Conflicting FLAC')
      assertTarget()
      stage = '移除旧文件'
      await dav.remove(mp3)
      return '已保留 FLAC，移除重复 MP3'
    }
    const audio = await download(song, dir, ogg ? Infinity : old?.bitrate ?? 0, playback)
    if (!audio) {
      if (existing) return mp3 ? '保留已有 MP3' : '保留已有 OGG'
      throw new Error('No usable archive audio')
    }
    stage = '写入歌曲标签'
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
    if (tagged.warnings?.some(warning => warning !== 'tag writing disabled')) throw new ArchiveFailure('歌曲标签未能写入，已暂停上传', false)
    const lossless = audio.quality === 'flac'
    if (existing && (await stat(tagged.finalPath)).size <= existing.size) return '新文件未超过原大小，保留原文件'
    assertTarget()
    stage = '复查 WebDAV 目标'
    const latest = await dav.inspect(paths.flac)
    if (latest) throw new Error('Concurrent archive detected')
    stage = '上传歌词或封面'
    for (const [local, remote] of [
      [tagged.lyricsPath, paths.lyrics],
      [tagged.coverPath, paths.directory + '/' + path.basename(tagged.coverPath ?? '')],
    ]) {
      if (local && remote && !(await dav.inspect(remote))) await dav.publish(local, remote)
    }
    assertTarget()
    stage = '上传并校验音频'
    await dav.publish(tagged.finalPath, lossless ? paths.flac : paths.mp3, lossless ? undefined : mp3)
    if (existing && lossless) {
      assertTarget()
      stage = '移除旧文件'
      await dav.remove(existing)
    }
    return (existing ? '已升级为 ' : '已上传 ') + audio.quality.toUpperCase()
  }).catch(cause => {
    throw archiveFailure(stage, cause)
  })
}
