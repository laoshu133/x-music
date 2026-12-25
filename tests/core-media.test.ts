import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ensureTrack, upsertTrackFileStatus } from '@/lib/cache/store'
import { appConfig } from '@/lib/config'
import { getTrackArtwork } from '@/lib/core/artwork'
import { authorizePlayerRequest } from '@/lib/core/auth'
import { fetchLyrics, parseLrcLyrics } from '@/lib/core/lyrics'
import { streamTrack } from '@/lib/core/playback'
import { songVirtualId } from '@/lib/core/virtual-ids'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { db } from '@/lib/db'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { createUser } from '@/lib/db/users'
import { handlePlaybackReportRequest } from '@/lib/emby/handlers/playback'
import { stream } from '@/lib/subsonic/media'

const { user } = await createUser({ username: 'media_fixture', password: randomUUID() })
const account = {
  ...bindQQAuthorization(user.id, 'uin=o701234; qm_keyst=test-key'),
  webdavDsn: 'https://storage.example/music/',
}
db.prepare('UPDATE user_emby_profiles SET source_webdav_dsn=? WHERE user_id=?').run(account.webdavDsn, user.id)
const song = { source: 'tx' as const, songmid: 'fixture', name: 'Fixture', singer: 'Test', interval: '00:10' }
const track = ensureTrack(song)
mkdirSync(appConfig.musicDir, { recursive: true })
const dir = mkdtempSync(join(appConfig.musicDir, 'media-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const path = join(dir, 'sample.mp3')
writeFileSync(path, '0123456789')
writeFileSync(join(dir, 'sample.lrc'), '[00:02.01][00:01.2]fixture\r\n')
writeFileSync(join(dir, 'cover.jpg'), 'cover')
upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: path, sizeBytes: 10 })
rememberVirtualSong(song)
const plays = () => db.prepare('SELECT * FROM play_events WHERE user_id=? AND track_id=?').all(user.id, track.id).length
const archiveJobs = () => db.prepare(`
  SELECT id FROM jobs WHERE user_id=? AND type='sync_webdav_track' AND json_extract(payload_json, '$.songmid')=?
`).all(user.id, song.songmid).length

function request(method = 'GET') {
  return new Request('https://player.example/stream?p=secret', {
    method, headers: { authorization: 'Bearer secret', cookie: 'token=secret', 'x-emby-token': 'secret', range: 'bytes=2-4' },
  })
}

test('local lyrics and artwork use sidecars, preserving multiple timestamps and HEAD', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network') })
  const lyrics = await fetchLyrics(song.songmid, undefined, account)
  assert.deepEqual(parseLrcLyrics(lyrics!), [
    { Start: 12_000_000, Text: 'fixture' }, { Start: 20_100_000, Text: 'fixture' },
  ])
  assert.equal(await (await getTrackArtwork(request(), song, account)).text(), 'cover')
  const head = await getTrackArtwork(request('HEAD'), song, account)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), '5')
  assert.equal(fetch.mock.callCount(), 0)
})

test('remote artwork receives only provider headers', async t => {
  const img = 'https://images.example/test.jpg'
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, _init: RequestInit) =>
    new Response('art', { headers: { 'content-type': 'image/jpeg' } }))
  const response = await getTrackArtwork(request(), { ...song, songmid: 'remote', img }, account)
  assert.equal(await response.text(), 'art')
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(url, img)
  assert.deepEqual([...new Headers(init?.headers).keys()], ['user-agent'])
})

test('archive requests isolate users, retain range and fall back to local after 404', async t => {
  const other = await createUser({ username: 'media_other', password: randomUUID() })
  const insert = db.prepare("INSERT INTO sync_events (user_id,type,status,payload_json) VALUES (?, 'webdav', 'uploaded', ?)")
  for (const [id, relativePath] of [[user.id, 'mine.mp3'], [other.user.id, 'other.mp3']]) {
    insert.run(id, JSON.stringify({ source: 'tx', songmid: song.songmid, relativePath, quality: '320k' }))
  }
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) =>
    init.method === 'HEAD' ? new Response(null) : new Response(null, { status: 404 }))
  const before = plays()
  const head = await streamTrack(request('HEAD'), song, account, '320k')
  assert.equal(head.body, null)
  assert.equal(head.status, 200)
  const response = await streamTrack(request(), song, account, '320k')
  assert.equal(response.status, 206)
  assert.equal(await response.text(), '234')
  assert.equal(plays(), before)
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[1]?.method), ['HEAD', 'GET'])
  for (const { arguments: [url, init] } of fetch.mock.calls) {
    assert.equal(String(url), 'https://storage.example/music/mine.mp3')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('range'), 'bytes=2-4')
    assert.doesNotMatch(JSON.stringify([...headers]), /secret/)
  }
})

test('Subsonic WebDAV starts defer reporting while direct starts record one play', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('012', {
    status: 206, headers: { 'content-range': 'bytes 0-2/10' },
  }))
  const start = request()
  start.headers.set('range', 'bytes=0-2')
  const before = plays()
  const jobs = archiveJobs()
  const response = await stream(start, new URLSearchParams(), account, song, [], false)
  assert.equal(response.status, 206)
  assert.equal(await response.text(), '012')
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(plays(), before)
  const direct = await streamTrack(start, song, account, '320k')
  assert.equal(direct.status, 206)
  await direct.body?.cancel()
  assert.equal(plays(), before + 1)
  assert.equal(archiveJobs(), jobs)
})

test('Subsonic download preserves raw bytes and MP3 HEAD advertises transcoding', async () => {
  const files = [{ path, quality: '320k' as const, created: '' }]
  const params = new URLSearchParams({ format: 'mp3', maxBitRate: '128' })
  const raw = await stream(request(), params, account, song, files, true)
  assert.equal(await raw.text(), '234')
  const head = await stream(request('HEAD'), params, account, song, files, false)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('accept-ranges'), 'none')
})

test('Emby progress does not submit a play and Stopped records one account play and archive request', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network') })
  const before = plays()
  for (const endpoint of ['Progress', 'Stopped']) {
    const path = '/Sessions/Playing/' + endpoint
    const report = new Request('https://player.example' + path, {
      method: 'POST', body: JSON.stringify({ ItemId: songVirtualId(song) }),
    })
    await authorizePlayerRequest(report, account)
    assert.equal((await handlePlaybackReportRequest(report, path))?.status, 204)
    assert.equal(plays(), before + Number(endpoint === 'Stopped'))
  }
  assert.equal(archiveJobs(), 1)
})
