import { db } from '@/lib/db'
import { getPlayableTrackFile, isPlayableAudioFileName, isPlayableAudioPath, markMissingTrackFile } from '@/lib/cache/store'
import { appConfig } from '@/lib/config'
import { getAccountByUserId, type AccountRecord } from '@/lib/db/accounts'
import path from 'node:path'
import { claimJobById, claimNextJob, completeJob, failJob, requeueJob, type JobRow } from '@/lib/jobs'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import { highestAvailableQuality } from '@/lib/quality'
import type { SyncWebdavTrackJobPayload } from './sync'
import type { MusicQuality } from '@/lib/types'
import { existingWebdavSyncedMedia, syncMediaFilesToWebdav, WebdavWriteUnavailableError } from './webdav'

export interface WebdavSyncJobOptions {
  maxAttempts?: number
  cacheWaitMs?: number
  cachePollIntervalMs?: number
}

interface CachedMediaRow {
  id: number
  quality: string
  finalPath?: string
  rawPath?: string
  lyricsPath?: string
  coverPath?: string
  status?: string
  unsupportedPath?: string
}

interface ResolvedWebdavSyncJobOptions {
  maxAttempts: number
  cacheWaitMs: number
  cachePollIntervalMs: number
}

const defaultCacheWaitMs = Number(process.env.WEBDAV_SYNC_CACHE_WAIT_MS ?? 30000)
const defaultCachePollIntervalMs = Number(process.env.WEBDAV_SYNC_CACHE_POLL_INTERVAL_MS ?? 2000)

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function processOneWebdavSyncJob(options: number | WebdavSyncJobOptions = 3): Promise<boolean> {
  const resolvedOptions = resolveWebdavSyncJobOptions(options)
  const job = claimNextJob<SyncWebdavTrackJobPayload>({
    type: 'sync_webdav_track',
    maxAttempts: resolvedOptions.maxAttempts,
  })

  if (!job) return false

  await processClaimedWebdavSyncJob(job, resolvedOptions, { throwOnError: false })
  return true
}

export async function processWebdavSyncJobById(
  jobId: number,
  options: number | WebdavSyncJobOptions = 3,
): Promise<void> {
  const resolvedOptions = resolveWebdavSyncJobOptions(options)
  const job = claimJobById<SyncWebdavTrackJobPayload>({
    id: jobId,
    type: 'sync_webdav_track',
    maxAttempts: resolvedOptions.maxAttempts,
  })
  if (!job) return

  await processClaimedWebdavSyncJob(job, resolvedOptions, { throwOnError: true })
}

function resolveWebdavSyncJobOptions(options: number | WebdavSyncJobOptions): ResolvedWebdavSyncJobOptions {
  return {
    maxAttempts: typeof options === 'number' ? options : options.maxAttempts ?? 3,
    cacheWaitMs: typeof options === 'number' ? defaultCacheWaitMs : options.cacheWaitMs ?? defaultCacheWaitMs,
    cachePollIntervalMs: typeof options === 'number'
      ? defaultCachePollIntervalMs
      : options.cachePollIntervalMs ?? defaultCachePollIntervalMs,
  }
}

