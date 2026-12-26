import { canRenew, expiryMs, nextRenewalAt, warningWindow } from './renewal'
import { db } from '@/lib/db'
import { qqAuthorizationState } from '@/lib/core/account-scope'
import {
  getAccountByUserId,
  updateAccountQQCookie,
  type AccountRecord,
} from '@/lib/db/accounts'
import { logServiceEvent } from '@/lib/request-log'
import { parseQQAccessTokenExpiresAt, parseQQMusickeyCreatedAt } from '@/lib/qq/account'
import { QQMusicError } from '@/lib/qq/http'
import { refreshQQMusickey, type QQMusickeyRefreshResult } from '@/lib/qq/session-refresh'

const defaultRefreshWindowMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_WINDOW_MS ?? 7 * 24 * 60 * 60 * 1000)
const defaultRefreshMinIntervalMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_MIN_INTERVAL_MS ?? 6 * 60 * 60 * 1000)
const defaultRefreshMaxAgeMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_MAX_AGE_MS ?? 24 * 60 * 60 * 1000)
const lastRefreshAttemptByUser = new Map<string, number>()

export interface QQAuthorizationRefreshResult {
  account: AccountRecord
  attempted: boolean
  refreshed: boolean
  error?: unknown
}

export interface AccountQQAuthorizationRefreshResult {
  account: AccountRecord
  result: QQMusickeyRefreshResult
}

const refreshing = new Map<string, { cookie: string; pending: Promise<AccountQQAuthorizationRefreshResult> }>()

export function refreshAccountQQAuthorization(account: AccountRecord) {
  const current = refreshing.get(account.userId)
  if (current?.cookie === account.qqCookie) return current.pending
  const pending = renew(account).catch(error => {
    db.transaction(() => {
      const current = getAccountByUserId(account.userId)
      if (current?.qqCookie === account.qqCookie) saveRenewal(current, true)
    }).immediate()
    throw error
  }).finally(() => {
    if (refreshing.get(account.userId)?.pending === pending) refreshing.delete(account.userId)
  })
  refreshing.set(account.userId, { cookie: account.qqCookie, pending })
  return pending
}

async function renew(
  account: AccountRecord,
): Promise<AccountQQAuthorizationRefreshResult> {
  const result = await refreshQQMusickey({ cookie: account.qqCookie })
  if (result.uin !== account.qqUin) {
    throw new QQMusicError('QQ authorization refresh returned a different account', 409, {
      expectedUin: account.qqUin,
      actualUin: result.uin,
    })
  }
  const refreshedAccount = db.transaction(() => {
    const current = getAccountByUserId(account.userId)
    if (!current || current.qqCookie !== account.qqCookie || current.qqUin !== result.uin) {
      throw new QQMusicError('QQ authorization changed during refresh', 409)
    }
    const state = qqAuthorizationState(result.uin, result.cookie, 'active')
    if (state !== 'active' || (current.qqAuthState === 'expired' &&
      (result.upstreamCode !== 0 || !(result.keyRefreshed || (result.accessTokenExpiresAt && result.tokenRefreshed))))) {
      throw new QQMusicError('QQ 音乐授权已过期，请在首页重新授权。', 401, { code: 'QQ_AUTH_EXPIRED' })
    }
    const updated = updateAccountQQCookie(account.userId, result.cookie)!
    const before = expiryMs(account.qqCookie)
    const after = expiryMs(updated.qqCookie)
    saveRenewal(updated, after - Date.now() <= warningWindow && after <= before)
    return getAccountByUserId(account.userId)!
  }).immediate()
  return {
    account: refreshedAccount,
    result,
  }
}

function saveRenewal(account: AccountRecord, failed: boolean) {
  const due = canRenew(account.qqCookie) ? nextRenewalAt(expiryMs(account.qqCookie), Date.now(), failed) : null
  db.prepare('UPDATE qq_renewals SET due_at=?,failed=? WHERE user_id=?').run(due, Number(failed), account.userId)
}

