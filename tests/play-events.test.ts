import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { authorizePlayerRequest } from '@/lib/core/auth'
import { activatePlayHistory, playHistory, reportQQPlay, recentPlays } from '@/lib/core/history'
import { reportPlayback } from '@/lib/core/play-events'
import { songVirtualId } from '@/lib/core/virtual-ids'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { db } from '@/lib/db'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { createUser } from '@/lib/db/users'

async function fixture(id: number) {
  const { user } = await createUser({ username: 'events_' + id, password: randomUUID() })
  db.prepare('UPDATE player_profiles SET source_webdav_dsn=? WHERE user_id=?').run('https://storage.example/', user.id)
  return bindQQAuthorization(user.id, 'uin=o' + id + '; qm_keyst=fixture')
}
const song = { source: 'tx' as const, songmid: 'historySong', name: 'Test', singer: 'Artist', interval: '02:00', raw: { songId: 12345 } }
rememberVirtualSong(song)
const mediaId = songVirtualId(song)
const jobs = (id: string, type: string) => db.prepare('SELECT payload_json FROM jobs WHERE user_id=? AND type=?')
  .all(id, type) as { payload_json: string }[]

test('ampcast playbackReport v1 preserves high water mark, resets on next listen and accepts legacy submission', async t => {
  const { handleSubsonic } = await import('@/lib/subsonic')
  const account = await fixture(123710)
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
  t.mock.method(globalThis, 'fetch', async () => Response.json({data:{url:'https://cdn.example/music.mp3?token=SECRET'}}))
  const p = new URLSearchParams({u:account.embyUsername,p:account.embyPassword,c:'ampcast',id:mediaId,format:'mp3'})
  const stream = await handleSubsonic(new Request('https://example.org/rest/stream.view?' + p))
  assert.equal(stream.status, 302)
  async function call(method: string, args: Record<string,string>) {
    const params = new URLSearchParams({ u: account.embyUsername, p: account.embyPassword, c: 'ampcast', f: 'json', ...args })
    const response = await handleSubsonic(new Request('https://example.org/rest/' + method + '.view?' + params))
    return (await response.json())['subsonic-response']
  }
  const report = (state: string, positionMs: string) => call('reportPlayback', { state, positionMs, mediaId, mediaType: 'song' })
  assert.deepEqual((await call('getOpenSubsonicExtensions', {})).openSubsonicExtensions.find(
    (item: { name: string }) => item.name === 'playbackReport'), { name: 'playbackReport', versions: [1] })
  assert.equal((await call('reportPlayback', { state: 'stopped', mediaType: 'song', mediaId })).error.code, 10)
  assert.equal((await call('reportPlayback', { state: 'playing', mediaType: 'song', mediaId,
    positionMs: '110000', ignoreScrobble: 'true' })).status, 'ok')
  await report('stopped','0')
  assert.equal((await report('playing','-1')).error.code, 10)
  assert.equal((await report('invalid','1')).error.code, 10)
  for (const [state, ms] of [['starting','0'],['playing','0'],['paused','60000']]) assert.equal((await report(state,ms)).status,'ok')
  assert.deepEqual(playHistory(account), [])
  for (const [state, ms] of [['playing','60001'],['paused','500'],['stopped','0'],['stopped','0']]) {
    assert.equal((await report(state,ms)).status,'ok')
  }
  assert.deepEqual(db.prepare('SELECT max_position_ms FROM playback_sessions WHERE user_id=?').get(account.userId), { max_position_ms: 60001 })
  await call('scrobble', { id: mediaId, submission: 'true' })
  assert.equal(playHistory(account)[0].playCount, 1)
  assert.equal(jobs(account.userId,'history.report').length, 1)
  const archives = jobs(account.userId,'archive.track')
  assert.equal(archives.length, 1)
  assert.equal(JSON.parse(archives[0].payload_json).playback.quality, '320k')
  assert.equal(JSON.parse(archives[0].payload_json).playback.url, 'https://cdn.example/music.mp3?token=SECRET')
  await report('starting','0')
  await report('stopped','1')
  assert.equal(playHistory(account)[0].playCount, 1)
  await report('starting','0')
  await report('stopped','70000')
  assert.equal(playHistory(account)[0].playCount, 2)
})

