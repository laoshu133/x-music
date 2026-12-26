import { fileURLToPath } from 'node:url'
import { db } from '@/lib/db'
import { getAccountByUserId } from '@/lib/db/accounts'
import { claimNextJob, clearStaleRunningJobs, completeJob, createJob, failExhaustedQueuedJobs,
  requeueJob, serializeJobError, skipJob, type JobRow, type JobType } from '@/lib/jobs'
import { jobRegistry, jobTypes } from '@/lib/jobs/registry'
import { dueRenewals } from '@/lib/core/qq-authorization'
import { sweepQQAuthorizations } from '@/lib/core/authorization-sweep'
import { enqueueRefreshUmCryptoJob, processOneRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
import { cleanupResourceCache } from '@/lib/cache/resources'
import { cleanExpiredMusicUrlCandidates } from '@/lib/music-url/candidates'
import { cleanupArchiveTemp } from '@/lib/core/storage'
import { archiveTrack } from '@/lib/archive/track'
import { activatePlayHistory, reportQQPlay } from '@/lib/core/history'
import { preloadMusicResources } from '@/lib/core/resources'

const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 3)
const olderThanSeconds = Number(process.env.WORKER_STALE_RUNNING_JOB_SECONDS ?? 900)
const pollMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 1000)
let stopping = false

function schedule(type: JobType, interval: number) {
  if (db.prepare('SELECT 1 FROM jobs WHERE type=? AND created_at>=datetime(?,?) LIMIT 1')
    .get(type, 'now', '-' + Math.ceil(interval / 1000) + ' seconds')) return
  createJob({ type, payload: {}, dedupeKey: 'scheduled' })
}

function maintain() {
  clearStaleRunningJobs({ olderThanSeconds, maxAttempts })
  failExhaustedQueuedJobs(maxAttempts)
  if (dueRenewals().length) createJob({ type: 'qq.auth.refresh', payload: {}, dedupeKey: 'scheduled' })
  schedule('storage.cleanup', Number(process.env.WORKER_CLEANUP_INTERVAL_MS ?? 86400000))
  enqueueRefreshUmCryptoJob({ reason: 'scheduled' })
}

async function execute(job: JobRow) {
  switch (job.type) {
    case 'qq.auth.refresh': {
      const { expired, failed } = await sweepQQAuthorizations()
      if (expired || failed) db.prepare(`UPDATE jobs SET status='warning',error=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='running' AND attempts=?`).run(
        `QQ 授权已过期 ${expired} 个，续期未完成 ${failed} 个。请在首页重新授权。`, job.id, job.attempts)
      return
    }
    case 'history.report':
      return reportQQPlay(job.payload as { eventId: number }, job.userId!)
    case 'archive.track':
      if (!job.userId || job.userId !== (job.payload as { userId: string }).userId) throw new Error('Archive account mismatch')
      return archiveTrack(job.payload as Parameters<typeof archiveTrack>[0])
    case 'library.refresh': {
      const account = getAccountByUserId(job.userId!)
      if (account?.status !== 'active' || account.qqAuthState !== 'active' ||
          account.qqUin !== (job.payload as {binding:string}).binding) {
        skipJob(job.id, '帐号授权已变更')
        return
      }
      const [warning] = await Promise.all([activatePlayHistory(account), preloadMusicResources(account)])
      if (warning) db.prepare(`UPDATE jobs SET status='warning',error=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='running' AND attempts=?`).run(warning, job.id, job.attempts)
      return
    }
    case 'storage.cleanup':
      await cleanupResourceCache()
      cleanExpiredMusicUrlCandidates()
      await cleanupArchiveTemp()
      db.prepare('DELETE FROM playback_sessions WHERE updated_ms<?').run(Date.now() - 86400000)
      db.prepare('DELETE FROM music_snapshots WHERE updated_at<?').run(Date.now() - 30 * 86400000)
      return
    default: throw new Error('Unsupported task')
  }
}

export async function processJob(type: JobType) {
  if (type === 'system.dependencies.refresh') return processOneRefreshUmCryptoJob(maxAttempts)
  const job = claimNextJob({ type, maxAttempts })
  if (!job) return false
  const heartbeat = setInterval(() => {
    db.prepare("UPDATE jobs SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND attempts=?")
      .run(job.id, job.attempts)
  }, Math.max(1000, olderThanSeconds * 300))
  const owns = () => db.prepare("SELECT 1 FROM jobs WHERE id=? AND status='running' AND attempts=?").get(job.id, job.attempts)
  try {
    await execute(job)
    if (owns()) completeJob(job.id)
  } catch (error) {
    if (owns()) requeueJob(job.id, error, maxAttempts)
  } finally {
    clearInterval(heartbeat)
  }
  return true
}

async function consume(queue: typeof jobRegistry[JobType]['queue'], offset = 0) {
  const types = jobTypes.filter(type => jobRegistry[type].queue === queue)
  while (!stopping) {
    let busy = false
    try {
      for (let i = 0; i < types.length; i++) {
        if (await processJob(types[offset++ % types.length])) {
          busy = true
          break
        }
      }
    } catch (error) {
      console.error(queue, serializeJobError(error))
    }
    if (!busy) await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.on('SIGINT', () => { stopping = true })
  process.on('SIGTERM', () => { stopping = true })
  maintain()
  const timer = setInterval(maintain, 60000)
  Promise.all([consume('account'), consume('metadata'), consume('metadata', 1), consume('archive'), consume('maintenance')])
    .finally(() => clearInterval(timer))
}
