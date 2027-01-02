import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { getTrackArtwork } from '@/lib/core/artwork'
import { fetchLyrics, parseLrcLyrics } from '@/lib/core/lyrics'
import { streamTrack, isWebdavFallback } from '@/lib/core/playback'
import { reportPlayback } from '@/lib/core/play-events'
import { createLocalAccessToken } from '@/lib/core/tokens'
import { songVirtualId } from '@/lib/core/virtual-ids'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { db } from '@/lib/db'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { createUser } from '@/lib/db/users'
import { handleAudioRequest } from '@/lib/emby/handlers/playback'
import { stream } from '@/lib/subsonic/media'

const { user } = await createUser({ username: 'media_fixture', password: randomUUID() })
db.prepare('UPDATE player_profiles SET source_webdav_dsn=? WHERE user_id=?').run(
  'https://storage.example/music/',
  user.id,
)
const account = bindQQAuthorization(user.id, 'uin=o701234; qm_keyst=test-key')
const song = {
  source: 'tx' as const,
  songmid: 'fixture',
  name: 'Fixture',
  singer: 'Test',
  albumName: 'Album',
  interval: '00:10',
}
rememberVirtualSong(song)
const plays = () => db.prepare('SELECT id FROM play_events WHERE user_id=?').all(user.id).length
const jobs = () => db.prepare("SELECT id FROM jobs WHERE user_id=? AND type='archive.track'").all(user.id).length
const request = (method = 'GET', range = 'bytes=2-4') =>
  new Request('https://player.example/stream?p=secret', {
    method,
    headers: { authorization: 'Bearer secret', cookie: 'token=secret', range },
  })

test('QQ authorization precedes LX and WebDAV', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null))
  await assert.rejects(streamTrack(request(), song, undefined, 'flac'))
  await assert.rejects(streamTrack(request(), song, { ...account, qqAuthState: 'missing', qqCookie: '' }, 'flac'))
  assert.equal(fetch.mock.callCount(), 0)
})

test('WebDAV lyrics and covers use shared paths after provider misses', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    if (!String(url).startsWith('https://storage.example/')) return new Response(null, { status: 404 })
    const filename = decodeURIComponent(new URL(url).pathname)
    if (filename === '/music/Test/Album/Test - Fixture.lrc') return new Response('[00:02.01][00:01.2]fixture\r\n')
    assert.equal(filename, '/music/Test/Album/cover.jpg')
    return new Response(init.method === 'HEAD' ? null : 'cover', { headers: { 'content-length': '5' } })
  })
  assert.deepEqual(parseLrcLyrics((await fetchLyrics(song.songmid, undefined, account))!), [
    { Start: 12_000_000, Text: 'fixture' },
    { Start: 20_100_000, Text: 'fixture' },
  ])
  assert.equal(await (await getTrackArtwork(request(), song, account)).text(), 'cover')
  const head = await getTrackArtwork(request('HEAD'), song, account)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), '5')
})

test('WebDAV fallback isolates accounts, forwards only range and records history without archiving audio', async (t) => {
  delete process.env.LX_MUSIC_SOURCE_SCRIPT
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(decodeURIComponent(String(url)), 'https://storage.example/music/Test/Album/Test - Fixture.flac')
    assert.deepEqual(new Headers(init.headers).get('range'), 'bytes=2-4')
    assert.doesNotMatch(JSON.stringify([...new Headers(init.headers)]), /secret/)
    return new Response(init.method === 'HEAD' ? null : '234', {
      status: 206,
      headers: { 'content-range': 'bytes 2-4/10' },
    })
  })
  const head = await streamTrack(request('HEAD'), song, account, 'flac')
  assert.equal(head.status, 206)
  assert.equal(head.body, null)
  assert.equal(isWebdavFallback(account, song.songmid), false)
  const client = JSON.stringify(['fixture', ''])
  const result = await stream(request(), new URLSearchParams({ c: 'fixture' }), account, song, false)
  assert.equal(result.headers.get('content-type'), 'audio/flac')
  assert.equal(await result.text(), '234')
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(isWebdavFallback(account, song.songmid, { client }), true)
  assert.equal(isWebdavFallback({ ...account, userId: 'another' }, song.songmid, { client }), false)
  assert.equal(isWebdavFallback({ ...account, qqUin: 'another' }, song.songmid, { client }), false)
  const event = { song, quality: '320k' as const, state: 'stopped' as const, positionMs: 9000, client }
  assert.equal(isWebdavFallback(account, song.songmid, { client: 'other' }), false)
  assert.equal(reportPlayback(account, event), true)
  assert.equal(plays(), 1)
  assert.equal(db.prepare("SELECT id FROM jobs WHERE type='history.report'").all().length, 1)
  assert.equal(jobs(), 1)
  assert.equal(db.prepare("SELECT json_extract(payload_json,'$.reason') FROM jobs WHERE user_id=? AND type='archive.track'").pluck().get(user.id), 'webdav_assets')
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
  fetch.mock.mockImplementation(async () => Response.json({ data: { url: 'https://cdn.example/music.flac' } }))
  const item = '/Audio/' + songVirtualId(song) + '/stream'
  const req = new Request('https://player.example' + item, {
    headers: { 'x-emby-token': createLocalAccessToken(account) },
  })
  const direct = await handleAudioRequest(req, item)
  assert.equal(direct?.status, 302)
  assert.equal(direct?.headers.get('location'), 'https://cdn.example/music.flac')
  assert.equal(isWebdavFallback(account, song.songmid), false)
  assert.equal(plays(), 1)
  assert.equal(jobs(), 1)
  assert.equal(reportPlayback(account, { ...event, client: 'other' }), true)
  assert.equal(plays(), 2)
  assert.equal(jobs(), 1)
  assert.equal(reportPlayback(account, { ...event, client: '' }), true)
  assert.equal(jobs(), 2)
})

