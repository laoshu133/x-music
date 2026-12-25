import { recoverStaleTrackFiles } from '@/lib/cache/store'
import { appConfig } from '@/lib/config'
import { db } from '@/lib/db'
import { processOneArchiveTrackJob } from '@/lib/archive/track'
import { enqueueRefreshUmCryptoJob, processOneRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
import { enqueueCleanupResourceCacheJob, processOneCleanupResourceCacheJob } from '@/lib/cache/cleanup-job'
import { enqueueCleanupTrackCacheJob, processOneCleanupTrackCacheJob } from '@/lib/cache/track-cache-cleanup-job'
import {
  claimNextJob,
  completeJob,
  ensureJobsTable,
  failJob,
  failExhaustedQueuedJobs,
  clearStaleRunningJobs,
  requeueJob,
  serializeJobError,
} from '@/lib/jobs'
import { processOneWebdavSyncJob } from '@/lib/webdav/sync-worker'
import { reconcilePendingWebdavTrackSyncs } from '@/lib/webdav/sync'
import { cleanupInboxFile } from '@/lib/tagging/cleanup'
import { createTaggingProvider } from '@/lib/tagging/provider'
import type { TagTrackFileJobPayload } from '@/lib/tagging/types'
import { sweepQQAuthorizations } from '@/lib/qq/auth-sweep'
import { processPendingFavoriteSyncs } from '@/lib/qq/favorite-sync'
import { fileURLToPath } from 'node:url'

const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 5000)
const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 3)
const cleanupIntervalMs = Number(process.env.WORKER_CLEANUP_INTERVAL_MS ?? 24 * 60 * 60 * 1000)
const staleRunningJobSeconds = Number(process.env.WORKER_STALE_RUNNING_JOB_SECONDS ?? 15 * 60)
const qqAuthSweepIntervalMs = Number(process.env.QQ_AUTH_SWEEP_INTERVAL_MS ?? 60 * 60 * 1000)

const taggingProvider = createTaggingProvider()

let stopping = false
let nextCleanupAt = 0
let nextQQAuthSweepAt = 0

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function installShutdownHandler(signal: NodeJS.Signals): void {
  process.on(signal, () => {
    stopping = true
    console.log(`received ${signal}, stopping worker after current job`)
  })
}

async function processTagJob(): Promise<boolean> {
  const job = claimNextJob<TagTrackFileJobPayload>({
    type: 'tag_track_file',
    maxAttempts,
  })

  if (!job) return false

  console.log(`claimed tag job ${job.id} for file #${job.payload.trackFileId}`)

  try {
    const result = await taggingProvider.tagFile(job.payload)
    db.prepare(`
      UPDATE track_files
      SET status = 'ready',
          final_path = @finalPath,
          lyrics_path = COALESCE(@lyricsPath, lyrics_path),
          cover_path = COALESCE(@coverPath, cover_path),
          tagged_at = CURRENT_TIMESTAMP,
          error = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = @trackFileId
    `).run({
      finalPath: result.finalPath,
      lyricsPath: result.lyricsPath ?? null,
      coverPath: result.coverPath ?? null,
      trackFileId: job.payload.trackFileId,
    })
    await cleanupInboxFile({
      trackFileId: job.payload.trackFileId,
      rawPath: job.payload.rawPath,
      finalPath: result.finalPath,
    }).catch((cleanupError: unknown) => {
      console.warn(
        `failed to clean inbox file for track file ${job.payload.trackFileId}: ${
          serializeJobError(cleanupError)
        }`,
      )
    })
    completeJob(job.id)
    console.log(`completed tag job ${job.id}`)
  } catch (error) {
    if (job.attempts >= maxAttempts) {
      db.prepare(`
        UPDATE track_files
        SET status = 'failed',
            error = @error,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = @trackFileId
      `).run({
        error: error instanceof Error ? error.message : String(error),
        trackFileId: job.payload.trackFileId,
      })
      failJob(job.id, error)
      console.error(`failed tag job ${job.id}`, serializeJobError(error))
    } else {
      requeueJob(job.id, error, maxAttempts)
      console.warn(`requeued tag job ${job.id}`, serializeJobError(error))
    }
  }

  return true
}

async function processWebdavSyncJob(): Promise<boolean> {
  return processOneWebdavSyncJob(maxAttempts)
}

