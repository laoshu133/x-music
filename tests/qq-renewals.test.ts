import assert from 'node:assert/strict'
import test from 'node:test'
import { createQQAuthAttempt, consumeQQAuthAttempt } from '@/lib/db/qq-auth-attempts'
import { db } from '@/lib/db'
import { createUser } from '@/lib/db/users'
import { bindQQAuthorization, getAccountByUserId, summarizeAccount } from '@/lib/db/accounts'
import { refreshAccountQQAuthorization } from '@/lib/core/qq-authorization'
import { processJob } from '@/worker/index'
import { getJob, createJob } from '@/lib/jobs'
import { describeJob, readReport } from '@/lib/core/job-report'
import { scheduleAuthorizationSweep } from '@/lib/core/authorization-sweep'
import { renewalWarning } from '@/lib/core/renewal'

const hour = 3600000
const day = 24 * hour
function cookie(id: string, deadline: number, refresh = true) {
  return `uin=${id}; qm_keyst=test; psrf_access_token_expiresAt=${Math.floor(deadline / 1000)}` +
    (refresh ? '; psrf_qqaccess_token=a; psrf_qqrefresh_token=b; psrf_qqopenid=c' : '')
}

test('renewal warnings never block valid credentials', () => {
  const now = 1800000000000
  assert.equal(renewalWarning(cookie('1', now+7*day+1000), true, now), undefined)
  assert.equal(renewalWarning(cookie('1', now+7*day), true, now), 'pending')
  assert.equal(renewalWarning(cookie('1', now+7*day), false, now), undefined)
  assert.equal(renewalWarning(cookie('1', now+day, false), false, now), 'manual')
  assert.equal(renewalWarning(cookie('1', now), true, now), undefined)
})

test('daily sweep persists pauses, isolates accounts and records failures independently of later recovery', async t => {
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
  const d = await make('77005', 3)
  const e = await make('77006', 3)
  const f = await make('77007', -2, false)
  await make('77009', 3)
  await make('77010', 3)
  createQQAuthAttempt({userId: d.userId, method: 'qr', verifier: 'qr-test', payload: {}})
  const legacy = createJob({type: 'qq.auth.refresh', payload: {}})
  db.prepare("UPDATE jobs SET status='warning',created_at=datetime('now','-25 hours') WHERE id=?").run(legacy.id)
  assert.equal(describeJob(getJob(legacy.id)!).current?.[0].username, f.username)
  const job = scheduleAuthorizationSweep()!
  assert.ok(job)
  assert.equal(scheduleAuthorizationSweep(), undefined)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) throw Error('network')
    return Response.json({code: 0, QQRefreshKey: calls === 2
      ? { code: 1000, data: { needRefreshKeyIn: 0 } }
      : { code: 0, data: { musickey: 'updated', expired_at: 90*86400 } }})
  })
  const run = () => processJob('qq.auth.refresh')
  const initialDelay = Date.parse(job.nextRunAt!) - Date.parse(job.createdAt)
  assert.ok(initialDelay >= 60000 && initialDelay <= 1800000)
  assert.equal(getJob(job.id)!.nextRunAt, job.nextRunAt)
  assert.equal(await run(), false)
  assert.equal(calls, 0)
  assert.equal(getJob(job.id)!.attempts, 0)
  db.prepare("UPDATE jobs SET next_run_at=CURRENT_TIMESTAMP WHERE id=?").run(job.id)
  assert.equal(await run(), true)
  const paused = getJob(job.id)!
  assert.equal(paused.status, 'queued')
  assert.equal(paused.attempts, 0)
  const delay = Date.parse(paused.nextRunAt!) - Date.parse(paused.updatedAt)
  assert.ok(delay >= 60000 && delay <= 600000)
  assert.equal(await run(), false)
  assert.equal(calls, 1)
  assert.equal(read(a.userId).renewalWarning, 'pending')
  assert.equal(read(a.userId).authorized, true)
  bindQQAuthorization(e.userId, cookie('77008', now+day))
  db.prepare("UPDATE jobs SET next_run_at=CURRENT_TIMESTAMP WHERE id=?").run(job.id)
  assert.equal(await run(), true)
  assert.equal(calls, 2)
  assert.equal(describeJob(getJob(job.id)!).waiting, true)
  assert.equal(await run(), false)
  db.prepare("UPDATE jobs SET next_run_at=CURRENT_TIMESTAMP WHERE id=?").run(job.id)
  assert.equal(await run(), true)
  assert.equal(calls, 3)
  assert.equal(getJob(job.id)!.attempts, 1)
  assert.equal(getJob(job.id)!.status, 'warning')
  const report = describeJob(getJob(job.id)!)
  assert.doesNotMatch(JSON.stringify(report), /userId|scope|psrf|qm_keyst/)
  const result = (username: string) => report.accounts?.find(a => a.username === username)?.result
  assert.equal(result(a.username), '续期未完成')
  assert.equal(result(b.username), '无需更新')
  assert.equal(report.accounts?.find(row => row.username === b.username)?.detail, '尚未到续期时间')
  assert.equal(result(c.username), '需手动授权')
  assert.match(result(d.username)!, /正在授权/)
  assert.match(result(e.username)!, /变更/)
  assert.equal(result(f.username), undefined)
  consumeQQAuthAttempt(d.userId, 'qr')
  await refreshAccountQQAuthorization(getAccountByUserId(a.userId)!)
  assert.equal(read(a.userId).renewalWarning, undefined)
  assert.equal(describeJob(getJob(job.id)!).accounts?.find(row => row.username === a.username)?.result, '续期未完成')
  db.prepare('UPDATE qq_renewals SET failed=1 WHERE user_id=?').run(a.userId)
  bindQQAuthorization(a.userId, cookie('77004', now+2*day))
  assert.equal(read(a.userId).renewalWarning, undefined)
  db.prepare('DELETE FROM jobs WHERE id=?').run(job.id)
  assert.equal(readReport(job.id), undefined)
  assert.equal(scheduleAuthorizationSweep(), undefined)
  db.prepare("UPDATE app_meta SET value=? WHERE key='qq.sweep.last'").run(String(now - day))
  assert.ok(scheduleAuthorizationSweep())
})