test('encrypted filename with plaintext container respects HEAD, suffix range and invalid range', async (t) => {
  const song = {source:'tx' as const, name:'Encrypted', singer:'Test', songmid:'encryptedFixture'}
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
  t.mock.method(globalThis, 'fetch', async (url: URL) =>
    String(url).includes('api.example')
      ? Response.json({ data: { url: 'https://cdn.example/audio.mflac' } })
      : new Response('fLaC012345', { headers: { 'content-length': '10' } }),
  )
  const head = await streamTrack(request('HEAD'), song, account, 'flac')
  assert.equal(head.headers.get('content-type'), 'audio/flac')
  assert.equal(head.body, null)
  const tail = await streamTrack(request('GET', 'bytes=-3'), song, account, 'flac')
  assert.equal(tail.status, 206)
  assert.equal(tail.headers.get('content-range'), 'bytes 7-9/10')
  assert.equal(await tail.text(), '345')
  assert.equal((await streamTrack(request('GET', 'bytes=10-'), song, account, 'flac')).status, 416)
})

test('a fallback session cannot suppress archival for another session or be cleared by a download', async (t) => {
  delete process.env.LX_MUSIC_SOURCE_SCRIPT
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('fLaC'))
  const context = { client: 'same', sessionId: 'one' }
  const response = await streamTrack(request(), song, account, 'flac', context)
  await response.body?.cancel()
  assert.equal(isWebdavFallback(account, song.songmid, context), true)
  assert.equal(isWebdavFallback(account, song.songmid, { ...context, sessionId: 'two' }), false)
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
  fetch.mock.mockImplementation(async () => Response.json({ data: { url: 'https://cdn.example/test.flac' } }))
  await streamTrack(request(), song, account, 'flac', { ...context, download: true })
  assert.equal(isWebdavFallback(account, song.songmid, context), true)
  await streamTrack(request(), song, account, 'flac', context)
  assert.equal(isWebdavFallback(account, song.songmid, context), false)
})

test('existing WebDAV OGG is served under its own media type when FLAC and MP3 are absent', async t => {
  delete process.env.LX_MUSIC_SOURCE_SCRIPT
  t.mock.method(globalThis, 'fetch', async (url: URL) =>
    String(url).endsWith('.ogg') ? new Response(null, { headers: { 'content-length': '42' } }) : new Response(null, { status: 404 }))
  const head = await streamTrack(request('HEAD'), song, account, 'flac')
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'audio/ogg')
  assert.equal(head.headers.get('content-length'), '42')
})

test('same timestamp translations are kept in a single cue across old and new LRC', () => {
  assert.deepEqual(parseLrcLyrics('[00:01.2]original\n[00:01.200]translation\n[00:01.20]original'), [
    { Start: 12000000, Text: 'original / translation' },
  ])
})

test('missing QQ cover and lyrics fall back only to the authenticated WebDAV', async t => {
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const { hostname, pathname } = new URL(url)
    if (!hostname.endsWith('.example')) return new Response(null, {status:404})
    return new Response(pathname.endsWith('.lrc') ? '[00:01.000]' + hostname : hostname)
  })
  const other = { ...account, userId: randomUUID(), webdavDsn:'https://second.example/' }
  for (const identity of [account, other]) {
    const host = new URL(identity.webdavDsn!).hostname
    assert.equal(await (await getTrackArtwork(request(), song, identity)).text(), host)
    assert.equal(await fetchLyrics(song.songmid, undefined, identity), '[00:01.000]' + host)
  }
})

test('Emby image and lyric endpoints use the same WebDAV resources without opening audio', async t => {
  const { handleLyricsRequest } = await import('@/lib/emby/handlers/lyrics')
  const { handleImageRequest } = await import('@/lib/emby/handlers/images')
  const base = '/Items/' + songVirtualId(song)
  const headers = { 'x-emby-token': createLocalAccessToken(account) }
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const { hostname, pathname } = new URL(url)
    if (hostname !== 'storage.example') return new Response(null, { status: 404 })
    calls.push(decodeURIComponent(pathname))
    return pathname.endsWith('.lrc')
      ? new Response('[00:01.000]first\n[00:01.00]second')
      : new Response('img', { headers: { 'content-type': 'image/jpeg' } })
  })
  const image = base + '/Images/Primary'
  const lyrics = base + '/Lyrics'
  assert.equal(await (await handleImageRequest(new Request('https://player.example' + image, { headers }), image)).text(), 'img')
  const result = await handleLyricsRequest(new Request('https://player.example' + lyrics, { headers }), lyrics)
  assert.deepEqual((await result!.json()).Lyrics, [{ Start: 10000000, Text: 'first / second' }])
  assert.deepEqual(calls, ['/music/Test/Album/cover.jpg', '/music/Test/Album/Test - Fixture.lrc'])
})