async function processClaimedWebdavSyncJob(
  job: JobRow<SyncWebdavTrackJobPayload>,
  options: ResolvedWebdavSyncJobOptions,
  behavior: { throwOnError: boolean },
): Promise<void> {
  try {
    const account = job.userId ? getAccountByUserId(job.userId) : undefined
    if (!account) {
      failJob(job.id, 'User for WebDAV sync job no longer exists')
      return
    }
    if (!account.webdavDsn || account.status !== 'active') {
      failJob(job.id, 'WebDAV storage is not configured for an active account')
      return
    }
    const row = await waitForCachedMedia(job.payload, {
      timeoutMs: options.cacheWaitMs,
      pollIntervalMs: options.cachePollIntervalMs,
    })
    if (row?.unsupportedPath) {
      failJob(job.id, `Cached file format is not syncable to WebDAV: ${row.unsupportedPath}`)
      return
    }
    const mediaPath = row?.finalPath ?? row?.rawPath
    let syncedMedia = row?.finalPath
      ? await syncMediaFilesToWebdav({
          finalPath: row.finalPath,
          lyricsPath: row.lyricsPath,
          coverPath: row.coverPath,
          account,
        })
      : undefined
    if (!mediaPath && !syncedMedia) {
      syncedMedia = await existingSyncedMediaForTrack(job.payload, account)
    }
    if (!mediaPath && !syncedMedia) {
      if (job.attempts >= options.maxAttempts) {
        failJob(job.id, 'No cached file is ready for WebDAV sync yet')
      } else {
        throw new Error('No cached file is ready for WebDAV sync yet')
      }
      return
    }
    if (!syncedMedia) throw new Error('WebDAV upload did not complete')
    recordWebdavSyncEvent({
      account,
      payload: job.payload,
      relativePath: syncedMedia.relativePath,
      quality: row?.quality,
      uploadedPaths: syncedMedia.uploadedPaths,
    })
    completeJob(job.id)
  } catch (error) {
    if (error instanceof WebdavWriteUnavailableError) {
      failJob(job.id, error)
    } else if (job.attempts >= options.maxAttempts) {
      failJob(job.id, error)
    } else {
      requeueJob(job.id, error, options.maxAttempts)
    }
    if (behavior.throwOnError) throw error
  }
}

function recordWebdavSyncEvent(input: {
  account: AccountRecord | undefined
  payload: SyncWebdavTrackJobPayload
  relativePath: string
  quality?: string
  uploadedPaths: string[]
}): void {
  if (!input.account) return
  db.prepare(`
    INSERT INTO sync_events (user_id, type, status, payload_json, updated_at)
    VALUES (@userId, @type, @status, @payloadJson, CURRENT_TIMESTAMP)
  `).run({
    userId: input.account.userId,
    type: 'webdav',
    status: input.uploadedPaths.length > 0 ? 'uploaded' : 'skipped_existing',
    payloadJson: JSON.stringify({
      userId: input.account.userId,
      source: input.payload.source,
      songmid: input.payload.songmid,
      relativePath: input.relativePath,
      quality: input.quality,
      uploadedPaths: input.uploadedPaths,
    }),
  })
}

