import type { ArchiveTrackJobPayload } from './archive'
import { db } from '@/lib/db'
import { listAccounts } from '@/lib/db/accounts'
import { normalizeDbDateTime } from '@/lib/db/time'
import { completeJob, skipJob, type JobRow } from '@/lib/jobs'
import { publicJobError } from '@/lib/jobs/errors'
import type { SweepAccount } from './authorization-sweep'

export interface JobReport {
  accounts?: SweepAccount[]
  fields?: Record<string, string | number>
  coldFailures?: string[]
  issues?: string[]
  warning?: string
  skip?: string
  delay?: number
}

export function readReport(id: number): JobReport | undefined {
  const json = db.prepare('SELECT result_json FROM job_reports WHERE job_id=?').pluck().get(id)
  return typeof json === 'string' ? JSON.parse(json) : undefined
}

export function commitReport(job: JobRow, report: JobReport) {
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM jobs WHERE id=? AND status='running' AND attempts=?").get(job.id, job.attempts)) return
    db.prepare('INSERT OR REPLACE INTO job_reports(job_id,result_json) VALUES (?,?)')
      .run(job.id, JSON.stringify(report))
    if (report.delay) {
      // A planned pause does not consume a retry.
      db.prepare(`UPDATE jobs SET status='queued', attempts=attempts-1,
        next_run_at=datetime('now',?), updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run('+' + report.delay + ' seconds', job.id)
    } else if (report.skip) skipJob(job.id, report.skip)
    else if (report.warning) {
      db.prepare("UPDATE jobs SET status='warning',error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(report.warning, job.id)
    } else completeJob(job.id)
  }).immediate()
}

const descriptions: Record<string, string> = {
  'qq.auth.refresh': '每天检查授权，仅在需要时续期。不同账号的续期请求间隔 1–10 分钟。',
  'library.refresh': '合并最近 100 条播放记录，预载收藏、歌单和推荐。',
  'storage.cleanup': '清理过期缓存、转存临时目录和会话，保留 WebDAV 文件。',
  'history.report': '将本次播放同步到 QQ 音乐，跳过已同步记录。',
  'archive.track': '先检查 WebDAV，只下载缺失的音频或升级到 FLAC，同时补齐歌词和封面。',
}

export function describeJob(job: JobRow) {
  const report = readReport(job.id)
  const fields: Record<string, string | number> = {}
  const sources: {label:string; quality:string; url:string; ekey?:string}[] = []
  const payload = (job.payload ?? {}) as {eventId?: number; reason?: string; preferredQuality?: string; musicInfo?: {name?: string; singer?: string}}
  let playedAt: string | undefined
  if (job.userId) {
    const username = db.prepare('SELECT username FROM users WHERE id=?').pluck().get(job.userId)
    if (typeof username === 'string') fields['用户'] = username
  }
  if (job.type === 'history.report' && job.userId && Number.isSafeInteger(payload.eventId)) {
    fields['播放记录'] = '#' + payload.eventId
    const event = db.prepare(`SELECT name,singer,played_at FROM play_events e JOIN tracks t ON t.id=e.track_id
      WHERE e.id=? AND e.user_id=?`).get(payload.eventId, job.userId) as {name:string; singer:string; played_at:string} | undefined
    if (event) {
      fields['歌曲'] = publicJobError([event.name, event.singer].filter(Boolean).join(' · '))
      playedAt = normalizeDbDateTime(event.played_at)
    }
  }
  if (job.type === 'archive.track') {
    const { playback, replacement } = payload as Partial<ArchiveTrackJobPayload>
    for (const [label, audio] of [['播放音源', playback], ['重新取址', replacement]] as const) {
      if (audio) sources.push({ label, quality: audio.quality, url: audio.url, ekey: audio.ekey })
    }
    const song = [payload.musicInfo?.name, payload.musicInfo?.singer].filter(s => typeof s === 'string').join(' · ')
    if (song) fields['歌曲'] = publicJobError(song)
    const quality = playback?.quality ?? payload.preferredQuality
    if (quality && ['flac', '320k', '128k'].includes(quality)) {
      fields['播放源音质'] = quality.toUpperCase()
    }
    if (payload.reason) fields['触发方式'] = payload.reason === 'manual' ? '手动转存' : payload.reason === 'webdav_assets' ? 'WebDAV 回退补全' : '播放达标'
  }
  const accounts = report?.accounts?.map(({username, result, checkedAt, detail}) => ({username, result, checkedAt, detail}))
  const historical = !report && !['queued','running','failed','skipped'].includes(job.status)
  const current = historical && job.type === 'qq.auth.refresh' ? listAccounts()
    .filter(a => a.status === 'active' && (a.qqAuthState === 'expired' || a.qqRenewalFailed))
    .map(a => ({username: a.username, result: a.qqAuthState === 'expired' ? '已过期' : '续期未完成'})) : undefined
  return {
    sources, description: descriptions[job.type] ?? '已停用的历史任务',
    fields: { ...fields, ...report?.fields }, playedAt, accounts, current,
    historical, waiting: Boolean(report?.delay && job.status === 'queued' && !job.error),
  }
}
