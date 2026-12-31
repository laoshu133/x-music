import { readArchiveSource, resumeArchiveUpgrade } from '@/lib/core/archive-source'
import { ArchiveFailure } from '@/lib/core/archive-errors'
import { preloadIssues, reconcilePreloads } from '@/lib/core/job-alerts'
import { fileURLToPath } from 'node:url'
import { db } from '@/lib/db'
import { getAccountByUserId } from '@/lib/db/accounts'
import { claimNextJob, clearStaleRunningJobs, createJob, failExhaustedQueuedJobs,
  requeueJob, serializeJobError, type JobRow, type JobType } from '@/lib/jobs'
import { jobRegistry, jobTypes } from '@/lib/jobs/registry'
import { readReport, commitReport, type JobReport } from '@/lib/core/job-report'
import { scheduleAuthorizationSweep, sweepQQAuthorizations } from '@/lib/core/authorization-sweep'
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
  reconcilePreloads()
  scheduleAuthorizationSweep()
  schedule('storage.cleanup', Number(process.env.WORKER_CLEANUP_INTERVAL_MS ?? 86400000))
}

async function execute(job: JobRow): Promise<JobReport> {
  if (job.userId && getAccountByUserId(job.userId)?.qqAuthState === 'expired') {
    return { skip: 'QQ 授权已冻结，已暂停账号任务' }
  }
  switch (job.type) {
    case 'qq.auth.refresh':
      return sweepQQAuthorizations(readReport(job.id)?.accounts)
    case 'history.report':
      return { fields: { '同步结果': await reportQQPlay(job.payload as { eventId: number }, job.userId!) } }
    case 'archive.track':
      if (!job.userId || job.userId !== (job.payload as { userId: string }).userId) throw new Error('Archive account mismatch')
      return { fields: { '转存结果': await archiveTrack(job.payload as Parameters<typeof archiveTrack>[0], readArchiveSource(job)) } }
    case 'library.refresh': {
      const account = getAccountByUserId(job.userId!)
      if (account?.status !== 'active' || account.qqAuthState !== 'active' ||
          account.qqUin !== (job.payload as {binding:string}).binding) {
        return { skip: '账号授权已变更' }
      }
      const [history, resources] = await Promise.all([activatePlayHistory(account), preloadMusicResources(account)])
      const counts = history.result
      const failed = resources?.failed.join('、')
      const { cold, issues } = preloadIssues(account, resources?.failed ?? [])
      return {
        fields: {
          '最近播放': counts ? `新增 ${counts.pulled} 条，重复 ${counts.skipped - counts.invalid} 条，无效 ${counts.invalid} 条` : '拉取失败，保留本地历史',
          '已预载': resources?.loaded.join('、') || '无',
          '预载失败': failed || '无',
        },
        coldFailures: cold, issues,
        warning: [history.warning, issues.length && issues.join('、') + '预载失败'].filter(Boolean).join('。'),
      }
    }
    case 'storage.cleanup': {
      const cache = await cleanupResourceCache()
      return { fields: {
        '删除资源': cache.deleted + ' 个',
        '资源缓存释放': cache.bytes.toLocaleString('zh-CN') + ' 字节',
        '过期播放地址': cleanExpiredMusicUrlCandidates(),
        '转存临时目录': await cleanupArchiveTemp(),
        '播放会话': db.prepare('DELETE FROM playback_sessions WHERE updated_ms<?').run(Date.now() - 86400000).changes,
        '曲库快照': db.prepare('DELETE FROM music_snapshots WHERE updated_at<?').run(Date.now() - 30 * 86400000).changes,
      } }
    }
    default: throw new Error('Unsupported task')
  }
}

export async function processJob(type: JobType) {
  const job = claimNextJob({ type, maxAttempts })
  if (!job) return false
  const heartbeat = setInterval(() => {
    db.prepare("UPDATE jobs SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND attempts=?")
      .run(job.id, job.attempts)
  }, Math.max(1000, olderThanSeconds * 300))
  const owns = () => db.prepare("SELECT 1 FROM jobs WHERE id=? AND status='running' AND attempts=?").get(job.id, job.attempts)
  try {
    const report = await execute(job)
    db.transaction(() => {
      if (owns() && !resumeArchiveUpgrade(job)) commitReport(job, report)
    }).immediate()
  } catch (error) {
    db.transaction(() => {
      if (!owns() || resumeArchiveUpgrade(job)) return
      if (error instanceof ArchiveFailure) {
        const retry = error.retryable && job.attempts < maxAttempts
        const fields = { ...error.fields, '处理方式': retry ? '等待自动重试' :
          error.retryable ? '已达到重试上限' : '已停止自动重试，请检查原因后再试' }
        db.prepare('INSERT OR REPLACE INTO job_reports(job_id,result_json) VALUES (?,?)')
          .run(job.id, JSON.stringify({ fields }))
        requeueJob(job.id, error, retry ? maxAttempts : 1, error.delaySeconds)
      } else requeueJob(job.id, error, maxAttempts)
    }).immediate()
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
