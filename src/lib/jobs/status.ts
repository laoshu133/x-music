import { authorizationAlerts } from '@/lib/core/job-alerts'
import { jobStatusGroups } from './registry'
import { db } from '@/lib/db'
import { normalizeDbDateTime, normalizeNullableDbDateTime } from '@/lib/db/time'
import type { JobRow, JobStatus } from '@/lib/jobs'

interface JobRecord {
  id: number
  type: string
  scope: 'global' | 'user'
  user_id: string | null
  status: string
  payload_json: string
  attempts: number
  error: string | null
  next_run_at: string | null
  created_at: string
  updated_at: string
}

export interface JobSummary {
  recentCompleted: number
  authorizationAlerts: ReturnType<typeof authorizationAlerts>
  recentFailed: number
  warnings: number
  total: number
  queued: number
  running: number
  completed: number
  failed: number
  byType: Record<string, Record<string, number>>
}

export function listJobs(input: {
  status?: JobStatus | string
  type?: string
  offset?: number
  limit?: number
} = {}): JobRow[] {
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  if (input.status === 'attention') {
    clauses.push("(status='failed' OR (status='warning' AND type!='qq.auth.refresh'))")
  } else if (input.status === 'active' || input.status === 'history') {
    const statuses = jobStatusGroups[input.status]
    clauses.push('status IN (' + statuses.map((status, i) => {
      params['state' + i] = status
      return '@state' + i
    }).join(',') + ')')
  } else if (input.status) {
    clauses.push('status = @status')
    params.status = input.status
  }
  if (input.type) {
    clauses.push('type = @type')
    params.type = input.type
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200)
  const rows = db.prepare(`
    SELECT *
    FROM jobs
    ${where}
    ORDER BY
      CASE status
        WHEN 'running' THEN 0
        WHEN 'queued' THEN 1
        WHEN 'failed' THEN 2
        WHEN 'warning' THEN 3
        WHEN 'skipped' THEN 4
        WHEN 'completed' THEN 5
        ELSE 6
      END,
      updated_at DESC,
      id DESC
    LIMIT @limit OFFSET @offset
  `).all({ ...params, limit, offset: input.offset ?? 0 }) as JobRecord[]

  return rows.map(parseJobRecord)
}

export function getJobDetail(id: number): JobRow | null {
  const row = db.prepare(`
    SELECT *
    FROM jobs
    WHERE id = ?
  `).get(id) as JobRecord | undefined

  return row ? parseJobRecord(row) : null
}

export function getJobSummary(): JobSummary {
  const rows = db.prepare(`
    SELECT type, status, COUNT(*) AS count,
      SUM(datetime(updated_at) >= datetime('now','-24 hours')) AS recent
    FROM jobs
    GROUP BY type, status
  `).all() as Array<{ type: string; status: string; count: number; recent: number }>

  const alerts = authorizationAlerts()
  const summary: JobSummary = {
    recentCompleted: 0,
    authorizationAlerts: alerts,
    recentFailed: 0,
    warnings: alerts.length,
    total: 0,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    byType: {},
  }

  for (const row of rows) {
    if (row.status === 'failed') summary.recentFailed += row.recent
    if (row.status === 'warning' && row.type !== 'qq.auth.refresh') summary.warnings += row.count
    if (row.status === 'completed') summary.recentCompleted += row.recent
    summary.total += row.count
    if (row.status === 'queued') summary.queued += row.count
    if (row.status === 'running') summary.running += row.count
    if (row.status === 'completed') summary.completed += row.count
    if (row.status === 'failed') summary.failed += row.count
    summary.byType[row.type] ??= {}
    summary.byType[row.type]![row.status] = row.count
  }

  return summary
}

function parseJobRecord(record: JobRecord): JobRow {
  return {
    id: record.id,
    type: record.type,
    scope: record.scope,
    userId: record.user_id ?? undefined,
    status: record.status,
    payload: JSON.parse(record.payload_json) as unknown,
    attempts: record.attempts,
    error: record.error,
    nextRunAt: normalizeNullableDbDateTime(record.next_run_at),
    createdAt: normalizeDbDateTime(record.created_at),
    updatedAt: normalizeDbDateTime(record.updated_at),
  }
}
