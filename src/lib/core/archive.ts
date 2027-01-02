import { logServiceEvent } from '@/lib/request-log'
import type { JobReport } from './job-report'
import { ArchiveFailure, archiveFailure } from './archive-errors'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseFile, type IAudioMetadata } from 'music-metadata'
import { getAccountByUserId } from '@/lib/db/accounts'
import { createJob, type JobRow } from '@/lib/jobs'
import { db } from '@/lib/db'
import { loadAudio } from './media-loader'
import { highestAvailableQuality, isMusicQuality } from '@/lib/quality'
import { createTaggingProvider } from '@/lib/tagging/provider'
import type { MusicInfo, ResolvedMusicUrl } from '@/lib/types'
import { Webdav, type RemoteFile } from '@/lib/webdav/webdav'
import { connected } from './account-scope'
import { sourceCover, sourceLyrics } from './track-assets'
import { readQQSongId } from '@/lib/qq/lyrics'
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
  reason: 'playback_completed' | 'manual' | 'webdav_assets'
  playlistId?: string
  target: string
}

export function enqueueTrackArchive(input: Omit<ArchiveTrackJobPayload, 'target'>, resolved?: ResolvedMusicUrl, expectedTarget?: string) {
  const account = getAccountByUserId(input.userId)
  if (!connected(account) || !account.webdavDsn) return
  const { source, songmid, name, singer, albumName, albumId, interval } = input.musicInfo
  if (!songmid || input.songmid !== songmid || source !== input.source || !safePathSegment(name, '')) return
  const image = URL.parse(input.musicInfo.img ?? '')
  const musicInfo = {
    source, songmid, name, singer, albumName, albumId, interval,
    img: image?.protocol === 'https:' && !image.search && !image.username && !image.password &&
      /(^|\.)(gtimg\.cn|qq\.com)$/.test(image.hostname) ? image.href : undefined,
    raw: { songId: readQQSongId(input.musicInfo) },
    types: input.musicInfo.types?.filter(item => isMusicQuality(item.type)).map(({ type }) => ({ type })),
  }
  const target = storageTarget(account)
  if (expectedTarget && target !== expectedTarget) return false
  const dedupeKey = createHash('sha256')
    .update(JSON.stringify([target, mediaPaths(musicInfo).base]))
    .digest('hex')
  if (resolved && (resolved.songmid !== songmid || resolved.source !== source)) return false
  if (!resolved && input.reason === 'playback_completed') return false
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

async function downloadOne(song: MusicInfo, dir: string, attempt: string, resolved: ResolvedMusicUrl) {
  const { ext, response } = await openMaster(resolved, AbortSignal.timeout(180_000))
  if (ext !== '.flac' && ext !== '.mp3') {
    await response.body?.cancel()
    throw new ArchiveFailure('格式不支持 · ' + ext, false)
  }
  const file = path.join(dir, attempt + ext)
  const metadata = await save(response, file)
  verifyMetadata(metadata, song, false)
  if (ext === '.flac' && metadata.format.codec === 'FLAC') return { file, quality: 'flac' as const }
  if (ext === '.mp3' && metadata.format.codec?.includes('Layer 3') && resolved.quality !== 'flac') {
    return { file, quality: resolved.quality }
  }
  throw new ArchiveFailure('音质校验 · 编码不符合要求', false)
}

function recordReplacement(job: JobRow | undefined, source: ResolvedMusicUrl | null) {
  if (!job) return
  const result = db.prepare(`UPDATE jobs SET payload_json=json_set(payload_json,'$.replacement',json(?))
    WHERE id=? AND attempts=? AND status='running'`).run(JSON.stringify(source), job.id, job.attempts)
  if (!result.changes) throw new ArchiveFailure('转存任务已变更', false)
}

async function chooseAudio(payload: ArchiveTrackJobPayload, job: JobRow | undefined, dir: string, lossy: boolean) {
  const song = payload.musicInfo
  const direct = payload.replacement ?? payload.playback
  if (direct && (direct.songmid !== song.songmid || direct.source !== song.source)) {
    throw new ArchiveFailure('播放来源与歌曲不匹配', false)
  }
  const best = direct?.quality === 'flac' ? 'flac' : highestAvailableQuality(song)
  if (lossy && (direct?.quality ?? best) !== 'flac') return
  if (payload.replacement === null) throw new ArchiveFailure('已尝试重新取址，未取得可用音源', false)
  const expired = direct?.expiresAt && new Date(direct.expiresAt).getTime() <= Date.now()
  if (direct && !expired) {
    try {
      return await downloadOne(song, dir, 'direct', direct)
    } catch (error) {
      const failure = archiveFailure('音频下载', error)
      if (payload.replacement) throw new ArchiveFailure(failure.message, false)
      if (error instanceof ArchiveFailure || (error instanceof Error && 'code' in error &&
          ['ENOSPC', 'EACCES', 'EROFS'].includes(String(error.code)))) throw failure
    }
  }
  if (payload.replacement) throw new ArchiveFailure('重新获取的音源已过期', false)
  recordReplacement(job, null)
  let stage = '音源取址'
  try {
    const resolved = await loadAudio(song, best, true).promise
    recordReplacement(job, resolved)
    if (lossy && resolved.quality !== 'flac') return
    stage = '音频下载'
    return await downloadOne(song, dir, 'fresh', resolved)
  } catch (error) {
    const failure = archiveFailure(stage, error)
    throw new ArchiveFailure(failure.message, false, { [best.toUpperCase()]: failure.message })
  }
}

// Independent resources. Missing artwork or instrumental tracks do not block audio.
async function archiveAssets(dav: Webdav, song: MusicInfo, dir: string, assertTarget: () => void,
  inspect: (path: string) => Promise<RemoteFile | undefined>, fields: Record<string, string>) {
  if (/^(0|false|no|off)$/i.test(process.env.TAGGING_FETCH_ONLINE_METADATA ?? '')) return {}
  const timeout = Number(process.env.TAGGING_FETCH_TIMEOUT_MS) || 5000
  const paths = mediaPaths(song)
  const lyrics = async () => {
    if (await inspect(paths.lyrics)) { fields['歌词'] = '已存在'; return }
    const text = await sourceLyrics(song, timeout)
    if (!text) return
    const local = path.join(dir, 'track.lrc')
    await writeFile(local, text + '\n')
    assertTarget()
    await dav.publish(local, paths.lyrics)
    return text
  }
  const cover = async () => {
    if (!song.img && !song.albumId) return
    for (const file of paths.covers) if (await inspect(file)) { fields['封面'] = '已存在'; return }
    const image = await sourceCover(song, timeout)
    const mime = image?.contentType
    if (!image?.sizeBytes || (mime !== 'image/jpeg' && mime !== 'image/png')) return
    const remote = paths.covers[mime === 'image/png' ? 2 : 0]
    assertTarget()
    try {
      await dav.publish(image.filePath, remote)
    } catch (error) {
      // A different song on the same album may have published the cover first.
      if (!(error instanceof Error && error.message === 'WebDAV MOVE failed: 412' && await dav.inspect(remote))) throw error
    }
    return { data: await readFile(image.filePath), mime }
  }
  const [lrc, image] = await Promise.allSettled([lyrics(), cover()])
  const warnings: string[] = []
  for (const [label, item] of [['歌词', lrc], ['封面', image]] as const) {
    if (item.status === 'rejected') {
      fields[label] = archiveFailure('转存', item.reason).message
      warnings.push(label + fields[label])
    } else fields[label] ??= item.value ? '已上传' : '未获取到'
  }
  return {
    lyrics: lrc.status === 'fulfilled' ? lrc.value : undefined,
    cover: image.status === 'fulfilled' ? image.value : undefined,
    warning: warnings.join('。') || undefined,
  }
}

export async function archiveTrack(payload: ArchiveTrackJobPayload, job?: JobRow): Promise<JobReport> {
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
  const fields: Record<string, string> = {}
  const report = (result: string, warning?: string) => {
    fields['音频'] = result
    logServiceEvent('archive_result', { jobId: job?.id, songmid: song.songmid, fields, warning: !!warning })
    return { fields, warning }
  }
  let stage = '创建转存临时目录'
  return withArchiveTemp(async (dir) => {
    const paths = mediaPaths(song)
    stage = '检查 WebDAV 文件'
    assertTarget()
    const listing = await dav.directory(paths.directory).catch(() => undefined)
    const inspect = async (file: string) => listing ? listing.get(file) : dav.inspect(file)
    fields['文件检查'] = listing ? '目录查询' : '逐文件检查'
    const assets = await archiveAssets(dav, song, dir, assertTarget, inspect, fields)
    assertTarget()
    if (payload.reason === 'webdav_assets') return report('WebDAV 回退，仅补全资源', assets.warning)
    const [flac, mp3, ogg] = await Promise.all([inspect(paths.flac), inspect(paths.mp3), inspect(paths.ogg)])
    const older = [mp3, ogg].filter((file): file is RemoteFile => !!file)
    stage = '音频下载'
    const audio = flac ? undefined : await chooseAudio(payload, job, dir, older.length > 0)
    // Only inspect the old audio contents when a deletion is actually planned.
    stage = '校验待清理文件'
    if (flac && older.length) {
      const format = await verifyExisting(dav, flac, dir, song)
      if (format.codec !== 'FLAC') throw new Error('Conflicting lossless file')
    }
    if (flac || audio?.quality === 'flac') {
      for (const file of older) await verifyExisting(dav, file, dir, song)
    }
    assertTarget()
    let result = flac ? '已有 FLAC，无需转存' : mp3 ? '保留已有 MP3' : '保留已有 OGG'
    let retained = flac
    if (audio) {
      stage = '写入歌曲标签'
      const tagged = await createTaggingProvider().tagFile({
        rawPath: audio.file, source: song.source, songmid: song.songmid, quality: audio.quality,
        title: song.name, artist: song.singer, album: song.albumName, albumId: song.albumId, ...assets,
      })
      if (tagged.warnings?.some(warning => warning !== 'tag writing disabled')) throw new ArchiveFailure('歌曲标签未能写入，已暂停上传', false)
      assertTarget()
      stage = '上传并校验音频'
      const lossless = audio.quality === 'flac'
      if (!lossless && await dav.inspect(paths.flac)) throw new Error('Concurrent archive detected')
      retained = await dav.publish(tagged.finalPath, lossless ? paths.flac : paths.mp3)
      result = (older.length ? '已升级为 ' : '已上传 ') + audio.quality.toUpperCase()
    }
    if (flac || audio?.quality === 'flac') {
      stage = '移除旧文件'
      for (const file of older) {
        assertTarget()
        if (!retained?.etag || (await dav.inspect(paths.flac))?.etag !== retained.etag) throw new Error('Existing audio changed')
        await dav.remove(file)
      }
      if (older.length) result += '，已清理旧音频'
    }
    return report(result, assets.warning)
  }).catch(cause => {
    const failure = archiveFailure(stage, cause)
    report(failure.message, failure.message)
    throw new ArchiveFailure(failure.message, failure.retryable, { ...fields, ...failure.fields }, failure.delaySeconds)
  })
}
