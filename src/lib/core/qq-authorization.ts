import { canRenew, expiryMs, warningWindow } from './renewal'
import { db } from '@/lib/db'
import { qqAuthorizationState } from '@/lib/core/account-scope'
import {
  getAccountByUserId,
  markAccountQQAuthExpired,
  updateAccountQQCookie,
  type AccountRecord,
} from '@/lib/db/accounts'
import { logServiceEvent } from '@/lib/request-log'
import { parseQQAccessTokenExpiresAt, parseQQMusickeyCreatedAt } from '@/lib/qq/account'
import { QQMusicError } from '@/lib/qq/http'
import { refreshQQMusickey, type QQMusickeyRefreshResult } from '@/lib/qq/session-refresh'

const defaultRefreshWindowMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_WINDOW_MS ?? 7 * 24 * 60 * 60 * 1000)
const defaultRefreshMinIntervalMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_MIN_INTERVAL_MS ?? 6 * 60 * 60 * 1000)
const defaultRefreshMaxAgeMs = Number(process.env.QQ_AUTH_AUTO_REFRESH_MAX_AGE_MS ?? 48 * 60 * 60 * 1000)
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

// Only an explicit XMusic sign-in may probe a frozen binding. Rebinding QR/cookie
// credentials has its own path and resets the state without using an old cookie.
export async function reactivateOnLogin(userId: string) {
  const account = getAccountByUserId(userId)
  if (account?.status !== 'active' || account.qqAuthState !== 'expired' || !canRenew(account.qqCookie)) return
  try {
    await refreshAuthorization(account)
  } catch {
    logServiceEvent('qq_login_reactivation_failed', { userId }, 'error')
  }
}

export function freezeAuthorization(account: AccountRecord) {
  db.transaction(() => {
    const current = getAccountByUserId(account.userId)
    if (!current || current.qqCookie !== account.qqCookie || current.qqUin !== account.qqUin) return
    markAccountQQAuthExpired(account.userId, 'QQ 授权失效，已暂停音乐服务')
    db.prepare("UPDATE qq_authorizations SET music_active_at=NULL WHERE user_id=?").run(account.userId)
    db.prepare(`UPDATE jobs SET status='skipped', error='QQ 授权已冻结',next_run_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE user_id=? AND status='queued' AND type IN ('archive.track','history.report','library.refresh')`).run(account.userId)
  }).immediate()
}

export function refreshAccountQQAuthorization(account: AccountRecord) {
  const current = getAccountByUserId(account.userId)
  if (account.qqAuthState === 'expired' || current?.qqAuthState === 'expired') {
    return Promise.reject(new QQMusicError('QQ 授权已冻结，请重新登录或授权。', 401, { code: 'QQ_AUTH_EXPIRED' }))
  }
  return refreshAuthorization(account)
}

function refreshAuthorization(account: AccountRecord) {
  const current = refreshing.get(account.userId)
  if (current?.cookie === account.qqCookie) return current.pending
  const pending = renew(account).catch(error => {
    db.transaction(() => {
      const current = getAccountByUserId(account.userId)
      if (current?.qqCookie !== account.qqCookie) return
      // An explicit rejection is different from an unavailable network or an unchanged expiry.
      if (error instanceof QQMusicError && error.status === 401) freezeAuthorization(current)
      else saveRenewal(current, true)
      logServiceEvent('qq_renewal_error', { userId: current.userId, detail: renewalFailureDetail(error) }, 'error')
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
    if (!current || current.qqCookie !== account.qqCookie || current.qqUin !== result.uin ||
        (current.qqAuthState === 'expired' && account.qqAuthState !== 'expired')) {
      throw new QQMusicError('QQ authorization changed during refresh', 409)
    }
    const state = qqAuthorizationState(result.uin, result.cookie, 'active')
    if (state !== 'active' || (current.qqAuthState === 'expired' &&
      (result.upstreamCode !== 0 || !(result.keyRefreshed || (result.accessTokenExpiresAt && result.tokenRefreshed))))) {
      // Reject an unusable replacement without revoking credentials that still work.
      throw new QQMusicError('QQ 续期未返回有效的新凭据', 502, {
        reason: '未返回有效密钥', upstreamRequestCode: result.upstreamCode,
      })
    }
    const updated = updateAccountQQCookie(account.userId, result.cookie)!
    const before = expiryMs(account.qqCookie)
    const after = expiryMs(updated.qqCookie)
    saveRenewal(updated, after - Date.now() <= warningWindow && after <= before, result)
    return getAccountByUserId(account.userId)!
  }).immediate()
  return {
    account: refreshedAccount,
    result,
  }
}

export function renewalFailureDetail(error: unknown): string {
  if (!(error instanceof QQMusicError)) {
    return error instanceof Error && error.name === 'TimeoutError' ? '续期请求超时' : '续期请求未完成'
  }
  const payload = error.payload as Record<string, unknown> | undefined
  const detail = [error.status === 401 ? '授权失效' : '续期失败']
  if (error.status && !payload?.reason) detail.push('状态码 ' + error.status)
  if (typeof payload?.reason === 'string' && ['账号不匹配', 'QQ 明确拒绝授权', '未返回有效密钥', 'QQ 续期接口异常'].includes(payload.reason)) {
    detail.push(payload.reason)
  }
  if (Number.isSafeInteger(payload?.upstreamCode)) detail.push('总码 ' + payload?.upstreamCode)
  if (Number.isSafeInteger(payload?.upstreamRequestCode)) detail.push('业务码 ' + payload?.upstreamRequestCode)
  return detail.join(' · ')
}

function saveRenewal(account: AccountRecord, failed: boolean, result?: QQMusickeyRefreshResult) {
  if (!result) {
    db.prepare('UPDATE qq_renewals SET failed=1 WHERE user_id=?').run(account.userId)
    return
  }
  const now = Date.parse(result.refreshedAt)
  const deadlines: number[] = []
  const { needRefreshKeyIn, keyExpiresIn } = result
  if (needRefreshKeyIn && Number.isSafeInteger(needRefreshKeyIn) && needRefreshKeyIn > 0) {
    deadlines.push(now + needRefreshKeyIn * 1000)
  }
  // Allow one daily sweep before expiry, or half a lifetime for short-lived keys.
  if (keyExpiresIn && Number.isSafeInteger(keyExpiresIn) && keyExpiresIn > 0) {
    const ttl = keyExpiresIn * 1000
    deadlines.push(now + ttl - Math.min(86400000, ttl / 2))
  }
  const due = Math.min(...deadlines)
  db.prepare('UPDATE qq_renewals SET failed=?, key_refresh_at=? WHERE user_id=?')
    .run(Number(failed), Number.isFinite(due) && due < 8.64e15 ? due : null, account.userId)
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
      detail: renewalFailureDetail(error),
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
    | 'key-refresh-due'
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
  if (account.qqKeyRefreshAt && !(expiresAtMs - now <= refreshWindowMs)) {
    const due = now >= account.qqKeyRefreshAt
    return { shouldRefresh: due, reason: due ? 'key-refresh-due' : 'fresh-session',
      nextAllowedAt: new Date(account.qqKeyRefreshAt).toISOString() }
  }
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
  if (musickeyCreatedAt) {
    return { basis: 'musickey-created-at', ageMs: Math.max(0, now - Date.parse(musickeyCreatedAt)), musickeyCreatedAt }
  }
  const candidates: Array<{ basis: NonNullable<QQAuthorizationRefreshDecision['ageBasis']>; value?: string }> = [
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
