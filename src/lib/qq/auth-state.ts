import { getAccountByUserId, type AccountRecord } from '@/lib/db/accounts'
import { logServiceEvent } from '@/lib/request-log'
import { freezeAuthorization } from '@/lib/core/qq-authorization'
import { QQMusicError } from './http'
import { refreshAccountQQAuthorizationIfNeeded } from './auth-refresh'

export class QQAuthExpiredError extends QQMusicError {
  constructor(message = 'QQ authorization has expired. Reauthorize QQ Music to continue.', payload?: unknown) {
    super(message, 401, {
      code: 'QQ_AUTH_EXPIRED',
      actionable: '请重新授权 QQ 音乐后重试。',
      ...(payload && typeof payload === 'object' ? payload as Record<string, unknown> : { detail: payload }),
    })
    this.name = 'QQAuthExpiredError'
  }
}

export async function requireActiveQQAccount<T extends AccountRecord | undefined>(
  account: T,
  options: { force?: boolean } = {},
): Promise<T> {
  if (!account) return account
  if (account.qqAuthState === 'missing' || !account.qqUin || !account.qqCookie) {
    throw new QQAuthExpiredError('QQ authorization is required. Bind QQ Music to continue.', { code: 'QQ_AUTH_REQUIRED' })
  }
  if (account.qqAuthState === 'expired') throw new QQAuthExpiredError()
  const refreshed = await refreshAccountQQAuthorizationIfNeeded(account, options)
  const current = getAccountByUserId(account.userId) ?? refreshed.account
  if (current.qqAuthState === 'expired') throw new QQAuthExpiredError()
  return current as T
}

export function markQQAccountAuthorizationExpired(
  account: AccountRecord,
  error: unknown,
): QQAuthExpiredError {
  const message = error instanceof Error ? error.message : String(error)
  freezeAuthorization(account)
  logServiceEvent('qq_auth_marked_expired', {
    userId: account.userId,
    error: message,
    status: error instanceof QQMusicError ? error.status : undefined,
    payload: summarizeQQAuthErrorPayload(error),
  }, 'error')
  return error instanceof QQAuthExpiredError ? error : new QQAuthExpiredError(message)
}

export function isQQAuthExpiredError(error: unknown): boolean {
  if (error instanceof QQAuthExpiredError) return true
  if (error instanceof QQMusicError) {
    if (error.status === 401 && !error.payload) return true
    if (isQQAuthExpiredMessage(error.message) || isQQAuthExpiredPayload(error.payload)) return true
  }
  if (!(error instanceof Error)) return false
  return isQQAuthExpiredMessage(error.message)
}

function isQQAuthExpiredMessage(value: string): boolean {
  const message = value.toLowerCase()
  return message.includes('login cookie')
    || message.includes('authorization')
    || message.includes('auth expired')
    || message.includes('not logged in')
    || message.includes('请登录')
    || message.includes('登录')
}

export function qqAuthExpiredResponse(error?: unknown): Response {
  if (error) {
    logServiceEvent('qq_auth_expired_response', {
      error: error instanceof Error ? error.message : String(error),
    }, 'error')
  }
  return Response.json({
    error: '当前帐号需要完成 QQ 授权。',
    code: 'QQ_AUTH_REQUIRED',
    actionable: '请在首页重新授权 QQ 音乐后重试。',
  }, { status: 428 })
}

function isQQAuthExpiredPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const record = payload as Record<string, unknown>
  const code = record.code
  if (code === 401 || code === '401') return true
  if (typeof code === 'number' && code < 0) return true
  if (typeof code === 'string' && /^-\d+$/.test(code)) return true

  for (const key of ['message', 'msg', 'error', 'errMsg', 'desc', 'actionable']) {
    const value = record[key]
    if (typeof value === 'string' && isQQAuthExpiredMessage(value)) return true
  }

  return false
}

function summarizeQQAuthErrorPayload(error: unknown): unknown {
  if (!(error instanceof QQMusicError) || !error.payload || typeof error.payload !== 'object') return undefined
  const payload = error.payload as Record<string, unknown>
  return {
    code: payload.code,
    subcode: payload.subcode,
    upstreamCode: payload.upstreamCode,
    upstreamRequestCode: payload.upstreamRequestCode,
    message: firstString(payload.message, payload.msg, payload.error, payload.errMsg, payload.desc),
  }
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim() !== '')
}
