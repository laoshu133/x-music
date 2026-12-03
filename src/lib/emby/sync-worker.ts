import { db } from '@/lib/db'
import { getPlayableTrackFile, isPlayableAudioFileName, isPlayableAudioPath, markMissingTrackFile } from '@/lib/cache/store'
import { deleteCachedResourcesForTrack } from '@/lib/cache/resources'
import { appConfig } from '@/lib/config'
import { getAccountByUserId, type AccountRecord } from '@/lib/db/accounts'
import { getFavoriteStatusForAccount } from '@/lib/db/favorites'
import path from 'node:path'
import { rmdir, rm } from 'node:fs/promises'
import { upsertRemoteMapping } from '@/lib/db/remote-mappings'
import { claimJobById, claimNextJob, completeJob, failJob, requeueJob, type JobRow } from '@/lib/jobs'
import {
  createOrUpdateEmbyPlaylist,
  notifyEmbyMediaUpdated,
  refreshEmbyLibrary,
  searchEmbyAudioByName,
  searchEmbyAudioByPath,
  setEmbyFavorite,
} from './upstream-api'
import { getDefaultUpstreamMusicLibraryLocation } from './auth'
import { decodeVirtualId } from './virtual-ids'
import { loadVirtualPlaylist } from './virtual-store'
import { qualityFallbacks } from '@/lib/music-url/resolve'
import { highestAvailableQuality } from '@/lib/quality'
import type { SyncEmbyTrackJobPayload } from './sync'
import type { MusicQuality } from '@/lib/types'
import { existingWebdavSyncedMedia, syncMediaFilesToEmbyWebdav, WebdavWriteUnavailableError } from './webdav'
import { qqDesktopLyricsRequest, readQQSongId } from '@/lib/qq/lyrics'
import { embyConfigForAccount, hasAccountUpstreamEmby } from './config'

