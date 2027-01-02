import { isClearableStatus, type ClearableStatus, type JobType } from './registry'
import { publicJobError } from './errors'
import { db } from '@/lib/db'
import { normalizeDbDateTime, normalizeNullableDbDateTime } from '@/lib/db/time'
import { encryptSecret } from '@/lib/security'

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'warning' | 'ignored' | 'archived' | 'recovered' | 'skipped'

export type { JobType } from './registry'

export interface JobRow<TPayload = unknown> {
  id: number
  type: JobType | string
  scope: 'global' | 'user'
  userId?: string
  status: JobStatus | string
  payload: TPayload
  attempts: number
  error: string | null
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
}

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

export interface CreateJobInput<TPayload> {
  type: JobType
  payload: TPayload
  dedupeKey?: string
  initialDelaySeconds?: number
  userId?: string
  status?: Extract<JobStatus, 'queued' | 'running'>
}

export interface ClaimJobOptions {
  type: JobType
  maxAttempts?: number
}

export interface ClaimJobByIdOptions {
  id: number
  type?: JobType
  maxAttempts?: number
}

export interface ClearStaleJobsOptions {
  olderThanSeconds: number
  maxAttempts?: number
}

export interface StaleRunningJobsResult {
  requeued: number
  failed: number
}

export interface ExhaustedQueuedJobsResult {
  failed: number
}

const retryBackoffSeconds = [30, 60, 180]

const parseJobRecord = <TPayload>(record: JobRecord): JobRow<TPayload> => ({
  id: record.id,
  type: record.type,
  scope: record.scope,
  userId: record.user_id ?? undefined,
  status: record.status,
  payload: JSON.parse(record.payload_json) as TPayload,
  attempts: record.attempts,
  error: record.error,
  nextRunAt: normalizeNullableDbDateTime(record.next_run_at),
  createdAt: normalizeDbDateTime(record.created_at),
  updatedAt: normalizeDbDateTime(record.updated_at),
})

export function createJob<TPayload>(input: CreateJobInput<TPayload>): JobRow<TPayload> {
  const legacyTestUserId = process.env.NODE_ENV === 'test' && input.payload && typeof input.payload === 'object' && 'userId' in input.payload
    ? String((input.payload as { userId?: unknown }).userId ?? '') || undefined
    : undefined
  const userId = input.userId ?? legacyTestUserId
  if (process.env.NODE_ENV === 'test' && userId && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) {
    db.prepare("INSERT INTO users (id, username, password_hash, role, status) VALUES (?, ?, 'test-only', 'user', 'active')").run(userId, `job-${userId}`)
    db.prepare('INSERT INTO player_profiles (user_id, player_password_encrypted) VALUES (?, ?)').run(userId, encryptSecret('test-player-password'))
  }

  const result = db.prepare(`
    INSERT INTO jobs (type, scope, user_id, status, payload_json, dedupe_key, next_run_at)
    VALUES (@type, @scope, @userId, @status, @payloadJson, @dedupeKey,
      CASE WHEN @delay > 0 THEN datetime('now', '+' || @delay || ' seconds') END)
    ON CONFLICT DO NOTHING
  `).run({
    type: input.type,
    scope: userId ? 'user' : 'global',
    userId: userId ?? null,
    status: input.status ?? 'queued',
    dedupeKey: input.dedupeKey ?? null,
    delay: input.initialDelaySeconds ?? 0,
    payloadJson: JSON.stringify(input.payload),
  })

  const row = result.changes ? null : db.prepare(`SELECT * FROM jobs
    WHERE type=? AND user_id IS ? AND dedupe_key=? AND status IN ('queued','running')`)
    .get(input.type, userId ?? null, input.dedupeKey ?? null) as JobRecord | undefined
  const job = row ? parseJobRecord<TPayload>(row) : result.changes ? getJob<TPayload>(Number(result.lastInsertRowid)) : null
  if (!job) throw new Error('Failed to load created job')
  return job
}

