import { parseQQAccessTokenExpiresAt, parseQQCookieText } from '@/lib/qq/account'

const hour = 3600000
const day = 24 * hour
export const warningWindow = 7 * day
function interval(value: string | undefined, fallback: number) {
  const ms = Number(value)
  return Number.isFinite(ms) && ms >= 60000 ? ms : fallback
}

const normal = interval(process.env.QQ_AUTH_AUTO_REFRESH_MAX_AGE_MS, day)
const near = interval(process.env.QQ_AUTH_AUTO_REFRESH_MIN_INTERVAL_MS, 6 * hour)
const expired = interval(process.env.QQ_AUTH_EXPIRED_RECHECK_INTERVAL_MS, 6 * hour)

export function canRenew(cookie: string) {
  const values = parseQQCookieText(cookie)
  return Boolean((values.get('qm_keyst') || values.get('qqmusic_key')) &&
    values.has('psrf_qqaccess_token') && values.has('psrf_qqrefresh_token') && values.has('psrf_qqopenid'))
}

export function expiryMs(cookie: string) {
  return Date.parse(parseQQAccessTokenExpiresAt(cookie) ?? '') || Infinity
}

export function nextRenewalAt(deadline: number, now: number, failed = false) {
  const left = deadline - now
  if (left <= 0) return now + expired
  const delay = left <= day ? Math.min(near, 2 * hour) : left <= warningWindow || failed ? near : normal
  const boundary = left > warningWindow ? deadline - warningWindow : left > day ? deadline - day : deadline
  return Math.min(boundary, now + delay)
}

export function renewalWarning(cookie: string, failed: boolean, now = Date.now()): 'manual' | 'pending' | undefined {
  const left = expiryMs(cookie) - now
  if (left <= 0 || left > warningWindow) return undefined
  if (!canRenew(cookie)) return 'manual'
  return failed ? 'pending' : undefined
}
