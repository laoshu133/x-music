import 'next/dist/server/node-environment-baseline'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { cookies } from 'next/headers'
import { NextRequest } from 'next/server'
import { workAsyncStorage, type WorkStore } from 'next/dist/server/app-render/work-async-storage.external'
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external'
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store'
import { db } from '@/lib/db'
import { createUser } from '@/lib/db/users'
import { hashToken } from '@/lib/security'
import { getCurrentAccount, setCurrentAccount } from '@/lib/session'

const cookieName = 'x_music_session'
const lifetimeEnv = 'X_MUSIC_SESSION_MAX_AGE_DAYS'
const secondsPerDay = 86_400

function requestContext<T>(run: () => Promise<T>, token?: string, readOnly = false) {
  const pathname = readOnly ? '/' : '/api/account'
  const request = new NextRequest(`https://x-music.example${pathname}`, {
    headers: token ? { cookie: `${cookieName}=${token}` } : {},
  })
  const updates: string[][] = []
  const store = createRequestStoreForAPI(request, { pathname }, {
    tags: [], expirationsByCacheKind: new Map(),
  }, values => { updates.push(values) }, undefined)
  if (readOnly) store.phase = 'render'
  const work = { route: pathname, isStaticGeneration: false } as WorkStore
  const result = workAsyncStorage.run(work, () => workUnitAsyncStorage.run(store, run))
  return { result, updates }
}

async function createSession(userId: string) {
  const context = requestContext(async () => {
    await setCurrentAccount(userId)
    return (await cookies()).get(cookieName)?.value
  })
  const token = await context.result
  assert.ok(token)
  return { token, updates: context.updates }
}

function sessionExpiration(token: string): number {
  const row = db.prepare('SELECT expires_at FROM user_sessions WHERE token_hash = ?')
    .get(hashToken(token)) as { expires_at: string }
  return Date.parse(row.expires_at)
}

function assertLifetime(expiresAt: number, days: number, requestStarted: number) {
  const expectedMs = days * secondsPerDay * 1000
  assert.ok(expiresAt >= requestStarted + expectedMs)
  assert.ok(expiresAt <= Date.now() + expectedMs)
}

async function withUser(run: (userId: string) => Promise<void>) {
  const { user: { id: userId } } = await createUser({
    username: `session_${randomUUID().slice(0, 8)}`, password: 'Session fixture password',
  })
  const original = process.env[lifetimeEnv]
  try {
    await run(userId)
  } finally {
    db.prepare('DELETE FROM users WHERE id = ?').run(userId)
    if (original === undefined) delete process.env[lifetimeEnv]
    else process.env[lifetimeEnv] = original
  }
}

test('new sessions default to 90 days and accept only positive integer overrides', async () => {
  await withUser(async userId => {
    for (const [configured, days] of [
      [undefined, 90], ['12', 12], ['0', 90], ['-1', 90], ['1.5', 90], ['1e2', 90], ['9999999999999999999', 90],
    ] as const) {
      if (configured === undefined) delete process.env[lifetimeEnv]
      else process.env[lifetimeEnv] = configured
      const started = Date.now()
      const { token, updates } = await createSession(userId)
      assertLifetime(sessionExpiration(token), days, started)
      assert.match(updates.at(-1)?.find(value => value.startsWith(cookieName)) ?? '',
        new RegExp(`Max-Age=${days * secondsPerDay}(?:;|$)`))
    }
  })
})

test('a read-only Server Component extends the session and the next API request refreshes the same cookie', async () => {
  await withUser(async userId => {
    process.env[lifetimeEnv] = '10'
    const { token } = await createSession(userId)
    db.prepare('UPDATE user_sessions SET expires_at = ? WHERE token_hash = ?')
      .run(new Date(Date.now() + secondsPerDay * 1000).toISOString(), hashToken(token))
    const started = Date.now()
    const render = requestContext(() => getCurrentAccount({ verifyQQ: false }), token, true)
    assert.equal((await render.result)?.userId, userId)
    assertLifetime(sessionExpiration(token), 10, started)
    assert.equal(render.updates.length, 0)

    const api = requestContext(() => getCurrentAccount({ verifyQQ: false }), token)
    assert.equal((await api.result)?.userId, userId)
    const cookie = api.updates.at(-1)?.[0] ?? ''
    assert.ok(cookie.startsWith(`${cookieName}=${token};`))
    assert.match(cookie, /Max-Age=864000(?:;|$)/)
  })
})

test('expired sessions are not renewed and emit no Set-Cookie', async () => {
  await withUser(async userId => {
    const { token } = await createSession(userId)
    const expiredAt = Date.now() - 60_000
    db.prepare('UPDATE user_sessions SET expires_at = ? WHERE token_hash = ?')
      .run(new Date(expiredAt).toISOString(), hashToken(token))
    const api = requestContext(() => getCurrentAccount({ verifyQQ: false }), token)
    assert.equal(await api.result, undefined)
    assert.equal(sessionExpiration(token), expiredAt)
    assert.equal(api.updates.length, 0)
  })
})
