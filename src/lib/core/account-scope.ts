import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'

export function accountScope(account: AccountRecord) {
  return createHash('sha256').update(JSON.stringify([account.userId, account.qqUin])).digest('hex')
}

export function connected(account?: AccountRecord): account is AccountRecord {
  return Boolean(account && account.status === 'active' && account.qqAuthState === 'active'
    && account.userId && account.qqUin && account.qqCookie)
}
