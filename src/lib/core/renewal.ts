import { parseQQAccessTokenExpiresAt, parseQQCookieText } from '@/lib/qq/account'

const hour = 3600000
const day = 24 * hour
export const warningWindow = 7 * day

export function canRenew(cookie: string) {
  const values = parseQQCookieText(cookie)
  return Boolean((values.get('qm_keyst') || values.get('qqmusic_key')) &&
    values.has('psrf_qqaccess_token') && values.has('psrf_qqrefresh_token') && values.has('psrf_qqopenid'))
}

export function expiryMs(cookie: string) {
  return Date.parse(parseQQAccessTokenExpiresAt(cookie) ?? '') || Infinity
}

export function renewalWarning(cookie: string, failed: boolean, now = Date.now()): 'manual' | 'pending' | undefined {
  const left = expiryMs(cookie) - now
  if (left <= 0 || left > warningWindow) return undefined
  if (!canRenew(cookie)) return 'manual'
  return failed ? 'pending' : undefined
}