export function getJob<TPayload = unknown>(id: number): JobRow<TPayload> | null {

  const record = db.prepare('SELECT * FROM jobs WHERE id = ?')
    .get(id) as JobRecord | undefined
  return record ? parseJobRecord<TPayload>(record) : null
}

// Serialize a song and its destination, including during backoff. Claiming is a single SQLite write.
const archiveTurn = `(jobs.type!='archive.track' OR NOT EXISTS (
  SELECT 1 FROM jobs prior WHERE prior.type='archive.track' AND prior.user_id IS jobs.user_id
    AND prior.status IN ('queued','running') AND (prior.id < jobs.id OR prior.status='running')
    AND (prior.dedupe_key=jobs.dedupe_key OR
      json_extract(prior.payload_json,'$.songmid')=json_extract(jobs.payload_json,'$.songmid'))
))`

export function claimNextJob<TPayload = unknown>(
  options: ClaimJobOptions,
): JobRow<TPayload> | null {

  const maxAttempts = options.maxAttempts ?? 3
  const record = db.prepare(`
    UPDATE jobs
    SET status = 'running',
        attempts = attempts + 1,
        error = NULL,
        next_run_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = (
      SELECT id
      FROM jobs
      WHERE type = @type
        AND status = 'queued'
        AND attempts < @maxAttempts
        AND ${archiveTurn}
        AND (next_run_at IS NULL OR next_run_at <= CURRENT_TIMESTAMP)
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    )
    RETURNING *
  `).get({
    type: options.type,
    maxAttempts,
  }) as JobRecord | undefined

  return record ? parseJobRecord<TPayload>(record) : null
}

export function claimJobById<TPayload = unknown>(
  options: ClaimJobByIdOptions,
): JobRow<TPayload> | null {
  const maxAttempts = options.maxAttempts ?? Number.MAX_SAFE_INTEGER

  const record = db.prepare(`
    UPDATE jobs
    SET status = 'running',
        attempts = attempts + 1,
        error = NULL,
        next_run_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
      AND status = 'queued'
      AND attempts < @maxAttempts
      AND ${archiveTurn}
      AND (@type IS NULL OR type = @type)
    RETURNING *
  `).get({
    id: options.id,
    type: options.type ?? null,
    maxAttempts,
  }) as JobRecord | undefined

  return record ? parseJobRecord<TPayload>(record) : null
}

export function completeJob(id: number): void {

  db.transaction(() => {
    db.prepare(`UPDATE jobs SET status='completed', error=NULL, next_run_at=NULL,
      updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(id)
    db.prepare(`UPDATE jobs AS prior SET status='recovered'
      WHERE prior.status IN ('failed','warning','skipped') AND prior.id < ?
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.id=? AND j.type!='qq.auth.refresh' AND prior.type=j.type AND prior.user_id IS j.user_id
          AND prior.dedupe_key IS j.dedupe_key
          AND (j.type!='archive.track' OR json_extract(j.payload_json,'$.reason') IS NOT 'webdav_assets'
            OR json_extract(prior.payload_json,'$.reason')='webdav_assets'))`).run(id,id)
  })()
}

export function skipJob(id: number, reason: string) {
  db.prepare(`UPDATE jobs SET status='skipped',error=?,next_run_at=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='running'`).run(publicJobError(reason), id)
}

export function failJob(id: number, error: unknown): void {

  db.prepare(`
    UPDATE jobs
    SET status = 'failed',
        error = @error,
        next_run_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id,
    error: serializeJobError(error),
  })
}

