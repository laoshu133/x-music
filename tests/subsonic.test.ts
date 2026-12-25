import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { GET, POST, HEAD } from '@/app/rest/[method]/route'
import { createUser } from '@/lib/db/users'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { ensureTrack, upsertTrackFileStatus } from '@/lib/cache/store'
import { songVirtualId } from '@/lib/emby/virtual-ids'
import { db } from '@/lib/db'
import { safeRequestPath } from '@/lib/request-log'

const root = 'https://music.example/rest/'
const u = 'sub_test'
const password = randomUUID()
const { playerPassword, user } = await createUser({ username: u, password })
const salt = randomUUID()
const t = createHash('md5').update(playerPassword + salt).digest('hex')
const auth = { u, s: salt, t, v: '1.16.1', c: 'TrackFerry', f: 'json' }
const dir = mkdtempSync(join(tmpdir(), 'subsonic-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const local = { source: 'tx' as const, songmid: 'local', name: 'Sample & One', singer: 'Test', albumName: 'A', interval: '01:11' }
const id = songVirtualId(local)
for (const track of [local, { ...local, name: 'Sample Two', songmid: 'local2', albumName: 'B' }]) {
  const file = join(dir, track.songmid + '.mp3')
  writeFileSync(file, '0123456789')
  upsertTrackFileStatus(ensureTrack(track).id, '320k', 'ready', { finalPath: file, sizeBytes: 10 })
}
writeFileSync(join(dir, 'local.lrc'), '[00:01.15]Sample & text')
writeFileSync(join(dir, 'cover.jpg'), 'cover')
const url = (method: string, args: Record<string, string> = {}) => root + method + '.view?' + new URLSearchParams({ ...auth, ...args })
async function call(method: string, args: Record<string, string> = {}) {
  return (await (await GET(new Request(url(method, args)))).json())['subsonic-response']
}

test('TrackFerry token and player passwords work, malformed and incomplete credentials fail', async () => {
  assert.deepEqual(await call('ping'), { status: 'ok', version: '1.16.1', type: 'XMusic', openSubsonic: true, serverVersion: '1.0.0' })
  for (const p of [playerPassword, 'enc:' + Buffer.from(playerPassword).toString('hex')]) {
    const r = await POST(new Request(root + 'ping', { method: 'POST', body: new URLSearchParams({ u, p }) }))
    assert.match(await r.text(), /<subsonic-response xmlns="http:\/\/subsonic.org\/restapi" status="ok"/)
  }
  const invalid: Record<string, string>[] = [{ u }, { u, p: password }, { u, t }, { u, p: 'enc:gg' }, { u, t, s: 'wrong', p: playerPassword }]
  for (const args of invalid) {
    const r = await GET(new Request(root + 'getSong?' + new URLSearchParams({ ...args, id, f: 'json' })))
    assert.equal((await r.json())['subsonic-response'].error.code, 40)
  }
  assert.ok(!safeRequestPath(url('ping', { p: password })).includes(t))
  assert.ok(!safeRequestPath(url('ping', { p: password })).includes(password))
})

test('blank search3 pages local music, honors zero counts and never contacts QQ', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected') })
  const first = (await call('search3', { query: '', songCount: '1', artistCount: '0', albumCount: '0' })).searchResult3
  assert.equal(first.song[0].id, id)
  assert.equal(first.song[0].duration, 71)
  assert.equal(first.song[0].isLocal, true)
  assert.deepEqual(first.album, [])
  assert.deepEqual(first.artist, [])
  const second = (await call('search3', { query: '""', songOffset: '1', songCount: '1' })).searchResult3
  assert.equal(second.song[0].title, 'Sample Two')
  const albums = (await call('search3', { query: '', songCount: '0', albumCount: '1', albumOffset: '1' })).searchResult3
  assert.deepEqual(albums.song, [])
  assert.equal(albums.album[0].name, 'B')
  assert.equal((await call('getAlbum', { id: first.song[0].albumId })).album.song[0].id, id)
  assert.equal((await call('getArtist', { id: first.song[0].artistId })).artist.albumCount, 2)
  assert.equal((await call('getArtists')).artists.index[0].artist[0].name, 'Test')
  assert.equal((await call('getAlbumList2', { size: '1' })).albumList2.album.length, 1)
  assert.equal((await call('getRandomSongs', { size: '2' })).randomSongs.song.length, 2)
  assert.equal((await call('startScan')).scanStatus.count, 2)
  assert.equal((await call('getScanStatus')).scanStatus.scanning, false)
  assert.equal((await call('getLicense')).license.valid, true)
  assert.equal((await call('getOpenSubsonicExtensions')).openSubsonicExtensions.length, 2)
  assert.equal(fetch.mock.callCount(), 0)
})

test('streams, covers, lyrics and downloads use local media with correct wire formats', async () => {
  const xml = await GET(new Request(url('getSong', { id, f: 'xml' })))
  assert.match(await xml.text(), /title="Sample &amp; One"/)
  const head = await HEAD(new Request(url('stream', { id, format: 'raw' }), { method: 'HEAD' }))
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(head.body, null)
  const r = await GET(new Request(url('stream', { id, format: 'mp3', maxBitRate: '320' }), { headers: { range: 'bytes=2-5' } }))
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), 'bytes 2-5/10')
  assert.equal(await r.text(), '2345')
  assert.equal(await (await GET(new Request(url('download', { id })))).text(), '0123456789')
  assert.equal(await (await GET(new Request(url('getCoverArt', { id })))).text(), 'cover')
  assert.equal((await call('getLyricsBySongId', { id })).lyricsList.structuredLyrics[0].line[0].start, 1150)
  const lyrics = await GET(new Request(url('getLyrics', { artist: 'Test', title: local.name, f: 'xml' })))
  assert.match(await lyrics.text(), />\[00:01.15\]Sample &amp; text<\/lyrics>/)
})