// A new binding starts with due_at=0. Plan it locally without contacting QQ.
export function dueRenewals(now = Date.now()) {
  const rows = db.prepare(`SELECT r.user_id,r.due_at FROM qq_renewals r JOIN users u ON u.id=r.user_id
    WHERE r.due_at<=? AND u.status='active'
    AND NOT EXISTS (SELECT 1 FROM qq_auth_attempts a WHERE a.user_id=r.user_id
      AND julianday(a.expires_at)>julianday('now'))
    ORDER BY r.due_at`).all(now) as { user_id: string; due_at: number }[]
  const due: string[] = []
  for (const row of rows) {
    if (row.due_at !== 0) { due.push(row.user_id); continue }
    db.transaction(() => {
      const account = getAccountByUserId(row.user_id)
      if (!account) return
      const deadline = expiryMs(account.qqCookie)
      const checked = Date.parse(account.qqAuthCheckedAt ?? '') || now
      const next = !canRenew(account.qqCookie) ? null :
        account.qqAuthState === 'expired' || deadline - now <= warningWindow ? now : nextRenewalAt(deadline, checked)
      const changed = db.prepare('UPDATE qq_renewals SET due_at=? WHERE user_id=? AND due_at=0').run(next, row.user_id)
      if (changed.changes && next !== null && next <= now) due.push(row.user_id)
    }).immediate()
  }
  return due
}

export async function refreshAccountQQAuthorizationIfNeeded(
  account: AccountRecord,
  options: {
    force?: boolean
    refreshWindowMs?: number
    minIntervalMs?: number
    maxAgeMs?: number
  } = {},
): Promise<QQAuthorizationRefreshResult> {
  const decision = getAccountQQAuthorizationRefreshDecision(account, options)
  if (!decision.shouldRefresh) {
    logRefreshSkipped(account, decision)
    return { account, attempted: false, refreshed: false }
  }

  lastRefreshAttemptByUser.set(account.userId, Date.now())
  try {
    const refreshed = await refreshAccountQQAuthorization(account)
    logServiceEvent('qq_auth_refresh_completed', {
      userId: account.userId,
      reason: decision.reason,
      changed: refreshed.result.changed,
      keyRefreshed: refreshed.result.keyRefreshed,
      tokenRefreshed: refreshed.result.tokenRefreshed,
      noRefreshNeeded: refreshed.result.noRefreshNeeded,
      upstreamCode: refreshed.result.upstreamCode,
      keyExpiresIn: refreshed.result.keyExpiresIn,
      needRefreshKeyIn: refreshed.result.needRefreshKeyIn,
      accessTokenExpiresAt: refreshed.result.accessTokenExpiresAt,
    })
    return {
      account: refreshed.account,
      attempted: true,
      refreshed: refreshed.result.changed,
    }
  } catch (error) {
    if (options.force) throw error
    logServiceEvent('qq_auth_refresh_failed', {
      userId: account.userId,
      reason: decision.reason,
      error: error instanceof Error ? error.message : String(error),
      status: error instanceof QQMusicError ? error.status : undefined,
      payload: summarizeRefreshErrorPayload(error),
    }, 'error')
    return {
      account,
      attempted: true,
      refreshed: false,
      error,
    }
  }
}

export function shouldRefreshAccountQQAuthorization(
  account: AccountRecord,
  options: {
    force?: boolean
    refreshWindowMs?: number
    minIntervalMs?: number
    maxAgeMs?: number
  } = {},
): boolean {
  return getAccountQQAuthorizationRefreshDecision(account, options).shouldRefresh
}

export interface QQAuthorizationRefreshDecision {
  shouldRefresh: boolean
  reason:
    | 'force'
    | 'expired'
    | 'missing-musickey'
    | 'near-access-token-expiry'
    | 'session-age'
    | 'outside-refresh-window'
    | 'recently-attempted'
    | 'fresh-session'
  accessTokenExpiresAt?: string
  musickeyCreatedAt?: string
  ageBasis?: 'musickey-created-at' | 'last-login-at' | 'updated-at' | 'created-at'
  ageMs?: number
  msUntilExpiry?: number
  nextAllowedAt?: string
}