async function existingSyncedMediaForTrack(
  payload: SyncWebdavTrackJobPayload,
  account: AccountRecord | undefined,
) {
  const row = db.prepare(`
    SELECT payload_json AS payloadJson
    FROM sync_events
    WHERE user_id = ? AND type = 'webdav'
      AND json_extract(payload_json, '$.source') = ?
      AND json_extract(payload_json, '$.songmid') = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(account?.userId, payload.source, payload.songmid) as { payloadJson: string } | undefined
  if (!row) return undefined

  try {
    const payload = JSON.parse(row.payloadJson)
    const relativePath = payload.relativePath ?? payload.embyPath
    if (typeof relativePath !== 'string' || !relativePath) return undefined
    return await existingWebdavSyncedMedia({ relativePath, account })
  } catch {
    return undefined
  }
}

async function waitForCachedMedia(
  payload: SyncWebdavTrackJobPayload,
  options: { timeoutMs: number; pollIntervalMs: number },
): Promise<CachedMediaRow | undefined> {
  const deadline = Date.now() + Math.max(0, options.timeoutMs)
  const qualities = syncQualityFallbacks(payload)
  for (;;) {
    const row = getBestCachedMediaForSync(payload, qualities)
    if (row) return row
    if (Date.now() >= deadline) return undefined
    await sleep(Math.max(100, Math.min(options.pollIntervalMs, deadline - Date.now())))
  }
}

export function hasWebdavSyncableCachedMedia(input: Pick<SyncWebdavTrackJobPayload, 'source' | 'songmid' | 'musicInfo'> & { userId?: string }): boolean {
  const row = getBestCachedMediaForSync(input, syncQualityFallbacks(input))
  return Boolean(row && !row.unsupportedPath)
}

function getBestCachedMediaForSync(
  payload: SyncWebdavTrackJobPayload,
  qualities: MusicQuality[],
): CachedMediaRow | undefined {
  for (const quality of qualities) {
    const row = getCachedMedia(payload, [quality])
    if (!row) continue
    if (row.unsupportedPath || isSyncableCachedMedia(row)) return row
    return undefined
  }
  return undefined
}

function isSyncableCachedMedia(row: CachedMediaRow): boolean {
  return row.status === 'ready' && Boolean(row.finalPath && isPlayableAudioFileName(row.finalPath)
    && isPathInside(row.finalPath, appConfig.musicDir))
}

function isPathInside(candidate: string, directory: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function preferredSyncQuality(payload: SyncWebdavTrackJobPayload): MusicQuality {
  const hasDeclaredQuality = (payload.musicInfo.types ?? [])
    .some(item => item.type === 'flac' || item.type === '320k' || item.type === '128k')
  return hasDeclaredQuality
    ? highestAvailableQuality(payload.musicInfo)
    : getCachedQualities(payload)[0] ?? highestAvailableQuality(payload.musicInfo)
}

function syncQualityFallbacks(payload: SyncWebdavTrackJobPayload): MusicQuality[] {
  const hasDeclaredQuality = (payload.musicInfo.types ?? [])
    .some(item => item.type === 'flac' || item.type === '320k' || item.type === '128k')
  if (hasDeclaredQuality && !payload.allowCachedQualityFallback) return [preferredSyncQuality(payload)]
  return qualityFallbacks(preferredSyncQuality(payload))
}

function getCachedQualities(payload: SyncWebdavTrackJobPayload): MusicQuality[] {
  const rows = db.prepare(`
    SELECT DISTINCT tf.quality
    FROM track_files tf
    INNER JOIN tracks t ON t.id = tf.track_id
    WHERE t.source = ? AND t.songmid = ?
      AND tf.status IN ('ready', 'tagging', 'cached_raw')
  `).all(payload.source, payload.songmid) as Array<{ quality: string }>
  const cached = new Set(rows
    .map(row => row.quality)
    .filter((quality): quality is MusicQuality => quality === 'flac' || quality === '320k' || quality === '128k'))
  return qualityFallbacks('flac').filter(quality => cached.has(quality))
}

function getCachedMedia(payload: SyncWebdavTrackJobPayload, qualities: MusicQuality[] = qualityFallbacks('flac')): CachedMediaRow | undefined {
  if (!qualities.length) return undefined
  const qualityParams = Object.fromEntries(qualities.map((quality, index) => [`quality${index}`, quality]))
  const rows = db.prepare(`
    SELECT
      tf.id,
      tf.quality,
      tf.final_path AS finalPath,
      tf.raw_path AS rawPath,
      tf.lyrics_path AS lyricsPath,
      tf.cover_path AS coverPath,
      tf.status
    FROM track_files tf
    INNER JOIN tracks t ON t.id = tf.track_id
    WHERE t.source = @source AND t.songmid = @songmid
      AND tf.quality IN (${qualities.map((_, index) => `@quality${index}`).join(',')})
      AND tf.status IN ('ready', 'tagging', 'cached_raw')
    ORDER BY
      CASE tf.status WHEN 'ready' THEN 0 WHEN 'tagging' THEN 1 WHEN 'cached_raw' THEN 2 ELSE 3 END,
      CASE tf.quality WHEN 'flac' THEN 0 WHEN '320k' THEN 1 WHEN '128k' THEN 2 ELSE 3 END,
      tf.updated_at DESC
  `).all({
    source: payload.source,
    songmid: payload.songmid,
    ...qualityParams,
  }) as CachedMediaRow[]

  if (!rows.length) {
    for (const quality of qualities) {
      const file = getPlayableTrackFile(payload.source, payload.songmid, quality)
      const mediaPath = file?.finalPath ?? file?.rawPath
      if (!file || !mediaPath) continue
      return {
        id: file.id,
        quality: file.quality,
        finalPath: file.finalPath,
        rawPath: file.rawPath,
        lyricsPath: file.lyricsPath,
        coverPath: file.coverPath,
        status: file.status,
        unsupportedPath: isPlayableAudioFileName(mediaPath) ? undefined : mediaPath,
      }
    }
  }

  for (const row of rows) {
    const mediaPath = row.finalPath ?? row.rawPath
    if (!mediaPath) continue
    if (!isPlayableAudioFileName(mediaPath)) {
      return { ...row, unsupportedPath: mediaPath }
    }
    if (isPlayableAudioPath(mediaPath)) return row
    markMissingTrackFile(row.id, `Cached file is missing or not playable: ${mediaPath}`)
  }
  return undefined
}
