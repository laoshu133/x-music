import { db } from '@/lib/db'
import {
  claimJobById,
  claimNextJob,
  completeJob,
  createJob,
  failJob,
  requeueJob,
  serializeJobError,
} from '@/lib/jobs'
import { refreshUmCrypto, findBestInstalledUmCrypto } from './um-crypto'

export interface RefreshUmCryptoJobPayload {
  reason: 'startup' | 'manual' | 'scheduled'
  scheduledAt: string
}

export function enqueueRefreshUmCryptoJob(input: { reason: RefreshUmCryptoJobPayload['reason'] }): number | undefined {
  return db.transaction(() => enqueue(input.reason)).immediate()
}

function enqueue(reason: RefreshUmCryptoJobPayload['reason']) {
  if (reason !== 'manual' && db.prepare(`
    SELECT 1 FROM jobs WHERE type='system.dependencies.refresh'
      AND datetime(updated_at) > datetime('now', CASE WHEN error LIKE '%403%' THEN '-3 days' ELSE '-1 day' END)
      AND id=(SELECT MAX(id) FROM jobs WHERE type='system.dependencies.refresh')
  `).get()) return
  const existing = db.prepare(`
    SELECT id
    FROM jobs
    WHERE type = 'system.dependencies.refresh'
      AND status IN ('queued', 'running')
    LIMIT 1
  `).get() as { id: number } | undefined
  if (existing) return existing.id

  return createJob<RefreshUmCryptoJobPayload>({
    type: 'system.dependencies.refresh',
    payload: {
      reason,
      scheduledAt: new Date().toISOString(),
    },
  }).id
}

export async function processOneRefreshUmCryptoJob(maxAttempts: number): Promise<boolean> {
  const job = claimNextJob<RefreshUmCryptoJobPayload>({
    type: 'system.dependencies.refresh',
    maxAttempts,
  })
  if (!job) return false

  await runRefresh(job, maxAttempts, false)
  return true
}

async function runRefresh(job: { id: number; attempts: number }, maxAttempts: number, propagate: boolean) {
  try {
    await refreshUmCrypto()
    completeJob(job.id)
  } catch (error) {
    const message = serializeJobError(error)
    const permanent = /failed with (401|403|404)\b/.test(message)
    if (!permanent && job.attempts < maxAttempts) {
      requeueJob(job.id, error, maxAttempts)
    } else if (await findBestInstalledUmCrypto().catch(() => undefined)) {
      db.prepare(`UPDATE jobs SET status='warning', error=?, next_run_at=NULL,
        updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(message, job.id)
    } else {
      failJob(job.id, error)
    }
    console.warn('Dependency update', job.id, message)
    if (propagate) throw error
  }
}

export async function processRefreshUmCryptoJobById(jobId: number): Promise<void> {
  const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 3)
  const job = claimJobById<RefreshUmCryptoJobPayload>({
    id: jobId,
    type: 'system.dependencies.refresh',
    maxAttempts,
  })
  if (!job) return

  await runRefresh(job, maxAttempts, true)
}
