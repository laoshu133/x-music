import assert from 'node:assert/strict'
import test from 'node:test'
import { GET } from '@/app/api/history/route'
import { db } from '@/lib/db'
import { saveQQLoginCookie } from '@/lib/db/qq-session'
import { bindQQAuthorization, getAccountByQQ } from '@/lib/db/accounts'
import { ensureTrack } from '@/lib/cache/store'
import { authorizeMusicAccount } from '@/lib/core/activation'
import { addEvent } from '@/lib/db/play-events'

test('history stays local, keeps over 100 plays and queues only one refresh per activation and binding', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected network') })
  saveQQLoginCookie('uin=o700002; qm_keyst=test-key')
  const account = getAccountByQQ('700002')!
  const song = ensureTrack({ source: 'tx', songmid: 'testSong', name: 'Fixture', singer: 'Test' })
  for (let i = 1; i <= 151; i++) addEvent(account.userId, account.qqUin, song.id, '320k', new Date(i*1000).toISOString(), 'local')
  const history = async () => (await (await GET(new Request('http://local/api/history?limit=180'))).json()).list
  const count = () => db.prepare("SELECT COUNT(*) FROM jobs WHERE type='library.refresh'").pluck().get()
  assert.equal((await history()).length, 151)
  assert.equal((await history())[0].playedAt, new Date(151000).toISOString())
  assert.equal(count(), 1)
  db.prepare("UPDATE jobs SET status='completed'").run()
  db.prepare('UPDATE qq_authorizations SET music_active_at=?').run(Date.now()-1801000)
  await history()
  assert.equal(count(), 2)
  bindQQAuthorization(account.userId, 'uin=o700003; qm_keyst=next')
  assert.deepEqual(await history(), [])
  assert.equal(count(), 3)
  db.prepare("UPDATE jobs SET status='completed'").run()
  authorizeMusicAccount(account.userId, 'uin=o700003; qm_keyst=renewed')
  assert.equal(count(), 4)
  await history()
  assert.equal(count(), 4)
  assert.equal(fetch.mock.callCount(), 0)
})

test('QQ rejection keeps local history and marks activation as partially successful', async t => {
  const { processJob } = await import('@/worker/index')
  const { createJob, getJob } = await import('@/lib/jobs')
  saveQQLoginCookie('uin=o700004; qm_keyst=test-key')
  const account = getAccountByQQ('700004')!
  db.prepare("UPDATE jobs SET status='completed'").run()
  const count = () => db.prepare('SELECT count(*) FROM play_events').pluck().get()
  const before = count()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, req: { code: 1000 } }))
  const job = createJob({ type: 'library.refresh', userId: account.userId, payload: { binding: account.qqUin } })
  assert.equal(await processJob('library.refresh'), true)
  assert.equal(getJob(job.id)?.status, 'warning')
  assert.match(getJob(job.id)?.error ?? '', /QQ 1000/)
  assert.equal(count(), before)
})
