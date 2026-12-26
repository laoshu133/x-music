import { createHash } from 'node:crypto'
import { parseQQAccessTokenExpiresAt } from '@/lib/qq/account'
import type { AccountRecord } from '@/lib/db/accounts'

export function accountScope(account: AccountRecord) {
  return createHash('sha256').update(JSON.stringify([account.userId, account.qqUin])).digest('hex')
}

export function qqAuthorizationState(uin: string, cookie: string, stored: string | null, now = Date.now()): AccountRecord['qqAuthState'] {
  if (!uin || !cookie) return 'missing'
  const expiry = parseQQAccessTokenExpiresAt(cookie)
  return stored === 'expired' || (expiry && Date.parse(expiry) <= now) ? 'expired' : 'active'
}

export function connected(account?: AccountRecord): account is AccountRecord {
  return Boolean(account && account.status === 'active' && account.qqAuthState === 'active'
    && account.userId && qqAuthorizationState(account.qqUin, account.qqCookie, account.qqAuthState) === 'active')
}