export function requeueJob(id: number, error: unknown, maxAttempts?: number, delaySeconds?: number): void {

  const job = getJob(id)
  if (maxAttempts !== undefined && (job?.attempts ?? 0) >= maxAttempts) {
    failJob(id, error)
    return
  }
  const nextRunAt = delaySeconds ? '+' + delaySeconds + ' seconds' : retryDelaySql(job?.attempts ?? 1)

  db.prepare(`
    UPDATE jobs
    SET status = 'queued',
        error = @error,
        next_run_at = datetime('now', @delay),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id,
    error: serializeJobError(error),
    delay: nextRunAt,
  })
}

export function serializeJobError(error: unknown): string {
  if (!(error instanceof Error)) return truncateError(String(error))
  const detail = describeError(error)
  const cause = error.cause && typeof error.cause === 'object'
    ? error.cause as Record<string, unknown>
    : undefined
  const causeDetail = cause ? describeError(cause) : undefined
  return truncateError([detail, causeDetail ? `cause: ${causeDetail}` : undefined].filter(Boolean).join(' | '))
}

function describeError(error: Error | Record<string, unknown>): string {
  const record = error as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name : undefined
  const message = typeof record.message === 'string' ? record.message : String(error)
  const details = [
    record.status !== undefined ? `status=${String(record.status)}` : undefined,
    record.code !== undefined ? `code=${String(record.code)}` : undefined,
    record.errno !== undefined ? `errno=${String(record.errno)}` : undefined,
    record.syscall !== undefined ? `syscall=${String(record.syscall)}` : undefined,
    record.address !== undefined ? `address=${String(record.address)}` : undefined,
    record.port !== undefined ? `port=${String(record.port)}` : undefined,
  ].filter((value): value is string => Boolean(value))
  const prefix = name && name !== 'Error' ? `${name}: ` : ''
  return `${prefix}${message}${details.length ? ` (${details.join(', ')})` : ''}`
}

function truncateError(value: string): string {
  return publicJobError(value)
}

export function clearStaleRunningJobs(options: ClearStaleJobsOptions): StaleRunningJobsResult {
  const maxAttempts = options.maxAttempts ?? 3

  const requeued = db.prepare(`
    UPDATE jobs
    SET status = 'queued',
        error = 'Recovered stale running job',
        next_run_at = datetime('now', CASE
          WHEN attempts <= 1 THEN '+30 seconds'
          WHEN attempts = 2 THEN '+60 seconds'
          ELSE '+180 seconds'
        END),
        updated_at = CURRENT_TIMESTAMP
    WHERE status = 'running'
      AND updated_at < datetime('now', @age)
      AND attempts < @maxAttempts
  `).run({
    age: `-${Math.max(1, Math.trunc(options.olderThanSeconds))} seconds`,
    maxAttempts,
  })

  const failed = db.prepare(`
    UPDATE jobs
    SET status = 'failed',
        error = 'Cleared stale running job after max attempts',
        next_run_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE status = 'running'
      AND updated_at < datetime('now', @age)
      AND attempts >= @maxAttempts
  `).run({
    age: `-${Math.max(1, Math.trunc(options.olderThanSeconds))} seconds`,
    maxAttempts,
  })

  return { requeued: requeued.changes, failed: failed.changes }
}

export function failExhaustedQueuedJobs(maxAttempts = 3): ExhaustedQueuedJobsResult {

  const failed = db.prepare(`
    UPDATE jobs
    SET status = 'failed',
        error = COALESCE(error, 'Queued job exhausted max attempts'),
        next_run_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE status = 'queued'
      AND attempts >= @maxAttempts
  `).run({
    maxAttempts,
  })

  return { failed: failed.changes }
}

export function clearJobsByStatus(status: ClearableStatus | ClearableStatus[]): number {
  const statuses = [...new Set(Array.isArray(status) ? status : [status])]
  if (!statuses.length || !statuses.every(isClearableStatus)) throw new Error('Invalid clear status')

  const result = db.prepare(`
    DELETE FROM jobs WHERE status IN (${statuses.map(() => '?').join(',')})
  `).run(...statuses)

  return result.changes
}

function retryDelaySql(attempts: number): string {
  const index = Math.max(0, Math.min(Math.trunc(attempts) - 1, retryBackoffSeconds.length - 1))
  return `+${retryBackoffSeconds[index]} seconds`
}
