import { createHash } from 'node:crypto'
import { applyJobAction, parseJobAction } from '@/lib/jobs/actions'
import { publicJobError } from '@/lib/jobs/errors'
import { listJobs, getJobDetail, getJobSummary } from '@/lib/jobs/status'
import { clearJobsByStatus } from '@/lib/jobs'
import type { JobRow, JobStatus } from '@/lib/jobs'
import { requireAdmin } from '@/lib/admin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const forbidden = await requireAdmin()
  if (forbidden) return forbidden

  const url = new URL(request.url)
  const status = url.searchParams.get('status') ?? undefined
  const type = url.searchParams.get('type') ?? undefined
  const id = url.searchParams.get('id')
  const offset = Number(url.searchParams.get('offset') ?? 0)
  const limit = Number(url.searchParams.get('limit') ?? 100)

  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    return Response.json({ error: 'Invalid page' }, { status: 400 })
  }
  if (id) {
    const jobId = Number(id)
    if (!Number.isInteger(jobId) || jobId <= 0) {
      return Response.json({ error: 'Invalid job id' }, { status: 400 })
    }
    const job = getJobDetail(jobId)
    if (!job) return Response.json({ error: 'Job not found' }, { status: 404 })
    return Response.json({ item: serializeJob(job) })
  }

  return Response.json({
    summary: getJobSummary(),
    items: listJobs({ status, type, limit, offset }).map(serializeJob),
  })
}

export async function POST(request: Request): Promise<Response> {
  const forbidden = await requireAdmin()
  if (forbidden) return forbidden
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    return Response.json({ error: '需要 JSON 请求' }, { status: 415 })
  }
  const input = parseJobAction(await request.json().catch(() => null))
  if (!input) return Response.json({ error: '无效的任务操作' }, { status: 400 })
  return Response.json(applyJobAction(input))
}

export async function DELETE(request: Request): Promise<Response> {
  const forbidden = await requireAdmin()
  if (forbidden) return forbidden

  const url = new URL(request.url)
  const status = url.searchParams.get('status')
  if (status !== 'failed' && status !== 'completed') {
    return Response.json({ error: 'Invalid clear status' }, { status: 400 })
  }

  const deleted = clearJobsByStatus(status as Extract<JobStatus, 'completed' | 'failed'>)
  return Response.json({
    deleted,
    summary: getJobSummary(),
    items: listJobs({ limit: 100 }).map(serializeJob),
  })
}

function serializeJob(job: JobRow) {
  const payload = (job.payload ?? {}) as Record<string, unknown>
  const song = payload.musicInfo as Record<string, unknown> | undefined
  const error = job.error ? publicJobError(job.error) : null
  const subject = job.type === 'tag_track_file' ? payload.trackFileId : payload.songmid
  const group = createHash('sha256').update(JSON.stringify([
    job.type, job.userId, job.status, payload.source, subject, error,
  ])).digest('hex')
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    group,
    error,
    nextRunAt: job.nextRunAt,
    payload: {
      name: song?.name ?? payload.title, singer: song?.singer ?? payload.artist,
      quality: payload.quality ?? payload.preferredQuality, reason: payload.reason,
      source: payload.source, songmid: payload.songmid, trackFileId: payload.trackFileId,
    },
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  }
}
