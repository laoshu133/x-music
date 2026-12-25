import assert from 'node:assert/strict'
import test from 'node:test'
import { GET } from '@/app/api/history/route'
import { db } from '@/lib/db'
import { saveQQLoginCookie } from '@/lib/db/qq-session'
import { bindQQAuthorization, getAccountByQQ } from '@/lib/db/accounts'
import { ensureTrack } from '@/lib/cache/store'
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
  assert.equal(fetch.mock.callCount(), 0)
})
