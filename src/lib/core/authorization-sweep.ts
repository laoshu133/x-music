import { randomInt } from 'node:crypto'
import { db } from '@/lib/db'
import { getAccountByUserId, listAccounts } from '@/lib/db/accounts'
import { createJob } from '@/lib/jobs'
import { logServiceEvent } from '@/lib/request-log'
import { accountScope } from './account-scope'
import { refreshAccountQQAuthorization } from './qq-authorization'
import { canRenew } from './renewal'

export interface SweepAccount {
  userId: string
  scope: string
  username: string
  result?: '已过期' | '续期未完成' | '已更新' | '无需更新' | '需手动授权' | '正在授权，已跳过' | '账号已变更，已跳过'
  checkedAt?: string
}

export function scheduleAuthorizationSweep() {
  // Remember the last round even when an administrator clears completed jobs.
  const last = db.prepare("SELECT value FROM app_meta WHERE key='qq.sweep.last'").pluck().get()
  if (Number(last) > Date.now() - 86400000) return
  return db.transaction(() => {
    const latest = db.prepare(`SELECT MAX(ts) FROM (
      SELECT CAST(value AS INTEGER) ts FROM app_meta WHERE key='qq.sweep.last'
      UNION ALL SELECT unixepoch(MAX(created_at))*1000 FROM jobs WHERE type='qq.auth.refresh'
    )`).pluck().get() as number | null
    const due = !latest || latest <= Date.now() - 86400000
    if (due && !db.prepare(`SELECT 1 FROM qq_authorizations q JOIN users u ON u.id=q.user_id
      WHERE u.status='active' AND q.qq_uin<>'' LIMIT 1`).get()) return
    // Jitter execution, not the daily scheduling anchor. Only a new row gets a new delay.
    const job = due ? createJob({
      type: 'qq.auth.refresh', payload: {}, dedupeKey: 'scheduled',
      initialDelaySeconds: randomInt(60, 1801),
    }) : undefined
    db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES ('qq.sweep.last',?)")
      .run(String(job ? Date.now() : latest))
    return job
  }).immediate()
}

function participants(): SweepAccount[] {
  return listAccounts().filter(a => a.status === 'active' && a.qqAuthState !== 'missing')
    .map(a => ({ userId: a.userId, username: a.username, scope: accountScope(a) }))
}

// Yield the queue after each upstream call. Local checks need no throttle.
export async function sweepQQAuthorizations(accounts = participants()) {
  let requested = false
  for (const row of accounts) {
    if (row.result) continue
    const account = getAccountByUserId(row.userId)
    if (!account || account.status !== 'active' || account.qqAuthState === 'missing' || accountScope(account) !== row.scope) {
      row.result = '账号已变更，已跳过'
    } else if (db.prepare(`SELECT 1 FROM qq_auth_attempts WHERE user_id=?
      AND julianday(expires_at)>julianday('now')`).get(row.userId)) {
      row.result = '正在授权，已跳过'
    } else if (!canRenew(account.qqCookie)) {
      row.result = account.qqAuthState === 'expired' ? '已过期' : '需手动授权'
    } else {
      if (requested) return { accounts, delay: randomInt(60, 601) }
      requested = true
      try {
        const updated = await refreshAccountQQAuthorization(account)
        row.result = updated.account.qqRenewalFailed ? '续期未完成' : updated.result.changed ? '已更新' : '无需更新'
      } catch {
        const current = getAccountByUserId(row.userId)
        row.result = !current || accountScope(current) !== row.scope ? '账号已变更，已跳过'
          : current.qqAuthState === 'expired' ? '已过期' : '续期未完成'
      }
    }
    row.checkedAt = new Date().toISOString()
  }
  const expired = accounts.filter(a => a.result === '已过期').length
  const failed = accounts.filter(a => a.result === '续期未完成').length
  if (expired || failed || healthySweepLogsEnabled()) {
    logServiceEvent('qq_auth_sweep_completed', { checked: accounts.length, expired, failed }, failed ? 'error' : 'info')
  }
  const warning = expired || failed ? `QQ 授权已过期 ${expired} 个，续期未完成 ${failed} 个。请在首页重新授权。` : undefined
  return { accounts, warning }
}

function healthySweepLogsEnabled(): boolean {
  return ['1', 'true', 'on', 'yes'].includes(process.env.X_MUSIC_QQ_AUTH_SWEEP_LOG_HEALTHY?.trim().toLowerCase() ?? '')
}
