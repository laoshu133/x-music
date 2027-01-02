import { getAccountByUserId } from '@/lib/db/accounts'
import { isClearableStatus, jobTypes } from './registry'
import { db } from '@/lib/db'
import { getJob, type JobRow } from './index'

type Action = 'retry' | 'ignore' | 'archive' | 'clear'

export function parseJobAction(input: unknown) {
  if (!input || typeof input !== 'object') return
  const { ids, action } = input as Record<string, unknown>
  if (action !== 'retry' && action !== 'ignore' && action !== 'archive' && action !== 'clear') return
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return
  return { action: action as Action, ids: [...new Set<number>(ids)] }
}

function retryBlocker(job: JobRow): string | undefined {
  if (!job.payload || typeof job.payload !== 'object') return '缺少任务参数'
  if (!jobTypes.some(type => type === job.type)) return '已停用的任务类型'
  if (job.userId && getAccountByUserId(job.userId)?.qqAuthState === 'expired') return 'QQ 授权已冻结，请先重新登录或授权'
  const active = db.prepare(`SELECT 1 FROM jobs j JOIN jobs original ON original.id=?
    WHERE j.type=original.type AND j.user_id IS original.user_id AND j.dedupe_key IS original.dedupe_key
    AND (j.status IN ('queued','running') OR (j.id>original.id AND j.status='completed')) LIMIT 1`).get(job.id)
  if (active) return '已有执行中的任务或后续成功记录'
}

export function applyJobAction(input: { action: Action; ids: number[] }) {
  return db.transaction(() => {
    const skipped: Array<{ id: number; reason: string }> = []
    const changed: number[] = []
    for (const id of input.ids) {
      const job = getJob(id)
      if (!job || !(input.action === 'clear' ? isClearableStatus(job.status) : ['failed','warning','skipped'].includes(job.status))) {
        skipped.push({ id, reason: '任务不存在或已处理' })
        continue
      }
      if (input.action === 'clear') {
        db.prepare('DELETE FROM jobs WHERE id=? AND status=?').run(id, job.status)
      } else if (input.action === 'retry') {
        const reason = retryBlocker(job)
        if (reason) {
          skipped.push({ id, reason })
          continue
        }
        // Copy only the stored payload. A successful run closes earlier failures for this subject.
        db.prepare(`INSERT INTO jobs(type,scope,user_id,status,payload_json,dedupe_key)
          SELECT type,scope,user_id,'queued',
            CASE WHEN type='archive.track' AND json_extract(payload_json,'$.reason')='webdav_assets' THEN payload_json WHEN type='archive.track' THEN json_set(json_remove(payload_json,'$.preferredQuality','$.playback','$.replacement'),'$.reason','manual')
            ELSE payload_json END,dedupe_key FROM jobs WHERE id=?`).run(id)
      } else {
        db.prepare('UPDATE jobs SET status=? WHERE id=?').run(input.action === 'archive' ? 'archived' : 'ignored', id)
      }
      changed.push(id)
    }
    return { changed, skipped }
  }).immediate()
}
