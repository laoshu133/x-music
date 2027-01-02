import { createHash, randomUUID } from 'node:crypto'
import { invalidateResource, readResource } from '@/lib/core/resources'
import assert from 'node:assert/strict'
import test from 'node:test'
import { GET, POST } from '@/app/rest/[method]/route'
import { createUser } from '@/lib/db/users'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { ensureTrack } from '@/lib/cache/store'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { songVirtualId } from '@/lib/core/virtual-ids'
import { db } from '@/lib/db'
import { rememberPlayback } from '@/lib/core/playback-source'
import { reportQQPlay } from '@/lib/core/history'
import { safeRequestPath } from '@/lib/request-log'

const root = 'https://music.example/rest/'
const u = 'sub_test'
const password = randomUUID()
const { playerPassword, user } = await createUser({ username: u, password })
const salt = randomUUID()
const t = createHash('md5').update(playerPassword + salt).digest('hex')
const auth = { u, s: salt, t, v: '1.16.1', c: 'TrackFerry', f: 'json' }
const account = bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
const local = { source: 'tx' as const, songmid: 'local', name: 'Sample & One', singer: 'Test', albumName: 'A', raw: { genre: 'TestGenre', time_public: '2022-05-01' }, interval: '01:11' }
const id = songVirtualId(local)
const fixture = [local, { ...local, name: 'Sample Two', songmid: 'local2', albumName: 'B' }]
for (const track of fixture) {
  ensureTrack(track)
  rememberVirtualSong(track)
}
await readResource(account, 'favorites', async () => fixture)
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

test('blank search3 pages the preloaded QQ library, honors zero counts and never contacts QQ', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected') })
  const first = (await call('search3', { query: '', songCount: '1', artistCount: '0', albumCount: '0' })).searchResult3
  assert.equal(first.song[0].id, id)
  assert.equal(first.song[0].duration, 71)
  assert.equal(first.song[0].isLocal, false)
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
  assert.deepEqual((await call('getOpenSubsonicExtensions')).openSubsonicExtensions.find(
    (extension: {name: string}) => extension.name === 'playbackReport'), { name: 'playbackReport', versions: [1] })
  assert.equal(fetch.mock.callCount(), 0)
})

test('QQ metadata is escaped in XML and unsupported local container stars fail', async () => {
  const xml = await GET(new Request(url('getSong', { id, f: 'xml' })))
  assert.match(await xml.text(), /title="Sample &amp; One"/)
  const { albumId, artistId } = (await call('getSong', { id })).song
  assert.equal((await call('star', { id, albumId, artistId })).error.code, 50)
  assert.equal((await call('getAlbumList2', { type: 'starred' })).error.code, 50)
  assert.equal((await call('getStarred2')).starred2.song[0].id, id)
})

test('submitted scrobbles belong to the authenticated user', async () => {
  await call('scrobble', { id, submission: 'false' })
  await call('scrobble', { id, time: '1700000000000' })
  assert.equal(db.prepare('SELECT * FROM play_events WHERE user_id=?').all(user.id).length, 1)
})

test('live search uses QQ results only and sends an uncached MP3 Range GET through shared playback without credentials', async t => {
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
  assert.equal(song.length, 2)
  assert.equal(song[0].title, 'Sample duplicate')
  assert.equal(song[1].isLocal, false)
  const args = { id: song[1].id, format: 'mp3', maxBitRate: '192', estimateContentLength: 'true' }
  assert.equal((await call('getSong', args)).song.title, 'Sample QQ')
  const r = await GET(new Request(url('stream', args), { headers: { range: 'bytes=1-4096' } }))
  assert.equal(r.status, 302)
  assert.equal(r.headers.get('location'), 'https://cdn.example/sample.mp3')
  assert.deepEqual(requests, [{ source: 'tx', musicId: 'remote', quality: '128k' }])
})

