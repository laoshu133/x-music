import { cleanupResourceCache } from '@/lib/cache/resources'
import { db } from '@/lib/db'
import { claimJobById, claimNextJob, completeJob, createJob, failJob, requeueJob, serializeJobError } from '@/lib/jobs'
import { cleanExpiredMusicUrlCandidates } from '@/lib/music-url/candidates'

export interface CleanupResourceCacheJobPayload {
  reason: 'scheduled'
  scheduledAt: string
}

export function enqueueCleanupResourceCacheJob(input: CleanupResourceCacheJobPayload = {
  reason: 'scheduled',
  scheduledAt: new Date().toISOString(),
}): void {
  const existing = db.prepare(`
    SELECT id
    FROM jobs
    WHERE type = 'cleanup_resource_cache'
      AND status IN ('queued', 'running')
    LIMIT 1
  `).get() as { id: number } | undefined
  if (existing) return

  createJob<CleanupResourceCacheJobPayload>({
    type: 'cleanup_resource_cache',
    payload: input,
  })
}

export async function processOneCleanupResourceCacheJob(maxAttempts = 3): Promise<boolean> {
  const job = claimNextJob<CleanupResourceCacheJobPayload>({
    type: 'cleanup_resource_cache',
    maxAttempts,
  })
  if (!job) return false

  try {
    await runCleanup(job.id)
  } catch (error) {
    if (job.attempts >= maxAttempts) {
      failJob(job.id, error)
      console.error(`failed resource cache cleanup job ${job.id}`, serializeJobError(error))
    } else {
      requeueJob(job.id, error, maxAttempts)
      console.warn(`requeued resource cache cleanup job ${job.id}`, serializeJobError(error))
    }
  }

  return true
}

export async function processCleanupResourceCacheJobById(jobId: number): Promise<void> {
  const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 3)
  const job = claimJobById<CleanupResourceCacheJobPayload>({
    id: jobId,
    type: 'cleanup_resource_cache',
    maxAttempts,
  })
  if (!job) return

  try {
    await runCleanup(job.id)
  } catch (error) {
    if (job.attempts >= maxAttempts) {
      failJob(job.id, error)
    } else {
      requeueJob(job.id, error, maxAttempts)
    }
    throw error
  }
}

async function runCleanup(jobId: number): Promise<void> {
  const result = await cleanupResourceCache()
  const candidates = cleanExpiredMusicUrlCandidates()
  completeJob(jobId)
  console.log(`completed resource cache cleanup job ${jobId}: deleted ${result.deleted} files (${result.bytes} bytes) and ${candidates} expired or invalid music URL candidate records`)
}
