import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'

export function accountScope(account: AccountRecord) {
  return account.userId + ':' + createHash('sha256').update(account.qqCookie ?? '').digest('hex')
}