test('ampcast directory, genre, album, artist and rating requests use library ids', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('offline') })
  const ping = await GET(new Request(root + 'ping?' + new URLSearchParams({ ...auth, c: 'ampcast', v: '1.13.0' })))
  assert.equal((await ping.json())['subsonic-response'].version, '1.16.1')
  const artist = (await call('getIndexes', { musicFolderId: '1' })).indexes.index[0].artist[0]
  const album = (await call('getMusicDirectory', { id: artist.id })).directory.child[0]
  assert.equal(album.isDir, true)
  assert.equal((await call('getMusicDirectory', { id: album.id })).directory.child[0].id, id)
  for (const method of ['getAlbumInfo', 'getAlbumInfo2']) {
    assert.deepEqual((await call(method, { id: album.id })).albumInfo, {})
  }
  assert.deepEqual((await call('getArtistInfo2', { id: artist.id })).artistInfo2.similarArtist, [])
  assert.equal((await call('getSimilarSongs2', { id: artist.id, count: '1' })).similarSongs2.song.length, 1)
  assert.equal((await call('getTopSongs', { artist: artist.name })).topSongs.song[0].id, id)
  assert.deepEqual((await call('getInternetRadioStations')).internetRadioStations.internetRadioStation, [])
  assert.deepEqual((await call('getVideos')).videos.video, [])
  assert.equal((await call('createShare', { id })).error.code, 50)
  const genre = 'TestGenre'
  assert.deepEqual((await call('getGenres')).genres.genre, [{ value: genre, songCount: 2, albumCount: 2 }])
  assert.equal((await call('getSongsByGenre', { genre, offset: '1', count: '1' })).songsByGenre.song[0].title, 'Sample Two')
  assert.equal((await call('getAlbumList2', { type: 'byGenre', genre })).albumList2.album.length, 2)
  assert.equal((await call('getAlbumList2', { type: 'byYear', fromYear: '2029', toYear: '2020' })).albumList2.album.length, 2)
  assert.equal((await call('getAlbumList2', { type: 'byYear', fromYear: '2019', toYear: '2010' })).albumList2.album.length, 0)
  for (const [method, key, item] of [['getArtist', 'artist', artist.id], ['getAlbum', 'album', album.id], ['getSong', 'song', id]]) {
    assert.equal((await call('setRating', { id: item, rating: '4' })).status, 'ok')
    assert.equal((await call(method, { id: item }))[key].userRating, 4)
  }
  assert.equal((await call('getAlbumList2', { type: 'highest' })).albumList2.album[0].id, album.id)
  assert.equal((await call('setRating', { id, rating: '6' })).error.code, 10)
  await call('setRating', { id, rating: '0' })
  assert.equal((await call('getSong', { id })).song.userRating, undefined)
  assert.equal(fetch.mock.callCount(), 0)
})