test('Emby progress and stopped share a session, a bare stop does not imply completion', async () => {
  const { handlePlaybackReportRequest } = await import('@/lib/emby/handlers/playback')
  const account = await fixture(123711)
  async function send(path: string, PlaySessionId: string, PositionTicks?: number) {
    const request = new Request('https://example.org/Sessions/Playing/' + path, { method: 'POST',
      body: JSON.stringify({ ItemId: mediaId, PlaySessionId, PositionTicks }) })
    await authorizePlayerRequest(request, account)
    assert.equal((await handlePlaybackReportRequest(request, new URL(request.url).pathname))?.status, 204)
  }
  await send('Stopped','a')
  await send('Progress','b',600000000)
  assert.deepEqual(playHistory(account), [])
  await send('Progress','b',610000000)
  await send('Stopped','b',0)
  await send('Stopped','b',900000000)
  assert.equal(playHistory(account)[0].playCount, 1)
  assert.equal(jobs(account.userId,'history.report').length, 1)
  assert.equal(jobs(account.userId,'archive.track').length, 0)
})

test('QQ retry, binding check, second precision merge and unbounded local history', async t => {
  const account = await fixture(123712)
  const other = await fixture(123713)
  const userId = account.userId
  const playedAt = '2026-01-01T00:00:00.789Z'
  const input = { song, client: 'fixture', state: 'submitted' as const, quality: '320k' as const, playedAt }
  reportPlayback(account, input)
  reportPlayback(account, input)
  const [job] = jobs(userId, 'history.report')
  const payload = JSON.parse(job.payload_json)
  let writes = 0, reads = 0
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { req } = JSON.parse(String(init.body))
    if (req.method === 'ReportPlayRecentlyInfo') {
      writes++
      return Response.json({ code: 0, req: { code: 0, data: { ret: writes === 1 ? 1 : 0 } } })
    }
    reads++
    assert.equal(req.param.count, 100)
    const songList = [song.songmid,'imported'].map(mid => ({ track: { mid, title: mid }, lastTime: Math.floor(Date.parse(playedAt)/1000) }))
    return Response.json({ code: 0, req: { code: 0, data: { data: { songList } } } })
  })
  await reportQQPlay(payload, other.userId)
  assert.equal(writes, 0)
  await assert.rejects(reportQQPlay(payload, userId), /qq_request_failed/)
  await reportQQPlay(payload, userId)
  await reportQQPlay(payload, userId)
  assert.equal(writes, 2)
  await activatePlayHistory(account)
  assert.equal(reads, 1)
  assert.equal(recentPlays(account, 500).length, 2)
  assert.equal(playHistory(account).find(item => item.songmid === song.songmid)?.playCount, 1)
  assert.equal(jobs(userId, 'history.report').length, 1)
  assert.equal(jobs(userId, 'archive.track').length, 0)
  for (let i=1; i<=201; i++) reportPlayback(account, { ...input, playedAt: new Date(Date.parse(playedAt)+i*60000).toISOString() })
  assert.equal(recentPlays(account, 500).find(item => item.song.songmid === song.songmid)?.playCount, 202)
  const rebound = bindQQAuthorization(userId, 'uin=o123714; qm_keyst=new')
  await reportQQPlay(JSON.parse(jobs(userId, 'history.report')[1].payload_json), userId)
  assert.equal(writes, 2)
  assert.deepEqual(playHistory(rebound), [])
  assert.deepEqual(playHistory(other), [])
})

test('explicit player failure is correlated without logging arbitrary client data or recording completion', async t => {
  const { handlePlaybackReportRequest } = await import('@/lib/emby/handlers/playback')
  const account = await fixture(123715)
  const request = new Request('https://local/Sessions/Playing/Stopped', { method: 'POST',
    body: JSON.stringify({ ItemId: mediaId, PlaySessionId: 'private-session', Failed: true, IsCompleted: true,
      PositionTicks: 1200000000, ErrorMessage: 'https://cdn.example/?secret=sensitive' }) })
  await authorizePlayerRequest(request, account)
  const old = process.env.X_MUSIC_REQUEST_LOGS
  const errors = t.mock.method(console, 'error', () => {})
  const logs = t.mock.method(console, 'info', () => {})
  try {
    process.env.X_MUSIC_REQUEST_LOGS = 'true'
    await handlePlaybackReportRequest(request, '/Sessions/Playing/Stopped')
    const text = JSON.stringify([...errors.mock.calls, ...logs.mock.calls].map(call => call.arguments))
    assert.match(text, /client_report/)
    assert.doesNotMatch(text, /private-session|sensitive/)
    assert.equal(jobs(account.userId, 'archive.track').length, 0)
    assert.deepEqual(playHistory(account), [])
  } finally {
    if (old === undefined) delete process.env.X_MUSIC_REQUEST_LOGS
    else process.env.X_MUSIC_REQUEST_LOGS = old
  }
})
