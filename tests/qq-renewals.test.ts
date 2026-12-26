import assert from 'node:assert/strict'
import test from 'node:test'
import { createQQAuthAttempt, consumeQQAuthAttempt } from '@/lib/db/qq-auth-attempts'
import { db } from '@/lib/db'
import { createUser } from '@/lib/db/users'
import { bindQQAuthorization, getAccountByUserId, summarizeAccount } from '@/lib/db/accounts'
import { dueRenewals, refreshAccountQQAuthorization } from '@/lib/core/qq-authorization'
import { sweepQQAuthorizations } from '@/lib/core/authorization-sweep'
import { nextRenewalAt, renewalWarning } from '@/lib/core/renewal'

const hour = 3600000
const day = 24 * hour
function cookie(id: string, deadline: number, refresh = true) {
  return `uin=${id}; qm_keyst=test; psrf_access_token_expiresAt=${Math.floor(deadline / 1000)}` +
    (refresh ? '; psrf_qqaccess_token=a; psrf_qqrefresh_token=b; psrf_qqopenid=c' : '')
}

test('renewal clock advances at each deadline boundary and warnings never block valid credentials', () => {
  const now = 1800000000000
  for (const [left, delay] of [[40*day, day], [7*day+hour, hour], [7*day, 6*hour],
    [day+hour, hour], [day, 2*hour], [hour, hour], [0, 6*hour]]) {
    assert.equal(nextRenewalAt(now + left, now), now + delay)
  }
  assert.equal(renewalWarning(cookie('1', now+7*day+1000), true, now), undefined)
  assert.equal(renewalWarning(cookie('1', now+7*day), true, now), 'pending')
  assert.equal(renewalWarning(cookie('1', now+7*day), false, now), undefined)
  assert.equal(renewalWarning(cookie('1', now+day, false), false, now), 'manual')
  assert.equal(renewalWarning(cookie('1', now), true, now), undefined)
})

test('only due accounts reach QQ, schedules survive reads and failed renewal clears on recovery or rebind', async t => {
  const now = Date.now()
  const make = async (uin: string, days: number, refresh = true) => {
    const { user } = await createUser({ username: 'refresh' + uin, password: crypto.randomUUID() })
    return bindQQAuthorization(user.id, cookie(uin, now + days * day, refresh))
  }
  const a = await make('77001', 4)
  const b = await make('77002', 50)
  const c = await make('77003', 2, false)
  const read = (id: string) => summarizeAccount(getAccountByUserId(id)!).qq
  assert.equal(read(c.userId).renewalWarning, 'manual')
  assert.deepEqual(dueRenewals(), [a.userId])
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) throw Error('network')
    return Response.json({code: 0, QQRefreshKey: calls === 2
      ? { code: 1000, data: { needRefreshKeyIn: 0 } }
      : { code: 0, data: { musickey: 'updated', expired_at: 90*86400 } }})
  })
  assert.equal((await sweepQQAuthorizations()).failed, 1)
  assert.equal(read(a.userId).renewalWarning, 'pending')
  assert.equal(read(a.userId).authorized, true)
  assert.equal(read(b.userId).renewalWarning, undefined)
  assert.equal((await sweepQQAuthorizations()).checked, 0)
  assert.equal(calls, 1)
  await refreshAccountQQAuthorization(a)
  assert.equal(read(a.userId).renewalWarning, 'pending')
  await refreshAccountQQAuthorization(getAccountByUserId(a.userId)!)
  assert.equal(read(a.userId).renewalWarning, undefined)
  assert.equal(calls, 3)
  assert.deepEqual(dueRenewals(), [])
  bindQQAuthorization(a.userId, cookie('77001', now+hour))
  assert.deepEqual(dueRenewals(), [a.userId])
  db.prepare('UPDATE qq_renewals SET failed=1 WHERE user_id=?').run(a.userId)
  bindQQAuthorization(a.userId, cookie('77004', now+2*day))
  assert.equal(read(a.userId).renewalWarning, undefined)
  assert.equal(read(a.userId).uin, '77004')
  createQQAuthAttempt({userId: a.userId, method: 'qr', verifier: 'qr-test', payload: {}})
  assert.deepEqual(dueRenewals(), [])
  consumeQQAuthAttempt(a.userId, 'qr')
  assert.deepEqual(dueRenewals(), [a.userId])
})