test('ampcast QQ playlists are scoped, read-only and expose playable stable ids', async t => {
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
  const mockSong = { mid: 'dailyFixture', id: 111, title: 'Daily', singer: [{ name: 'Fake' }], album: { name: 'Fixture' } }
  const modules: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (String(input).includes('disstid=123456')) {
      return Response.json({ code: 0, cdlist: [{ dissname: 'QQ Test', songlist: [mockSong] }] })
    }
    const key = JSON.parse(String(init?.body)).req.module
    modules.push(key)
    const data: Record<string, unknown> = {
      'music.musicasset.PlaylistBaseRead': { v_playlist: [{ tid: 123456, dirName: 'QQ Test', songNum: 1 }] },
      'music.recommend.RecommendFeed': { v_shelf: [{ v_niche: [{ v_card: [{ id: '7804423650', title: '每日30首' }] }] }] },
      'music.srfDissInfo.DissInfo': { songlist: [mockSong, mockSong] },
      'music.getSession.session': { session: { uid: 'uid', sid: 'session', vkey: 'mock' } },
      'music.radioProxy.MbTrackRadioSvr': { tracks: Array.from({ length: 5 }, (_, i) => ({
        ...mockSong, mid: 'guess' + modules.length + '_' + i, title: 'Guess',
      })) },
    }
    return Response.json({ code: 0, req: { code: 0, data: data[key] } })
  })
  const lists = (await call('getPlaylists', { c: 'ampcast' })).playlists.playlist
  assert.deepEqual(lists.map((p: { name: string }) => p.name), ['每日推荐', '猜你喜欢', 'QQ Test'])
  assert.ok(modules.includes('music.musicasset.PlaylistBaseRead'))
  assert.ok(modules.includes('music.musicasset.PlaylistFavRead'))
  for (const list of lists) {
    assert.notEqual(list.owner, u)
    for (const method of ['createPlaylist', 'updatePlaylist', 'deletePlaylist']) {
      assert.equal((await call(method, { playlistId: list.id, name: 'blocked' })).error.code, 50)
    }
    const detail = (await call('getPlaylist', { id: list.id, c: 'ampcast' })).playlist
    assert.equal(detail.owner, list.owner)
    assert.equal(detail.songCount, detail.entry.length)
    assert.equal(detail.entry[0].title, list.id === 'qq_guess' ? 'Guess' : 'Daily')
    assert.equal((await call('getSong', { id: detail.entry[0].id })).song.title, detail.entry[0].title)
  }
  const own = (await call('getPlaylists', { c: 'Amperfy' })).playlists.playlist
  assert.equal(own.length, 3)
  for (const row of own) {
    assert.equal(row.owner, u)
    assert.equal(row.public, false)
    assert.ok(row.coverArt)
    assert.ok(row.songCount > 0)
    assert.equal((await call('deletePlaylist', { id: row.id, c: 'Amperfy' })).error.code, 50)
  }
  assert.equal((await call('getPlaylist', { id: 'qq_555555' })).error.code, 70)
  const other = await createUser({ username: 'withoutqq', password: randomUUID() })
  const otherAuth = { u: other.user.username, t: createHash('md5').update(other.playerPassword + salt).digest('hex') }
  assert.equal((await call('getPlaylist', { ...otherAuth, id: 'qq_daily' })).error.code, 50)
  assert.equal((await call('getPlaylists', otherAuth)).error.code, 50)
  const alt = bindQQAuthorization(other.user.id, 'uin=o700029; qm_keyst=other; euin=fixture')
  await readResource(alt, 'favorites', async () => [])
  const key = songVirtualId({ ...local, songmid: 'dailyFixture' })
  assert.equal((await call('scrobble', { id: key, time: 'oops' })).error.code, 10)
  for (const submission of ['false', 'true', 'true']) {
    assert.equal((await call('scrobble', { id: key, time: '1730000000000', submission })).status, 'ok')
  }
  assert.equal((await call('getSong', { id: key })).song.playCount, 1)
  assert.equal((await call('getSong', { ...otherAuth, id: key })).song.playCount, 0)
  assert.equal((await call('getAlbumList2', { type: 'recent' })).albumList2.album[0].coverArt, key)
  assert.deepEqual((await call('getAlbumList2', { ...otherAuth, type: 'recent' })).albumList2.album, [])
})

test('QQ rejects a star without local writes or retries', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('fixture offline') })
  const retry = { ...local, songmid: 'retryFixture', raw: { songId: 221 } }
  rememberVirtualSong(retry)
  const key = songVirtualId(retry)
  const before = db.prepare('SELECT COUNT(*) FROM jobs').pluck().get()
  assert.equal((await call('star', { id: key })).status, 'failed')
  assert.equal((await call('getSong', { id: key })).song.starred, undefined)
  assert.equal(db.prepare('SELECT COUNT(*) FROM jobs').pluck().get(), before)
})

test('QQ-only favorites resolve in details, successful removal overrides stale QQ lists', async t => {
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
  invalidateResource(account, 'favorites')
  const mid = 'remoteFavorite'
  const key = songVirtualId({ ...local, songmid: mid })
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 0, req_0: { code: 0, data: {
      songlist: [{ id: 711, mid, title: 'Remote Favorite', singer: [{ name: 'Mock' }] }],
      m_fan: { [mid]: false }, retCode: 0, result: { dirId: 201, songlist: [{ backendSongId: 711, songId: 711, songType: 0 }] },
    } },
  }))
  const remote = (await call('getStarred2')).starred2.song.find((s: { id: string }) => s.id === key)
  assert.ok(remote.starred)
  assert.equal((await call('getSong', { id: key })).song.starred, remote.starred)
  assert.equal((await call('unstar', { id: key })).status, 'ok')
  assert.equal((await call('getSong', { id: key })).song.starred, undefined)
  assert.equal((await call('getStarred2')).starred2.song.some((s: { id: string }) => s.id === key), false)
})