function ensureCleanupResourceCacheJob(): boolean {
  const now = Date.now()
  if (now < nextCleanupAt) return false
  enqueueCleanupResourceCacheJob({
    reason: 'scheduled',
    scheduledAt: new Date(now).toISOString(),
  })
  nextCleanupAt = now + cleanupIntervalMs
  return true
}

function ensureCleanupTrackCacheJob(): void {
  enqueueCleanupTrackCacheJob({
    reason: 'scheduled',
    scheduledAt: new Date().toISOString(),
  })
}

async function processQQAuthSweep(): Promise<boolean> {
  const now = Date.now()
  if (now < nextQQAuthSweepAt) return false
  nextQQAuthSweepAt = now + qqAuthSweepIntervalMs
  await sweepQQAuthorizations()
  return true
}

interface WorkerTickProcessors {
  processTagJob?: () => Promise<boolean>
  processArchiveTrackJob?: () => Promise<boolean>
  processWebdavSyncJob?: () => Promise<boolean>
  processCleanupResourceCacheJob?: () => Promise<boolean>
  processCleanupTrackCacheJob?: () => Promise<boolean>
  processRefreshUmCryptoJob?: () => Promise<boolean>
  processFavoriteSync?: () => Promise<boolean>
  processQQAuthSweep?: () => Promise<boolean>
  scheduleCleanupResourceCacheJob?: boolean
  scheduleQQAuthSweep?: boolean
}

export async function processWorkerTick(processors: WorkerTickProcessors = {}): Promise<boolean> {
  if (processors.scheduleCleanupResourceCacheJob !== false) {
    if (ensureCleanupResourceCacheJob()) ensureCleanupTrackCacheJob()
  }
  const processedQQAuthSweep = processors.scheduleQQAuthSweep === false
    ? false
    : await (processors.processQQAuthSweep ?? processQQAuthSweep)()
  const processedRefreshUmCryptoJob = await (
    processors.processRefreshUmCryptoJob ?? (() => processOneRefreshUmCryptoJob(maxAttempts))
  )()
  const processedFavoriteSync = await (
    processors.processFavoriteSync ?? (() => processPendingFavoriteSyncs())
  )()
  const processedArchiveTrackJob = await (processors.processArchiveTrackJob ?? (() => processOneArchiveTrackJob(maxAttempts)))()
  const processedTagJob = await (processors.processTagJob ?? processTagJob)()
  const processedWebdavSyncJob = await (processors.processWebdavSyncJob ?? processWebdavSyncJob)()
  const processedCleanupResourceCacheJob = await (
    processors.processCleanupResourceCacheJob ?? (() => processOneCleanupResourceCacheJob(maxAttempts))
  )()
  const processedCleanupTrackCacheJob = await (
    processors.processCleanupTrackCacheJob ?? (() => processOneCleanupTrackCacheJob(maxAttempts))
  )()
  return processedQQAuthSweep
    || processedRefreshUmCryptoJob
    || processedFavoriteSync
    || processedArchiveTrackJob
    || processedTagJob
    || processedWebdavSyncJob
    || processedCleanupResourceCacheJob
    || processedCleanupTrackCacheJob
}

async function main(): Promise<void> {
  ensureJobsTable()
  const cleared = clearStaleRunningJobs({
    olderThanSeconds: staleRunningJobSeconds,
    maxAttempts,
  })
  const exhausted = failExhaustedQueuedJobs(maxAttempts)
  const reconciled = reconcilePendingWebdavTrackSyncs()

  console.log('XMusic worker started')
  console.log(`data dir: ${appConfig.dataDir}`)
  console.log(`poll interval: ${pollIntervalMs}ms`)
  if (cleared.requeued || cleared.failed) {
    console.log(`recovered stale running jobs: requeued ${cleared.requeued}, failed ${cleared.failed}`)
  }
  if (exhausted.failed) {
    console.log(`failed exhausted queued jobs: ${exhausted.failed}`)
  }
  if (reconciled.total) {
    console.log(`reconciled WebDAV sync requests: ${JSON.stringify(reconciled)}`)
  }

  let nextMaintenance = 0
  while (!stopping) {
    if (Date.now() >= nextMaintenance) {
      recoverStaleTrackFiles()
      enqueueRefreshUmCryptoJob({ reason: 'scheduled' })
      nextMaintenance = Date.now() + 5 * 60_000
    }
    const didWork = await processWorkerTick()
    if (!didWork) await sleep(pollIntervalMs)
  }
}

installShutdownHandler('SIGINT')
installShutdownHandler('SIGTERM')

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error('worker crashed', error)
    process.exitCode = 1
  })
}