export function getAccountQQAuthorizationRefreshDecision(
  account: AccountRecord,
  options: {
    force?: boolean
    refreshWindowMs?: number
    minIntervalMs?: number
    maxAgeMs?: number
  } = {},
): QQAuthorizationRefreshDecision {
  if (options.force) return { shouldRefresh: true, reason: 'force' }
  if (account.qqAuthState === 'expired') return { shouldRefresh: false, reason: 'expired' }
  if (!account.qqmusicKey) return { shouldRefresh: false, reason: 'missing-musickey' }

  const now = Date.now()
  const minIntervalMs = options.minIntervalMs ?? defaultRefreshMinIntervalMs
  const lastAttemptAt = lastRefreshAttemptByUser.get(account.userId)
  const deadline = Date.parse(parseQQAccessTokenExpiresAt(account.qqCookie) ?? '')
  const interval = deadline - now <= 86400000 ? Math.min(minIntervalMs, 7200000) : minIntervalMs
  if (lastAttemptAt && now - lastAttemptAt < interval) {
    return {
      shouldRefresh: false,
      reason: 'recently-attempted',
      nextAllowedAt: new Date(lastAttemptAt + interval).toISOString(),
    }
  }

  const expiresAt = parseQQAccessTokenExpiresAt(account.qqCookie)
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : NaN
  const refreshWindowMs = options.refreshWindowMs ?? defaultRefreshWindowMs
  const age = getAccountQQAuthorizationAge(account, now)
  const maxAgeMs = options.maxAgeMs ?? defaultRefreshMaxAgeMs
  if (Number.isFinite(expiresAtMs)) {
    const msUntilExpiry = expiresAtMs - now
    if (msUntilExpiry <= refreshWindowMs) {
      return {
        shouldRefresh: true,
        reason: 'near-access-token-expiry',
        accessTokenExpiresAt: expiresAt,
        msUntilExpiry,
      }
    }
    if (age && age.ageMs >= maxAgeMs) {
      return {
        shouldRefresh: true,
        reason: 'session-age',
        accessTokenExpiresAt: expiresAt,
        musickeyCreatedAt: age.musickeyCreatedAt,
        ageBasis: age.basis,
        ageMs: age.ageMs,
        msUntilExpiry,
      }
    }

    return {
      shouldRefresh: false,
      reason: 'outside-refresh-window',
      accessTokenExpiresAt: expiresAt,
      msUntilExpiry,
    }
  }

  if (age && age.ageMs >= maxAgeMs) {
    return {
      shouldRefresh: true,
      reason: 'session-age',
      musickeyCreatedAt: age.musickeyCreatedAt,
      ageBasis: age.basis,
      ageMs: age.ageMs,
    }
  }

  return {
    shouldRefresh: false,
    reason: 'fresh-session',
    musickeyCreatedAt: age?.musickeyCreatedAt,
    ageBasis: age?.basis,
    ageMs: age?.ageMs,
  }
}

function logRefreshSkipped(account: AccountRecord, decision: QQAuthorizationRefreshDecision): void {
  if (!['1', 'true', 'on', 'yes'].includes(process.env.X_MUSIC_QQ_AUTH_REFRESH_LOG_SKIPS?.trim().toLowerCase() ?? '')) return
  logServiceEvent('qq_auth_refresh_skipped', {
    userId: account.userId,
    reason: decision.reason,
    accessTokenExpiresAt: decision.accessTokenExpiresAt,
    musickeyCreatedAt: decision.musickeyCreatedAt,
    ageBasis: decision.ageBasis,
    ageMs: decision.ageMs,
    msUntilExpiry: decision.msUntilExpiry,
    nextAllowedAt: decision.nextAllowedAt,
  })
}

function getAccountQQAuthorizationAge(account: AccountRecord, now: number): {
  basis: QQAuthorizationRefreshDecision['ageBasis']
  ageMs: number
  musickeyCreatedAt?: string
} | undefined {
  const musickeyCreatedAt = parseQQMusickeyCreatedAt(account.qqCookie)
  const candidates: Array<{ basis: NonNullable<QQAuthorizationRefreshDecision['ageBasis']>; value?: string }> = [
    { basis: 'musickey-created-at', value: musickeyCreatedAt },
    { basis: 'last-login-at', value: account.lastLoginAt },
    { basis: 'updated-at', value: account.updatedAt },
  ]

  const latest = candidates
    .flatMap(candidate => {
      if (!candidate.value) return []
      const time = Date.parse(candidate.value)
      return Number.isFinite(time) ? [{ ...candidate, time }] : []
    })
    .sort((left, right) => right.time - left.time)[0]
  if (latest) {
    return {
      basis: latest.basis,
      ageMs: Math.max(0, now - latest.time),
      musickeyCreatedAt,
    }
  }

  return undefined
}

function summarizeRefreshErrorPayload(error: unknown): unknown {
  if (!(error instanceof QQMusicError) || !error.payload || typeof error.payload !== 'object') return undefined
  const payload = error.payload as Record<string, unknown>
  return {
    code: payload.code,
    actionable: payload.actionable,
    traceid: payload.traceid,
  }
}