test('ampcast initial GET and progress do not count, one committed scrobble reports QQ once even on failure', async t => {
  const cookie = 'uin=o700011; qm_keyst=test-key; euin=fixture'
  bindQQAuthorization(user.id, cookie)
  const mock = { ...local, songmid: 'streamFixture', raw: { songId: 123412 }, types: [{ type: '128k' }] }
  rememberVirtualSong(mock)
  const key = songVirtualId(mock)
  const reports: unknown[] = []
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://source.example/music/url?key=fixture'
  t.after(() => { delete process.env.LX_MUSIC_SOURCE_SCRIPT })
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (new URL(input).hostname === 'source.example') return Response.json({ url: 'https://cdn.example/mock.mp3' })
    const req = JSON.parse(String(init?.body)).req
    if (req?.method === 'ReportPlayRecentlyInfo') reports.push({ cookie: new Headers(init?.headers).get('cookie'), data: req.param.data })
    throw Error('mock offline')
  })
  const start = await GET(new Request(url('stream', { id: key, c: 'ampcast' }), { headers: { range: 'bytes=0-' } }))
  assert.equal(start.status, 302)
  await call('scrobble', { id: key, submission: 'false' })
  assert.equal((await call('getSong', { id: key })).song.playCount, 0)
  assert.equal(reports.length, 0)
  for (let i = 0; i < 2; i++) {
    const result = await call('scrobble', { id: key, submission: 'true', time: '1731000000123' })
    assert.equal(result.status, 'ok')
  }
  const song = (await call('getSong', { id: key })).song
  assert.equal(song.playCount, 1)
  assert.equal(song.played, new Date(1731000000123).toISOString())
  const jobs = db.prepare(`SELECT payload_json FROM jobs WHERE type='history.report' AND user_id=?
    AND dedupe_key IN (SELECT CAST(id AS TEXT) FROM play_events WHERE user_id=? AND played_at=?)`)
    .all(user.id, user.id, song.played) as { payload_json: string }[]
  assert.equal(jobs.length, 1)
  await assert.rejects(reportQQPlay(JSON.parse(jobs[0].payload_json), user.id), /qq_request_failed/)
  assert.deepEqual(reports, [{ cookie, data: [{ id: '123412', type: 2, lastTime: 1731000000, listenCnt: 1 }] }])
})

test('submitted plays report only for authorized accounts and exact timestamp retries are ignored', async t => {
  const track = { ...local, songmid: 'submitFixture', raw: { songId: 7123 } }
  rememberVirtualSong(track)
  const args = { id: songVirtualId(track), time: '1731000000123' }
  const other = await createUser({ username: 'offline_submit', password: randomUUID() })
  const otherAuth = { u: other.user.username, t: createHash('md5').update(other.playerPassword + salt).digest('hex') }
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => Response.json({ code: 0, req: { code: 0 } }))
  assert.equal((await call('scrobble', { ...args, ...otherAuth })).status, 'failed')
  assert.equal(fetch.mock.callCount(), 0)
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
  for (const submission of ['false', 'true', 'true']) {
    assert.equal((await call('scrobble', { ...args, submission })).status, 'ok')
  }
  const event = db.prepare("SELECT e.id FROM play_events e JOIN tracks t ON t.id=e.track_id WHERE t.songmid=? AND e.user_id=?")
    .get(track.songmid, user.id) as { id: number }
  for (let n = 0; n < 2; n++) await reportQQPlay({ eventId: event.id }, user.id)
  assert.equal(fetch.mock.calls.filter(({ arguments: [, init] }) => String(init?.body).includes('ReportPlayRecentlyInfo')).length, 1)
  assert.equal((await call('getSong', args)).song.playCount, 1)
})

