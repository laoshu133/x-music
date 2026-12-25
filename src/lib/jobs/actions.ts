import fs from 'node:fs'
import { db } from '@/lib/db'
import { hasReadyLocalMediaForWebdav } from '@/lib/webdav/sync'
import { getJob, type JobRow } from './index'

type Payload = { source?: string; songmid?: string; trackFileId?: number; rawPath?: string }
type Action = 'retry' | 'ignore' | 'archive'

export function parseJobAction(input: unknown) {
  if (!input || typeof input !== 'object') return
  const { ids, action } = input as Record<string, unknown>
  if (action !== 'retry' && action !== 'ignore' && action !== 'archive') return
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return
  return { action: action as Action, ids: [...new Set<number>(ids)] }
}

function retryBlocker(job: JobRow<Payload>): string | undefined {
  if (!job.payload || typeof job.payload !== 'object') return '缺少任务参数'
  const { source, songmid, trackFileId, rawPath } = job.payload
  const key = job.type === 'tag_track_file' ? trackFileId : songmid
  if (!['archive_track','sync_webdav_track','tag_track_file','cleanup_track_cache','cleanup_resource_cache','refresh_um_crypto'].includes(job.type)) return '已停用的任务类型'
  if (['sync_webdav_track','archive_track'].includes(job.type) && (!songmid || !source)) return '缺少曲目参数'
  if (job.type === 'sync_webdav_track') {
    const row = db.prepare(`SELECT t.id FROM tracks t JOIN user_emby_profiles p ON p.user_id=?
      JOIN users u ON u.id=p.user_id WHERE u.status='active' AND length(p.source_webdav_dsn)>0
      AND t.source=? AND t.songmid=?`).get(job.userId ?? null, source, songmid) as { id: number } | undefined
    if (!row || !hasReadyLocalMediaForWebdav(row.id)) return '请先确认 WebDAV 配置和本地音频已就绪'
  }
  if (job.type === 'tag_track_file' && (!rawPath || !fs.existsSync(rawPath) ||
      !db.prepare("SELECT 1 FROM track_files WHERE id=? AND raw_path=? AND status!='ready'").get(trackFileId, rawPath))) {
    return '原文件不可用或已整理'
  }
  const active = db.prepare(`SELECT 1 FROM jobs WHERE type=? AND user_id IS ?
    AND (status IN ('queued','running') OR (id>? AND status='completed'))
    AND (CASE WHEN type='tag_track_file' THEN json_extract(payload_json,'$.trackFileId')
      ELSE json_extract(payload_json,'$.songmid') END) IS ?
    AND json_extract(payload_json,'$.source') IS ? LIMIT 1`)
    .get(job.type, job.userId ?? null, job.id, key ?? null, source ?? null)
  if (active) return '已有执行中的任务或后续成功记录'
}

export function applyJobAction(input: { action: Action; ids: number[] }) {
  return db.transaction(() => {
    const skipped: Array<{ id: number; reason: string }> = []
    const changed: number[] = []
    for (const id of input.ids) {
      const job = getJob<Payload>(id)
      if (!job || !['failed','warning','skipped'].includes(job.status)) {
        skipped.push({ id, reason: '任务不存在或已处理' })
        continue
      }
      if (input.action === 'retry') {
        const reason = retryBlocker(job)
        if (reason) {
          skipped.push({ id, reason })
          continue
        }
        // Copy only the stored payload. A successful run closes earlier failures for this subject.
        db.prepare(`INSERT INTO jobs(type,scope,user_id,status,payload_json)
          SELECT type,scope,user_id,'queued',payload_json FROM jobs WHERE id=?`).run(id)
      } else {
        db.prepare('UPDATE jobs SET status=? WHERE id=?').run(input.action === 'archive' ? 'archived' : 'ignored', id)
      }
      changed.push(id)
    }
    return { changed, skipped }
  }).immediate()
}
