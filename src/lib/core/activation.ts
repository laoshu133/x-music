import { connected } from './account-scope'
import { db } from '@/lib/db'
import { bindQQAuthorization, type AccountRecord } from '@/lib/db/accounts'
import { createJob } from '@/lib/jobs'
import { QQAuthExpiredError } from '@/lib/qq/auth-state'

export function activateMusicAccount(account: AccountRecord) {
  if (!connected(account)) {
    throw new QQAuthExpiredError()
  }
  db.transaction(() => {
    const active = db.prepare('SELECT music_active_at FROM qq_authorizations WHERE user_id=? AND qq_uin=?')
      .get(account.userId, account.qqUin) as { music_active_at: number | null } | undefined
    const now = Date.now()
    if (!active || (active.music_active_at && now - active.music_active_at < 60000)) return
    db.prepare('UPDATE qq_authorizations SET music_active_at=? WHERE user_id=?').run(now, account.userId)
    if (!active.music_active_at || now - active.music_active_at >= 1800000) {
      createJob({ type: 'library.refresh', userId: account.userId, dedupeKey: account.qqUin,
        payload: { binding: account.qqUin } })
    }
  }).immediate()
  return account
}

// Explicit sign-in must retry a library refresh that failed under the previous credentials.
// Background token rotation uses updateAccountQQCookie and keeps the activation window.
export function authorizeMusicAccount(userId: string, cookie: string) {
  return db.transaction(() => activateMusicAccount(bindQQAuthorization(userId, cookie))).immediate()
}
