import assert from 'node:assert/strict'
import test from 'node:test'
import { db } from '@/lib/db'
import { bindQQAuthorization, getAccountByUserId } from '@/lib/db/accounts'
import { createUser } from '@/lib/db/users'
import { accountScope } from '@/lib/core/account-scope'
import { preloadIssues, reconcilePreloads } from '@/lib/core/job-alerts'
import { beginSnapshot, saveSnapshot } from '@/lib/db/music-snapshots'
import { commitReport } from '@/lib/core/job-report'
import { createJob, getJob } from '@/lib/jobs'
import { getJobSummary, listJobs } from '@/lib/jobs/status'
import { applyJobAction } from '@/lib/jobs/actions'
import { freezeAuthorization, refreshAccountQQAuthorization } from '@/lib/core/qq-authorization'
import { scheduleAuthorizationSweep } from '@/lib/core/authorization-sweep'

async function make(id: string) {
  const { user } = await createUser({ username: 'alert' + id, password: crypto.randomUUID() })
  return bindQQAuthorization(user.id, 'uin=' + id + '; qm_keyst=test')
}

test('freeze blocks stale callbacks, queued jobs and manual retries, and counts one alert per binding', async t => {
  const a = await make('87001')
  const job = createJob({type:'history.report', userId:a.userId, payload:{eventId:1}})
  let calls = 0
  t.mock.method(globalThis,'fetch', async () => { calls++; throw Error('unexpected request') })
  freezeAuthorization(a)
  assert.equal(getJob(job.id)?.status, 'skipped')
  assert.equal(applyJobAction({action:'retry',ids:[job.id]}).changed.length, 0)
  assert.equal(scheduleAuthorizationSweep(), undefined)
  await assert.rejects(refreshAccountQQAuthorization(a), /冻结/)
  assert.equal(calls, 0)
  for (let i=0;i<2;i++) {
    const sweep = createJob({type:'qq.auth.refresh', status:'running', payload:{}})
    commitReport(sweep, {warning:'historical'})
  }
  assert.equal(getJobSummary().warnings, 1)
  assert.equal(listJobs({status:'attention'}).length, 0)
  bindQQAuthorization(a.userId,'uin=87002; qm_keyst=new')
  freezeAuthorization(a)
  assert.equal(getAccountByUserId(a.userId)?.qqAuthState,'active')
  assert.equal(getJobSummary().warnings, 0)
})

test('preload alerts require repeated optional failures and recover only from matching resources', async () => {
  const a = await make('87003')
  const b = await make('87004')
  const create = () => createJob({type:'library.refresh',status:'running',userId:a.userId,dedupeKey:a.qqUin,payload:{binding:a.qqUin}})
  const cold = preloadIssues(a,['猜你喜欢','收藏'])
  assert.deepEqual(cold.issues,['收藏'])
  commitReport(create(),{coldFailures:cold.cold})
  const repeated = preloadIssues(a,['猜你喜欢'])
  assert.deepEqual(repeated.issues,['猜你喜欢'])
  const warning = create()
  commitReport(warning, {warning:'猜你喜欢预载失败',issues:repeated.issues})
  assert.equal(listJobs({status:'attention'})[0].id,warning.id)
  const save = (user: typeof a) => {
    const args = [user.userId,accountScope(user),'recommendation:guess'] as const
    saveSnapshot(...args,{songs:[]},beginSnapshot(...args))
    reconcilePreloads()
  }
  save(b)
  assert.equal(getJob(warning.id)?.status,'warning')
  save(a)
  assert.equal(getJob(warning.id)?.status,'recovered')
  assert.equal(getJobSummary().warnings,0)
  assert.deepEqual(preloadIssues(a,['猜你喜欢']).cold,[])
  assert.equal(db.prepare('SELECT COUNT(*) FROM job_reports WHERE job_id=?').pluck().get(warning.id),1)
})

test('repeat authorization alerts show one timeline and recover after login', async () => {
  const { authorizationAlerts, reconcileAuthorizations } = await import('@/lib/core/job-alerts')
  const a = await make('87005')
  freezeAuthorization(a)
  const ids = []
  for (const checkedAt of ['2027-01-01T00:00:00Z','2027-01-02T00:00:00Z']) {
    const job = createJob({type:'qq.auth.refresh',status:'running',payload:{}})
    ids.push(job.id)
    commitReport(job,{warning:'failed',accounts:[{userId:a.userId,username:a.username,scope:accountScope(a),result:'已冻结',checkedAt}]})
  }
  const alerts = authorizationAlerts().filter(r => r.username === a.username)
  assert.equal(alerts.length,1)
  assert.equal(alerts[0].count,2)
  bindQQAuthorization(a.userId,'uin=87005; qm_keyst=new')
  reconcileAuthorizations()
  assert.ok(ids.every(id => getJob(id)?.status==='recovered'))
})
