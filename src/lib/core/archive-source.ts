import { db } from '@/lib/db'
import { createJob, type JobRow } from '@/lib/jobs'
import { preferredQualities } from '@/lib/quality'
import { decryptSecret, encryptSecret } from '@/lib/security'
import type { ResolvedMusicUrl } from '@/lib/types'
import type { ArchiveTrackJobPayload } from './archive'
import { ArchiveFailure } from './archive-errors'

type Source = { target: string; resolved: ResolvedMusicUrl; refreshed: boolean }

export function queueArchive(payload: ArchiveTrackJobPayload, dedupeKey: string, source?: ResolvedMusicUrl) {
  const { userId } = payload
  if (source && (source.songmid !== payload.songmid || source.source !== payload.source)) return false
  if (!source && payload.reason !== 'manual') return false
  return db.transaction(() => {
    const job = createJob({ type: 'archive.track', userId, dedupeKey, payload })
    if (!source) return true
    const existing = job.payload.preferredQuality
    const rank = preferredQualities.indexOf(source.quality)
    if (job.payload.reason === 'manual' || job.payload.songmid !== payload.songmid) return false
    if (existing && (preferredQualities.indexOf(existing) < rank ||
      (existing === source.quality && job.status === 'running'))) return false
    const sealed = encryptSecret(JSON.stringify({ target: payload.target, resolved: source, refreshed: false }))
    db.prepare(`UPDATE jobs SET archive_source=?, payload_json=?,
      next_run_at=CASE WHEN status='queued' THEN NULL ELSE next_run_at END,
      updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(sealed, JSON.stringify(payload), job.id)
    return true
  }).immediate()
}

// A running upload owns its original input. Finish it before processing a higher
// quality received in the meantime. The worker calls this inside its commit lock.
export function resumeArchiveUpgrade(job: JobRow) {
  if (job.type !== 'archive.track') return false
  const quality = (job.payload as ArchiveTrackJobPayload).preferredQuality
  return db.prepare(`UPDATE jobs SET status='queued', attempts=0, next_run_at=NULL,
    error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND attempts=?
    AND archive_source IS NOT NULL AND json_extract(payload_json,'$.preferredQuality') IS NOT ?`)
    .run(job.id, job.attempts, quality ?? null).changes > 0
}

export function readArchiveSource(job: JobRow) {
  const payload = job.payload as ArchiveTrackJobPayload
  const row = db.prepare("SELECT archive_source FROM jobs WHERE id=? AND status='running' AND attempts=?")
    .get(job.id, job.attempts) as {archive_source: string | null} | undefined
  let sealed = row?.archive_source
  if (!row) throw new ArchiveFailure('转存任务已变更', false)
  if (!sealed) {
    if (payload.reason === 'playback_completed' && payload.preferredQuality) {
      throw new ArchiveFailure('播放地址不可用，请重新播放', false)
    }
    return
  }
  const state: Source = JSON.parse(decryptSecret(sealed))
  const { resolved } = state
  if (state.target !== payload.target || resolved.source !== payload.source || resolved.songmid !== payload.songmid) {
    throw new ArchiveFailure('播放来源与转存目标不匹配', false)
  }
  return {
    resolved, refreshed: state.refreshed,
    // Spend the single fallback before contacting LX, even across worker retries.
    markRefreshed(replacement = resolved) {
      const next = encryptSecret(JSON.stringify({ ...state, refreshed: true, resolved: replacement }))
      const changed = db.prepare(`UPDATE jobs SET archive_source=? WHERE id=? AND attempts=?
        AND status='running' AND archive_source=?`).run(next, job.id, job.attempts, sealed)
      if (!changed.changes) throw new ArchiveFailure('转存任务已变更', false)
      sealed = next
    },
  }
}
