import { ArchiveFailure, archiveFailure } from './archive-errors'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseFile, type IAudioMetadata } from 'music-metadata'
import { getAccountByUserId } from '@/lib/db/accounts'
import { createJob, type JobRow } from '@/lib/jobs'
import { db } from '@/lib/db'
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
  playback?: ResolvedMusicUrl
  replacement?: ResolvedMusicUrl | null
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
  if (resolved && (resolved.songmid !== songmid || resolved.source !== source)) return false
  if (!resolved && input.reason !== 'manual') return false
  const payload: ArchiveTrackJobPayload = {
    userId: input.userId, source, songmid, musicInfo, reason: input.reason, target, playback: resolved,
  }
  createJob({type: 'archive.track', userId: input.userId, dedupeKey, payload})
  return true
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
      bitrate > previousBitrate && bitrate >= 120000 && resolved.quality !== 'flac' && (resolved.quality === '128k' || bitrate >= 300000)) {
    return { file, quality: bitrate >= 300000 ? ('320k' as const) : ('128k' as const) }
  }
  throw new ArchiveFailure('音质校验 · 编码或码率不满足要求', false)
}

// HEAD avoids transferring the audio body when the destination already has this quality.
// Some signed CDNs only permit GET. Probe those with a bounded range and cancel the body.
async function usable(source: ResolvedMusicUrl) {
  if (source.expiresAt && new Date(source.expiresAt).getTime() <= Date.now()) return false
  const headers = { 'user-agent': 'Mozilla/5.0 XMusic/1.0', 'accept-encoding': 'identity' }
  const options = { cache: 'no-store' as const, signal: AbortSignal.timeout(15000) }
  let response = await fetch(source.url, { ...options, headers, method: 'HEAD' })
  await response.body?.cancel()
  if ([401, 403, 405, 501].includes(response.status)) {
    response = await fetch(source.url, { ...options, headers: { ...headers, range: 'bytes=0-0' } })
    await response.body?.cancel()
  }
  if (!response.ok) throw new Error('Audio download failed: ' + response.status)
  return response.status !== 204 && response.headers.get('content-length') !== '0'
}

function recordReplacement(job: JobRow | undefined, source: ResolvedMusicUrl | null) {
  if (!job) return
  const result = db.prepare(`UPDATE jobs SET payload_json=json_set(payload_json,'$.replacement',json(?))
    WHERE id=? AND attempts=? AND status='running'`).run(JSON.stringify(source), job.id, job.attempts)
  if (!result.changes) throw new ArchiveFailure('转存任务已变更', false)
}

async function chooseAudio(payload: ArchiveTrackJobPayload, job: JobRow | undefined, dir: string,
  compare: (quality: MusicQuality) => Promise<number | string>) {
  const song = payload.musicInfo
  const direct = payload.replacement ?? payload.playback
  const fields: Record<string, string> = {}
  let retryable = false
  let delay = 0
  if (direct && (direct.songmid !== song.songmid || direct.source !== song.source)) {
    throw new ArchiveFailure('播放来源与歌曲不匹配', false)
  }
  if (direct && payload.replacement === null) throw new ArchiveFailure('播放地址已失效，已尝试重新取址', false)

  // Only a rejected playback link can enter the highest-first search. A storage
  // failure must never prompt retries against unrelated music sources.
  for (const candidate of direct ? [direct, ...preferredQualities] : preferredQualities) {
    let stage = '音源取址'
    const reuse = typeof candidate !== 'string'
    try {
      const resolved = reuse ? candidate : await resolveMusicUrl(song, candidate)
      stage = '音频地址检查'
      if (!await usable(resolved)) throw new UnusableLink()
      stage = '检查 WebDAV 文件'
      if (!reuse) recordReplacement(job, resolved)
      const previous = await compare(resolved.quality)
      if (typeof previous === 'string') return previous
      stage = '音频下载'
      return await downloadOne(song, dir, previous, resolved)
    } catch (cause) {
      if (stage === '检查 WebDAV 文件') throw archiveFailure(stage, cause)
      const invalid = cause instanceof UnusableLink ||
        (cause instanceof Error && /^Audio download failed: (401|403|404|410)$/.test(cause.message))
      const failure = cause instanceof UnusableLink ? new ArchiveFailure('音频地址不可用', false) : archiveFailure(stage, cause)
      if (reuse) {
        if (!invalid || payload.replacement) throw failure
        recordReplacement(job, null)
        continue
      }
      fields[candidate === 'flac' ? 'FLAC' : candidate] = failure.message
      retryable ||= failure.retryable
      delay = Math.max(delay, failure.delaySeconds ?? 0)
    }
  }
  const reasons = [...new Set(Object.values(fields))]
  throw new ArchiveFailure(reasons.length === 1 ? reasons[0] : '各档音质均不可用，请查看分档结果', retryable && !direct, fields, delay)
}

class UnusableLink extends Error {}

export async function archiveTrack(payload: ArchiveTrackJobPayload, job?: JobRow) {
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
  const dav = new Webdav(account.webdavDsn)
  let stage = '创建转存临时目录'
  return withArchiveTemp(async (dir) => {
    const paths = mediaPaths(song)
    let mp3: RemoteFile | undefined
    let ogg: RemoteFile | undefined
    let bitrate: number | undefined
    let inspected = false
    const compare = async (quality: MusicQuality) => {
      assertTarget()
      if (!inspected) {
        if (await dav.inspect(paths.flac)) return '已有 FLAC，无需转存'
        mp3 = await dav.inspect(paths.mp3)
        ogg = await dav.inspect(paths.ogg)
        inspected = true
      }
      if (mp3 && quality === '128k') return '保留已有 MP3'
      if (ogg && quality !== 'flac') return '保留已有 OGG'
      if (mp3 && bitrate === undefined) {
        const format = await verifyExisting(dav, mp3, dir, song)
        if (!format.bitrate || !format.codec?.includes('Layer 3')) throw new Error('Unknown existing MP3 quality')
        bitrate = format.bitrate
      }
      if (quality === '320k' && bitrate && bitrate >= 300000) return '保留已有 MP3'
      if (ogg) await verifyExisting(dav, ogg, dir, song)
      return bitrate ?? 0
    }
    const audio = await chooseAudio(payload, job, dir, compare)
    if (typeof audio === 'string') return audio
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
    if (lossless) {
      stage = '移除旧文件'
      for (const file of [mp3, ogg]) {
        if (!file) continue
        assertTarget()
        await dav.remove(file)
      }
    }
    return (mp3 || ogg ? '已升级为 ' : '已上传 ') + audio.quality.toUpperCase()
  }).catch(cause => {
    throw archiveFailure(stage, cause)
  })
}