export interface EmbySyncJobOptions {
  maxAttempts?: number
  cacheWaitMs?: number
  cachePollIntervalMs?: number
  scanWaitMs?: number
  scanPollIntervalMs?: number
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

interface ResolvedEmbySyncJobOptions {
  maxAttempts: number
  cacheWaitMs: number
  cachePollIntervalMs: number
  scanWaitMs: number
  scanPollIntervalMs: number
}

const defaultCacheWaitMs = Number(process.env.EMBY_SYNC_CACHE_WAIT_MS ?? 30000)
const defaultCachePollIntervalMs = Number(process.env.EMBY_SYNC_CACHE_POLL_INTERVAL_MS ?? 2000)
const defaultScanWaitMs = Number(process.env.EMBY_SYNC_SCAN_WAIT_MS ?? 60000)
const defaultScanPollIntervalMs = Number(process.env.EMBY_SYNC_SCAN_POLL_INTERVAL_MS ?? 5000)

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function processOneEmbySyncJob(options: number | EmbySyncJobOptions = 3): Promise<boolean> {
  const resolvedOptions = resolveEmbySyncJobOptions(options)
  const job = claimNextJob<SyncEmbyTrackJobPayload>({
    type: 'sync_emby_track',
    maxAttempts: resolvedOptions.maxAttempts,
  })

  if (!job) return false

  await processClaimedEmbySyncJob(job, resolvedOptions, { throwOnError: false })
  return true
}

export async function processEmbySyncJobById(
  jobId: number,
  options: number | EmbySyncJobOptions = 3,
): Promise<void> {
  const resolvedOptions = resolveEmbySyncJobOptions(options)
  const job = claimJobById<SyncEmbyTrackJobPayload>({
    id: jobId,
    type: 'sync_emby_track',
    maxAttempts: resolvedOptions.maxAttempts,
  })
  if (!job) return

  await processClaimedEmbySyncJob(job, resolvedOptions, { throwOnError: true })
}

function resolveEmbySyncJobOptions(options: number | EmbySyncJobOptions): ResolvedEmbySyncJobOptions {
  return {
    maxAttempts: typeof options === 'number' ? options : options.maxAttempts ?? 3,
    cacheWaitMs: typeof options === 'number' ? defaultCacheWaitMs : options.cacheWaitMs ?? defaultCacheWaitMs,
    cachePollIntervalMs: typeof options === 'number'
      ? defaultCachePollIntervalMs
      : options.cachePollIntervalMs ?? defaultCachePollIntervalMs,
    scanWaitMs: typeof options === 'number' ? defaultScanWaitMs : options.scanWaitMs ?? defaultScanWaitMs,
    scanPollIntervalMs: typeof options === 'number'
      ? defaultScanPollIntervalMs
      : options.scanPollIntervalMs ?? defaultScanPollIntervalMs,
  }
}

async function processClaimedEmbySyncJob(
  job: JobRow<SyncEmbyTrackJobPayload>,
  options: ResolvedEmbySyncJobOptions,
  behavior: { throwOnError: boolean },
): Promise<void> {
  try {
    const account = job.userId ? getAccountByUserId(job.userId) : undefined
    if (!account) {
      failJob(job.id, 'User for Emby sync job no longer exists')
      return
    }
    if (!hasAccountUpstreamEmby(account)) {
      const config = embyConfigForAccount(account)
      if (!config.sourceWebdavDsn) {
        const message = embySyncConfigErrorMessage(job.payload, account, job.userId)
        console.warn(message)
        failJob(job.id, message)
        return
      }
    }
    const hasUpstreamEmby = hasAccountUpstreamEmby(account)
    const row = await waitForCachedMedia(job.payload, {
      timeoutMs: options.cacheWaitMs,
      pollIntervalMs: options.cachePollIntervalMs,
      requireLibraryFinalPath: Boolean(account?.embySourceWebdavDsn),
    })
    if (row?.unsupportedPath) {
      failJob(job.id, `Cached file format is not syncable to Emby: ${row.unsupportedPath}`)
      return
    }
    const mediaPath = row?.finalPath ?? row?.rawPath
    let syncedMedia = row?.finalPath
      ? await syncMediaFilesToEmbyWebdav({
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
        failJob(job.id, 'No cached file is ready for Emby sync yet')
      } else {
        throw new Error('No cached file is ready for Emby sync yet')
      }
      return
    }
    const lyricSongId = readQQSongId(job.payload.musicInfo)
    const lyricRequests = lyricSongId ? [qqDesktopLyricsRequest(lyricSongId)] : undefined
    if (syncedMedia && !hasUpstreamEmby) {
      await deleteCachedResourcesForTrack({
        source: job.payload.source,
        songmid: job.payload.songmid,
        imageUrl: job.payload.musicInfo.img,
        lyricRequests,
      }).catch(() => undefined)
      await deleteLocalSyncedMedia({
        source: job.payload.source,
        songmid: job.payload.songmid,
        embyPath: syncedMedia.embyPath,
        uploadedPaths: syncedMedia.uploadedPaths,
      }).catch(() => undefined)
      recordWebdavSyncEvent({
        account,
        payload: job.payload,
        embyPath: syncedMedia.embyPath,
        uploadedPaths: syncedMedia.uploadedPaths,
      })
      completeJob(job.id)
      return
    }
    if (!hasUpstreamEmby) {
      failJob(job.id, 'User Emby server is not configured')
      return
    }
    const scanPath = syncedMedia
      ? joinEmbyPath(await getDefaultUpstreamMusicLibraryLocation(account), syncedMedia.embyPath)
      : mediaPath
    await notifyEmbyMediaUpdated(scanPath, { account }).catch(() => refreshEmbyLibrary(account))
    const embyItemId = await waitForEmbyAudio(job.payload.musicInfo, {
      path: scanPath,
      timeoutMs: options.scanWaitMs,
      pollIntervalMs: options.scanPollIntervalMs,
      requirePathMatch: Boolean(syncedMedia),
      account,
    })
    if (!embyItemId) {
      const message = `Emby scan triggered but item was not found for ${job.payload.musicInfo.name} at ${scanPath}`
      if (job.attempts >= options.maxAttempts) {
        failJob(job.id, message)
      } else {
        throw new Error(message)
      }
      return
    }

    upsertRemoteMapping({
      userId: account.userId,
      localType: 'track',
      localKey: `${job.payload.source}:${job.payload.songmid}`,
      remote: 'emby',
      remoteId: embyItemId,
      raw: job.payload.musicInfo,
    })
    await syncFavoriteStateAfterMapping({
      account,
      source: job.payload.source,
      songmid: job.payload.songmid,
      embyItemId,
    })
    const playlistName = syncedPlaylistName(job.payload.playlistId)
    if (playlistName) {
      const playlistRemoteId = await createOrUpdateEmbyPlaylist({
        name: playlistName,
        itemIds: [embyItemId],
      }, { account }).catch((error: unknown) => {
        console.warn(`failed to update Emby playlist ${job.payload.playlistId}`, error)
        return undefined
      })
      if (playlistRemoteId) upsertPlaylistMapping(job.payload.playlistId, playlistRemoteId, playlistName, account)
    }
    await deleteCachedResourcesForTrack({
      source: job.payload.source,
      songmid: job.payload.songmid,
      imageUrl: job.payload.musicInfo.img,
      lyricRequests,
    }).catch(() => undefined)
    if (syncedMedia) {
      await deleteLocalSyncedMedia({
        source: job.payload.source,
        songmid: job.payload.songmid,
        embyPath: syncedMedia.embyPath,
        uploadedPaths: syncedMedia.uploadedPaths,
      }).catch(() => undefined)
      recordWebdavSyncEvent({
        account,
        payload: job.payload,
        embyPath: syncedMedia.embyPath,
        uploadedPaths: syncedMedia.uploadedPaths,
      })
    }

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

function embySyncConfigErrorMessage(
  payload: SyncEmbyTrackJobPayload,
  account: AccountRecord | undefined,
  userId?: string,
): string {
  return [
    'User Emby server or source WebDAV is not configured',
    `song=${payload.source}:${payload.songmid}`,
    `userId=${userId ?? '<missing>'}`,
    `accountFound=${account ? 'yes' : 'no'}`,
    `hasEmby=${hasAccountUpstreamEmby(account) ? 'yes' : 'no'}`,
    `hasSourceWebdav=${embyConfigForAccount(account).sourceWebdavDsn ? 'yes' : 'no'}`,
  ].join('; ')
}

function recordWebdavSyncEvent(input: {
  account: AccountRecord | undefined
  payload: SyncEmbyTrackJobPayload
  embyPath: string
  uploadedPaths: string[]
}): void {
  if (!input.account) return
  db.prepare(`
    INSERT INTO sync_events (user_id, type, status, payload_json, updated_at)
    VALUES (@userId, @type, @status, @payloadJson, CURRENT_TIMESTAMP)
  `).run({
    userId: input.account.userId,
    type: 'emby_webdav',
    status: input.uploadedPaths.length > 0 ? 'uploaded' : 'skipped_existing',
    payloadJson: JSON.stringify({
      userId: input.account.userId,
      source: input.payload.source,
      songmid: input.payload.songmid,
      embyPath: input.embyPath,
      uploadedPaths: input.uploadedPaths,
    }),
  })
}

async function existingSyncedMediaForTrack(
  payload: SyncEmbyTrackJobPayload,
  account: AccountRecord | undefined,
) {
  const row = db.prepare(`
    SELECT payload_json AS payloadJson
    FROM sync_events
    WHERE type = 'emby_webdav'
      AND json_extract(payload_json, '$.source') = ?
      AND json_extract(payload_json, '$.songmid') = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(payload.source, payload.songmid) as { payloadJson: string } | undefined
  if (!row) return undefined

  try {
    const embyPath = (JSON.parse(row.payloadJson) as { embyPath?: unknown }).embyPath
    if (typeof embyPath !== 'string' || !embyPath) return undefined
    return await existingWebdavSyncedMedia({ embyPath, account })
  } catch {
    return undefined
  }
}

function upsertPlaylistMapping(playlistId: string | undefined, remoteId: string, name: string, account?: AccountRecord): void {
  if (!account) return
  const decoded = playlistId ? decodeVirtualId(playlistId) : undefined
  if (!decoded || decoded.kind !== 'qq-playlist') return
  upsertRemoteMapping({
    userId: account.userId,
    localType: 'playlist',
    localKey: `qq:${decoded.id}`,
    remote: 'emby',
    remoteId,
    raw: { id: decoded.id, name },
  })
}

async function syncFavoriteStateAfterMapping(input: {
  account: AccountRecord | undefined
  source: SyncEmbyTrackJobPayload['source']
  songmid: string
  embyItemId: string
}): Promise<void> {
  const embyUserId = input.account?.embyUserId
  if (!embyUserId) return
  const status = getFavoriteStatusForAccount(input.source, input.songmid, input.account?.userId)
  if (!status.desiredState) return
  await setEmbyFavorite({
    userId: embyUserId,
    itemId: input.embyItemId,
    favorite: status.desiredState === 'favorite',
  }, { account: input.account })
}

function joinEmbyPath(root: string | undefined, relativePath: string): string {
  if (!root) return relativePath
  return `${root.replace(/\/+$/g, '')}/${relativePath.replace(/^\/+/g, '')}`
}

async function waitForCachedMedia(
  payload: SyncEmbyTrackJobPayload,
  options: { timeoutMs: number; pollIntervalMs: number; requireLibraryFinalPath?: boolean },
): Promise<CachedMediaRow | undefined> {
  const deadline = Date.now() + Math.max(0, options.timeoutMs)
  const qualities = syncQualityFallbacks(payload)
  for (;;) {
    const row = getBestCachedMediaForSync(payload, qualities, options)
    if (row?.unsupportedPath) return row
    if (row && isSyncableCachedMedia(row, options)) return row
    if (Date.now() >= deadline) return undefined
    await sleep(Math.max(100, Math.min(options.pollIntervalMs, deadline - Date.now())))
  }
}

function shouldRequireLibraryFinalPath(userId?: string): boolean {
  const account = userId ? getAccountByUserId(userId) : undefined
  return Boolean(account?.embySourceWebdavDsn)
}

export function hasEmbySyncableCachedMedia(input: Pick<SyncEmbyTrackJobPayload, 'source' | 'songmid' | 'musicInfo'> & { userId?: string }): boolean {
  const payload = input as SyncEmbyTrackJobPayload
  const row = getBestCachedMediaForSync(payload, syncQualityFallbacks(payload), {
    requireLibraryFinalPath: shouldRequireLibraryFinalPath(input.userId),
  })
  return Boolean(row && isSyncableCachedMedia(row, {
    requireLibraryFinalPath: shouldRequireLibraryFinalPath(input.userId),
  }))
}

function getBestCachedMediaForSync(
  payload: SyncEmbyTrackJobPayload,
  qualities: MusicQuality[],
  options: { requireLibraryFinalPath?: boolean },
): CachedMediaRow | undefined {
  for (const quality of qualities) {
    const row = getCachedMedia(payload, [quality])
    if (!row) continue
    if (row.unsupportedPath || isSyncableCachedMedia(row, options)) return row
    return undefined
  }
  return undefined
}

function isSyncableCachedMedia(
  row: CachedMediaRow,
  options: { requireLibraryFinalPath?: boolean },
): boolean {
  const mediaPath = row.finalPath ?? row.rawPath
  if (!mediaPath || !isPlayableAudioFileName(mediaPath)) return false
  if (!options.requireLibraryFinalPath) return true
  return row.status === 'ready' && Boolean(row.finalPath && isPathInside(row.finalPath, appConfig.musicDir))
}

function isPathInside(candidate: string, directory: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function syncedPlaylistName(playlistId?: string): string | undefined {
  if (!playlistId) return undefined
  const decoded = decodeVirtualId(playlistId)
  if (!decoded || decoded.kind !== 'qq-playlist') return undefined
  const playlist = loadVirtualPlaylist(decoded.id)
  return playlist?.name?.trim() ? playlist.name : undefined
}

function preferredSyncQuality(payload: SyncEmbyTrackJobPayload): MusicQuality {
  const hasDeclaredQuality = (payload.musicInfo.types ?? [])
    .some(item => item.type === 'flac' || item.type === '320k' || item.type === '128k')
  return hasDeclaredQuality
    ? highestAvailableQuality(payload.musicInfo)
    : getCachedQualities(payload)[0] ?? highestAvailableQuality(payload.musicInfo)
}

function syncQualityFallbacks(payload: SyncEmbyTrackJobPayload): MusicQuality[] {
  const hasDeclaredQuality = (payload.musicInfo.types ?? [])
    .some(item => item.type === 'flac' || item.type === '320k' || item.type === '128k')
  if (hasDeclaredQuality && !payload.allowCachedQualityFallback) return [preferredSyncQuality(payload)]
  return qualityFallbacks(preferredSyncQuality(payload))
}

function getCachedQualities(payload: SyncEmbyTrackJobPayload): MusicQuality[] {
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

function getCachedMedia(payload: SyncEmbyTrackJobPayload, qualities: MusicQuality[] = qualityFallbacks('flac')): CachedMediaRow | undefined {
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

async function deleteLocalSyncedMedia(input: {
  source: string
  songmid: string
  embyPath: string
  uploadedPaths: string[]
}): Promise<void> {
  const syncedPaths = input.uploadedPaths.length ? input.uploadedPaths : [input.embyPath]

  const rows = db.prepare(`
    SELECT
      tf.id,
      tf.raw_path AS rawPath,
      tf.final_path AS finalPath,
      tf.lyrics_path AS lyricsPath,
      tf.cover_path AS coverPath
    FROM track_files tf
    INNER JOIN tracks t ON t.id = tf.track_id
    WHERE t.source = ? AND t.songmid = ?
  `).all(input.source, input.songmid) as Array<{
    id: number
    rawPath?: string | null
    finalPath?: string | null
    lyricsPath?: string | null
    coverPath?: string | null
  }>

  const uploaded = new Set(syncedPaths.map(uploadedPath => normalizeRelativeMusicPath(uploadedPath)))
  for (const row of rows) {
    const columns = {
      raw_path: row.rawPath ?? undefined,
      final_path: row.finalPath ?? undefined,
      lyrics_path: row.lyricsPath ?? undefined,
      cover_path: row.coverPath ?? undefined,
    }
    const deletedColumns: string[] = []
    const rowSyncedByAudio = Boolean(row.finalPath
      && uploaded.has(normalizeRelativeMusicPath(path.relative(appConfig.musicDir, row.finalPath))))
    for (const [column, filePath] of Object.entries(columns)) {
      if (!filePath) continue
      const relativePath = normalizeRelativeMusicPath(path.relative(appConfig.musicDir, filePath))
      if (!uploaded.has(relativePath) && !(rowSyncedByAudio && (column === 'lyrics_path' || column === 'cover_path'))) continue
      await rm(filePath, { force: true }).catch(() => undefined)
      await pruneEmptyMusicDirectories(path.dirname(filePath)).catch(() => undefined)
      deletedColumns.push(column)
    }
    if (deletedColumns.length) {
      db.prepare(`
        UPDATE track_files
        SET status = 'missing',
            ${deletedColumns.map(column => `${column} = NULL`).join(', ')},
            error = 'Synced to Emby source and removed from local cache',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(row.id)
    }
  }
}

async function pruneEmptyMusicDirectories(startDir: string): Promise<void> {
  const root = path.resolve(appConfig.musicDir)
  let current = path.resolve(startDir)
  while (isPathInside(current, root)) {
    await rmdir(current)
    current = path.dirname(current)
  }
}

function normalizeRelativeMusicPath(value: string): string {
  return value.split(path.sep).join('/').replace(/^\/+/, '')
}

async function waitForEmbyAudio(
  musicInfo: SyncEmbyTrackJobPayload['musicInfo'],
  options: { path?: string; timeoutMs: number; pollIntervalMs: number; requirePathMatch?: boolean; account?: AccountRecord },
): Promise<string | undefined> {
  const deadline = Date.now() + Math.max(0, options.timeoutMs)
  for (;;) {
    const embyItemIdByPath = options.path ? await searchEmbyAudioByPath(options.path, { account: options.account }).catch(() => undefined) : undefined
    if (embyItemIdByPath) return embyItemIdByPath
    if (!options.requirePathMatch) {
      const embyItemId = await searchEmbyAudioByName(musicInfo, { account: options.account }).catch(() => undefined)
      if (embyItemId) return embyItemId
    }
    if (Date.now() >= deadline) return undefined
    await sleep(Math.max(100, Math.min(options.pollIntervalMs, deadline - Date.now())))
  }
}