test('storage details show actual counts and never echo arbitrary payload', async () => {
  const job = createJob({type: 'storage.cleanup', payload: {token: 'SECRET'}})
  await processJob('storage.cleanup')
  const report = describeJob(getJob(job.id)!)
  assert.equal(report.fields['播放会话'], 0)
  assert.equal(report.fields['曲库快照'], 0)
  assert.doesNotMatch(JSON.stringify(report), /SECRET/)
})

test('job details isolate history events and redact signed links in archive metadata', async () => {
  const a = (await createUser({username:'eventowner', password:crypto.randomUUID()})).user.id
  const b = (await createUser({username:'otheruser', password:crypto.randomUUID()})).user.id
  const track = db.prepare("INSERT INTO tracks(source,songmid,name,singer) VALUES ('tx','demo','Tune','Artist')").run()
  const event = db.prepare("INSERT INTO play_events(user_id,track_id,quality) VALUES (?,?,'320k')").run(a, track.lastInsertRowid)
  const payload = {eventId: Number(event.lastInsertRowid)}
  const own = createJob({type:'history.report', userId:a, payload})
  const other = createJob({type:'history.report', userId:b, payload})
  assert.equal(describeJob(own).fields['歌曲'], 'Tune · Artist')
  assert.equal(describeJob(other).fields['歌曲'], undefined)
  const archive = createJob({type:'archive.track', userId:a,
    payload:{target:'private', musicInfo:{name:'Tune', singer:'https://example.invalid/?token=SECRET'}}})
  assert.doesNotMatch(JSON.stringify(describeJob(archive)), /private|SECRET/)
})

test('daily renewal distinguishes ambiguous failures from revocation without exposing upstream data', async t => {
  const { accountScope } = await import('@/lib/core/account-scope')
  const { sweepQQAuthorizations } = await import('@/lib/core/authorization-sweep')
  const { user } = await createUser({ username: 'renewalErrors', password: crypto.randomUUID() })
  const a = bindQQAuthorization(user.id, cookie('88991', Date.now()+day))
  const run = () => sweepQQAuthorizations([{ userId: user.id, username: user.username, scope: accountScope(a) }])
  let response: {code: number, data: Record<string, unknown>} = { code: 20279, data: { errMsg: 'SECRET' } }
  t.mock.method(globalThis, 'fetch', async () => Response.json({code: 0, QQRefreshKey: response}))
  const job = createJob({type:'library.refresh',userId:user.id,payload:{}})
  const result = await run()
  assert.equal(result.accounts[0].result, '续期未完成')
  assert.match(result.accounts[0].detail!, /业务码 20279/)
  assert.doesNotMatch(JSON.stringify(result), /SECRET/)
  for (const data of [{}, {musicid: 88888, musickey: 'SECRET'}, {musickey:'SECRET',expired_at: 1700000000}]) {
    response = {code: 0, data}
    assert.equal((await run()).accounts[0].result, '续期未完成')
    assert.equal(getAccountByUserId(user.id)?.qqCookie, a.qqCookie)
    assert.equal(getAccountByUserId(user.id)?.qqAuthState, 'active')
    assert.equal(getJob(job.id)?.status,'queued')
  }
  response = {code: 401, data: {errMsg:'SECRET'}}
  const rejected = await run()
  assert.equal(rejected.accounts[0].result, '已冻结')
  assert.match(rejected.accounts[0].detail!, /业务码 401/)
  assert.equal(getAccountByUserId(user.id)?.qqAuthState, 'expired')
  assert.equal(getJob(job.id)?.status,'skipped')
})

test('QQ key schedule survives reload, respects earlier expiry and resets on rebinding', async t => {
  const { shouldRefreshAccountQQAuthorization } = await import('@/lib/core/qq-authorization')
  const { user } = await createUser({ username: 'keySchedule', password: crypto.randomUUID() })
  const now = Date.now()
  const a = bindQQAuthorization(user.id, cookie('88992', now+50*day))
  let needRefreshKeyIn = 10*86400
  t.mock.method(globalThis, 'fetch', async () => Response.json({code:0,QQRefreshKey:{code:0,
    data:{musickey:'changed',keyExpiresIn:5*86400,needRefreshKeyIn}}}))
  const reload = () => getAccountByUserId(user.id)!
  await refreshAccountQQAuthorization(a)
  assert.ok(Math.abs(reload().qqKeyRefreshAt! - now - 4*day) < 5000)
  assert.equal(shouldRefreshAccountQQAuthorization(reload(), {maxAgeMs:0}),false)
  needRefreshKeyIn = 3600
  await refreshAccountQQAuthorization(reload())
  assert.ok(Math.abs(reload().qqKeyRefreshAt! - now - hour) < 5000)
  assert.equal(shouldRefreshAccountQQAuthorization({...reload(),qqKeyRefreshAt:now-1}),true)
  assert.equal(shouldRefreshAccountQQAuthorization({...reload(),qqCookie:cookie('88992',now+day)}),true)
  bindQQAuthorization(user.id,cookie('88993',now+50*day))
  assert.equal(reload().qqKeyRefreshAt,undefined)
})
