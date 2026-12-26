import fs from 'node:fs'
import { NextResponse } from 'next/server'
import { appConfig } from '@/lib/config'
import { listResourceCacheSummary } from '@/lib/cache/resources'
import { db } from '@/lib/db'
import { normalizeDbDateTime } from '@/lib/db/time'
import { jobTypes } from '@/lib/jobs/registry'
import { publicJobError } from '@/lib/jobs/errors'
import { getJobSummary } from '@/lib/jobs/status'
import { getCurrentAccount } from '@/lib/session'
import { parseQQAccessTokenExpiresAt } from '@/lib/qq/account'
import type { AccountRecord } from '@/lib/db/accounts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface CountRow {
  count: number
}

export async function GET() {
  const account = await getCurrentAccount({ verifyQQ: false })
  const isAdmin = account?.role === 'admin'
  const database = checkDatabase()
  const cache = {
    dataDir: checkDirectory(appConfig.dataDir),
    stagingDir: checkDirectory(appConfig.stagingDir),
  }
  const jobs = isAdmin ? getJobStatus() : emptyJobStatus()
  const resourceCache = listResourceCacheSummary()
  const config = {
    missing: [
      ...(!appConfig.lxMusicSourceScript ? ['LX_MUSIC_SOURCE_SCRIPT'] : []),
    ],
    lxMusicSourceScript: Boolean(appConfig.lxMusicSourceScript),
  }

  const ok = database.ok
    && Object.values(cache).every(item => item.exists && item.writable)
    && config.missing.length === 0
    && account?.qqAuthState !== 'expired'

  return NextResponse.json({
    ok,
    checkedAt: new Date().toISOString(),
    account: accountStatus(account),
    database,
    cache,
    jobs,
    resourceCache,
    sync: getSyncStatus(isAdmin, account),
    config,
    permissions: { isAdmin },
  }, { status: ok ? 200 : 503 })
}

const accountStatus = (account: AccountRecord | undefined) => {
  if (!account) {
    return {
      loggedIn: false,
      qqAuthState: 'missing',
      webdavConfigured: false,
      embyGatewayUsername: undefined,
    }
  }

  const hasActiveQQ = account.qqAuthState === 'active'
  return {
    loggedIn: true,
    userId: account.userId,
    username: account.username,
    qqUin: account.qqUin || undefined,
    qqNickname: account.qqNickname,
    qqAuthState: account.qqAuthState,
    accessTokenExpiresAt: parseQQAccessTokenExpiresAt(account.qqCookie),
    qqAuthCheckedAt: account.qqAuthCheckedAt,
    qqAuthError: account.qqAuthError,
    embyGatewayUsername: hasActiveQQ ? account.embyUsername : undefined,
    webdavConfigured: Boolean(account.webdavDsn),
  }
}

const checkDatabase = () => {
  try {
    const tracks = count('tracks')
    const playEvents = count('play_events')
    db.prepare('SELECT 1').get()
    return {
      ok: true,
      url: appConfig.databaseUrl,
      tracks,
      playEvents,
    }
  } catch (error) {
    return {
      ok: false,
      url: appConfig.databaseUrl,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

const checkDirectory = (dirPath: string) => {
  try {
    fs.mkdirSync(dirPath, { recursive: true })
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK)
    const stat = fs.statSync(dirPath)
    return {
      path: dirPath,
      exists: true,
      writable: true,
      isDirectory: stat.isDirectory(),
      entries: stat.isDirectory() ? fs.readdirSync(dirPath).length : 0,
    }
  } catch (error) {
    return {
      path: dirPath,
      exists: fs.existsSync(dirPath),
      writable: false,
      isDirectory: false,
      entries: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

const getJobStatus = () => {
  const summary = getJobSummary()
  return {
    byStatus: {
      queued: summary.queued,
      running: summary.running,
      completed: summary.completed,
      failed: summary.failed,
    },
    recentFailed: summary.recentFailed,
    warnings: summary.warnings,
    byType: summary.byType,
    total: summary.total,
    queued: summary.queued,
    running: summary.running,
    completed: summary.completed,
    failed: summary.failed,
  }
}

const emptyJobStatus = () => ({
  byStatus: {
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
  },
  recentFailed: 0,
  warnings: 0,
  byType: {},
  total: 0,
  queued: 0,
  running: 0,
  completed: 0,
  failed: 0,
})

const count = (tableName: string): number => {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as CountRow
  return row.count
}

const getSyncStatus = (isAdmin: boolean, account: AccountRecord | undefined) => {
  return {
    jobs: Object.fromEntries(jobTypes.map(type => [type, getJobTypeStatus(type, isAdmin, account)])),
    recentFailures: isAdmin ? recentJobFailures(account) : [],
  }
}

const getJobTypeStatus = (type: string, isAdmin: boolean, account: AccountRecord | undefined) => {
  if (!isAdmin) {
    return { total: 0, queued: 0, running: 0, completed: 0, failed: 0 }
  }
  const params: Record<string, unknown> = { type }
  const clauses = ['type = @type']
  if (account?.userId) {
    clauses.push('(user_id = @userId OR scope = \'global\')')
    params.userId = account.userId
  }
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS count, SUM(datetime(updated_at)>=datetime('now','-24 hours')) AS recent
    FROM jobs
    WHERE ${clauses.join(' AND ')}
    GROUP BY status
  `).all(params) as Array<{ status: string; count: number; recent: number }>

  const result = { recentFailed: 0, total: 0, queued: 0, running: 0, completed: 0, failed: 0 }
  for (const row of rows) {
    result.total += row.count
    if (row.status === 'queued') result.queued += row.count
    if (row.status === 'running') result.running += row.count
    if (row.status === 'completed') result.completed += row.count
    if (row.status === 'failed') {
      result.failed += row.count
      result.recentFailed += row.recent
    }
  }
  return result
}

const recentJobFailures = (account: AccountRecord | undefined) => {
  const params: Record<string, unknown> = {}
  const clauses = ["status = 'failed'", "datetime(updated_at) >= datetime('now','-24 hours')"]
  if (account?.userId) {
    clauses.push('(user_id = @userId OR scope = \'global\')')
    params.userId = account.userId
  }
  const rows = db.prepare(`
    SELECT id, type, error, updated_at AS updatedAt
    FROM jobs
    WHERE ${clauses.join(' AND ')}
    ORDER BY updated_at DESC, id DESC
    LIMIT 3
  `).all(params) as Array<{ id: number; type: string; error?: string | null; updatedAt: string }>
  return rows.map(row => ({
    id: row.id,
    type: row.type,
    error: publicJobError(row.error ?? ''),
    updatedAt: normalizeDbDateTime(row.updatedAt),
  }))
}