test('playlists, stars and submitted scrobbles belong to the authenticated user', async () => {
  const created = await call('createPlaylist', { name: 'List', songId: id })
  const playlistId = created.playlist.id
  assert.equal((await call('getPlaylists')).playlists.playlist.length, 1)
  await call('updatePlaylist', { playlistId, songIdToAdd: id })
  assert.equal((await call('getPlaylist', { id: playlistId })).playlist.entry.length, 2)
  await call('updatePlaylist', { playlistId, songIndexToRemove: '0' })
  assert.equal((await call('getPlaylist', { id: playlistId })).playlist.entry.length, 1)
  const { albumId, artistId } = (await call('getSong', { id })).song
  await call('star', { id, albumId, artistId })
  assert.equal((await call('getStarred2')).starred2.artist[0].id, artistId)
  assert.equal((await call('getAlbumList2', { type: 'starred' })).albumList2.album[0].id, albumId)
  assert.equal((await call('getStarred2')).starred2.song[0].id, id)
  const other = await createUser({ username: 'other_user', password: randomUUID() })
  const otherAuth = { u: other.user.username, t: createHash('md5').update(other.playerPassword + salt).digest('hex') }
  assert.equal((await call('getPlaylist', { ...otherAuth, id: playlistId })).error.code, 70)
  assert.deepEqual((await call('getStarred2', otherAuth)).starred2.song, [])
  await call('deletePlaylist', { id: playlistId })
  await call('unstar', { id, albumId, artistId })
  assert.deepEqual((await call('getStarred2')).starred2.song, [])
  await call('scrobble', { id, submission: 'false' })
  await call('scrobble', { id, time: '1700000000000' })
  assert.equal(db.prepare('SELECT * FROM play_events WHERE user_id=?').all(user.id).length, 1)
})

test('live search merges by songmid and sends an uncached MP3 Range GET through Emby without credentials', async t => {
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key')
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://source.example/music/url?key=fixture'
  t.after(() => { delete process.env.LX_MUSIC_SOURCE_SCRIPT })
  const requests: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const target = new URL(input)
    if (target.hostname === 'source.example') {
      requests.push(JSON.parse(String(init.body)))
      return Response.json({ url: 'https://cdn.example/sample.mp3' })
    }
    return Response.json({ code: 0, req: { code: 0, data: { body: { item_song: [
      { mid: 'local', title: 'Sample duplicate' },
      { mid: 'remote', title: 'Sample QQ', singer: [{ name: 'QQ' }], file: { size_128mp3: 200 } },
    ] } } } })
  })
  const { song } = (await call('search3', { query: 'Sample' })).searchResult3
  assert.equal(song.length, 3)
  assert.equal(song[2].isLocal, false)
  const args = { id: song[2].id, format: 'mp3', maxBitRate: '192', estimateContentLength: 'true' }
  assert.equal((await call('getSong', args)).song.title, 'Sample QQ')
  const r = await GET(new Request(url('stream', args), { headers: { range: 'bytes=1-4096' } }))
  assert.equal(r.status, 302)
  assert.equal(r.headers.get('location'), 'https://cdn.example/sample.mp3')
  assert.deepEqual(requests, [{ source: 'tx', musicId: 'remote', quality: '128k' }])
})