test('QQ playlists share exact counts, durations and account-scoped artwork across XML and JSON', async t => {
  const { user: client, playerPassword } = await createUser({ username: 'playlist_fixture', password: randomUUID() })
  bindQQAuthorization(client.id, 'uin=o700019; qm_keyst=playlist-test; euin=fixture')
  const credentials = { c: 'Amperfy', u: client.username, t: createHash('md5').update(playerPassword + salt).digest('hex') }
  let reads = 0
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const href = String(input)
    if (href.startsWith('https://y.gtimg.cn/')) {
      assert.equal(new Headers(init?.headers).has('cookie'), false)
      return new Response(href.endsWith('fixture.jpg') ? 'playlist' : 'album', { headers: { 'content-type': 'image/jpeg' } })
    }
    if (href.includes('disstid=')) {
      reads++
      if (href.includes('disstid=347')) {
        return Response.json({ code: 0, cdlist: [{ songlist: [], logo: 'https://y.gtimg.cn/fixture.jpg' }] })
      }
      const song = { mid: 'testCover', id: 1011, title: 'A & B', interval: 53, album: { mid: 'fixtureAlbum' } }
      return Response.json({ code: 0, cdlist: [{ songlist: [song, {}, song] }] })
    }
    if (new Headers(init?.headers).get('cookie')?.includes('700011')) {
      return Response.json({ code: 0, req: { code: 0, data: { v_playlist: [] } } })
    }
    const module = JSON.parse(String(init?.body)).req.module
    if (module !== 'music.musicasset.PlaylistBaseRead') throw Error('recommendations offline')
    return Response.json({ code: 0, req: { code: 0, data: { v_playlist: [
      { tid: 345, dirName: 'List & One', songNum: 18, picUrl: 'https://y.gtimg.cn/fixture.jpg', updateTime: 1738469106 },
      { tid: 346, dirName: 'List Two', songNum: 2 },
      { tid: 347, dirName: 'Empty with logo', songNum: 0 },
    ] } } })
  })
  const items = (await call('getPlaylists', credentials)).playlists.playlist
  const list = items.find((p: { id: string }) => p.id === 'qq_345')
  assert.equal(list.owner, client.username)
  assert.equal(list.public, false)
  assert.equal(list.songCount, 2)
  assert.equal(list.duration, 106)
  assert.equal(list.changed, '2025-02-02T04:05:06.000Z')
  const xml = await POST(new Request(root + 'getPlaylist', { method: 'POST', body: new URLSearchParams({
    ...auth, ...credentials, id: list.id, f: 'xml',
  }) }))
  const text = await xml.text()
  assert.match(text, /name="List &amp; One" owner="playlist_fixture" public="false"/)
  assert.match(text, /songCount="2" duration="106"/)
  assert.equal(text.match(/<entry /g)?.length, 2)
  const detail = (await call('getPlaylist', { ...credentials, id: list.id })).playlist
  assert.equal(detail.coverArt, list.coverArt)
  assert.equal(detail.entry.length, list.songCount)
  const empty = items.find((p: { id: string }) => p.id === 'qq_347')
  assert.equal(empty.songCount, 0)
  assert.equal(empty.coverArt, 'pl_qq_347')
  assert.equal((await call('getPlaylist', { ...credentials, id: empty.id })).playlist.coverArt, empty.coverArt)
  for (const [key, expected] of [[list.coverArt, 'playlist'], ['qq_346', 'album'], [empty.coverArt, 'playlist']]) {
    const response = await GET(new Request(url('getCoverArt', { ...credentials, id: key, size: '200' })))
    assert.equal(response.headers.get('content-type'), 'image/jpeg')
    assert.equal(await response.text(), expected)
  }
  assert.equal(reads, 3)
  assert.equal((await call('getCoverArt', { id: list.coverArt })).error.code, 70)
})

test('both lyrics methods and artwork read independent sidecars for a playing song', async ctx => {
  db.prepare('UPDATE player_profiles SET source_webdav_dsn=? WHERE user_id=?').run('https://dav.example/', user.id)
  ctx.after(() => { db.prepare('UPDATE player_profiles SET source_webdav_dsn=NULL WHERE user_id=?').run(user.id) })
  ctx.mock.method(globalThis, 'fetch', async (url: URL) => {
    const {hostname,pathname} = new URL(url)
    if (hostname !== 'dav.example') return new Response(null,{status:404})
    if (pathname.endsWith('cover.jpg')) return new Response('image', {headers:{'content-type':'image/jpeg'}})
    if (pathname.endsWith('.lrc')) return new Response('[00:01.2]original\n[00:01.20]translation')
    throw new Error('unexpected audio request')
  })
  const track = { ...local, songmid: 'asset-fixture', singer: 'Test、Guest' }
  const id = songVirtualId(track)
  rememberVirtualSong(track)
  rememberPlayback({ ...account, webdavDsn: 'https://dav.example/' }, track, {}, null)
  const lyrics = (await call('getLyricsBySongId', { id })).lyricsList.structuredLyrics[0]
  assert.deepEqual(lyrics.line, [{start:1200, value:'original / translation'}])
  const xml = await GET(new Request(url('getLyricsBySongId', { id, f:'xml' })))
  assert.match(await xml.text(), /<line start="1200">original \/ translation<\/line>/)
  assert.equal((await call('getLyrics', { title:' Sample & One ', artist:'Guest / test' })).lyrics.value, '[00:01.200]original / translation')
  assert.equal(await (await GET(new Request(url('getCoverArt', {id})))).text(), 'image')
})
