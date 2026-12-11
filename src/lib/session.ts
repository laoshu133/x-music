import crypto from 'node:crypto'
import { cookies } from 'next/headers'
import { db } from '@/lib/db'
import { getAccountByUserId, markAccountActive, type AccountRecord } from '@/lib/db/accounts'
import { requireActiveQQAccount } from '@/lib/qq/auth-state'
import { hashToken, randomToken } from '@/lib/security'

const sessionCookieName = 'x_music_session'
const legacySessionCookieName = 'x_music_account'
const secondsPerDay = 60 * 60 * 24
const sqliteDateLimit = Date.UTC(10000, 0, 1)

function sessionLifetime(now: number) {
  const configured = process.env.X_MUSIC_SESSION_MAX_AGE_DAYS?.trim() ?? ''
  const days = Number(configured)
  const valid = /^\d+$/.test(configured) && Number.isSafeInteger(days) && days > 0
    && now + days * secondsPerDay * 1000 < sqliteDateLimit
  const maxAge = (valid ? days : 90) * secondsPerDay
  return { maxAge, expiresAt: new Date(now + maxAge * 1000).toISOString() }
}

function writeSessionCookie(store: Awaited<ReturnType<typeof cookies>>, token: string, maxAge: number): void {
  store.set(sessionCookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge,
  })
}

export async function getCurrentAccount(options: { verifyQQ?: boolean } = {}): Promise<AccountRecord | undefined> {
  let store
  try {
    store = await cookies()
  } catch (error) {
    if (process.env.NODE_ENV !== 'test') throw error
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'test.current_qq_user_id'").get() as { value?: string } | undefined
    const account = row?.value ? getAccountByUserId(row.value) : undefined
    if (!account || options.verifyQQ === false) return account
    return await requireActiveQQAccount(account)
  }
  const token = store.get(sessionCookieName)?.value
  if (!token) return undefined
  const now = Date.now()
  const { maxAge, expiresAt } = sessionLifetime(now)
  const row = db.prepare(`
    UPDATE user_sessions SET last_seen_at = CURRENT_TIMESTAMP, expires_at = ?
    WHERE token_hash = ? AND julianday(expires_at) > julianday(?)
    RETURNING user_id
  `).get(expiresAt, hashToken(token), new Date(now).toISOString()) as { user_id: string } | undefined
  if (!row) return undefined
  markAccountActive(row.user_id)
  const account = getAccountByUserId(row.user_id)
  if (!account) return undefined
  try {
    writeSessionCookie(store, token, maxAge)
  } catch {
    // Server Components have read-only cookies. A later API request can refresh the cookie.
  }
  if (options.verifyQQ === false) return account
  return await requireActiveQQAccount(account)
}

export async function setCurrentAccount(userId: string): Promise<void> {
  const token = randomToken()
  const { maxAge, expiresAt } = sessionLifetime(Date.now())
  db.prepare(`
    INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(crypto.randomUUID(), userId, hashToken(token), expiresAt)
  const store = await cookies()
  writeSessionCookie(store, token, maxAge)
  store.delete(legacySessionCookieName)
}

export async function clearCurrentAccount(): Promise<void> {
  const store = await cookies()
  const token = store.get(sessionCookieName)?.value
  if (token) db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hashToken(token))
  store.delete(sessionCookieName)
  store.delete(legacySessionCookieName)
}

export async function clearCurrentAccountIfQQAuthExpired(): Promise<void> {
  // QQ authorization and XMusic identity are independent. Expiry never logs the user out.
}
