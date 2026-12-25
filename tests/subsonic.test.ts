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
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { songVirtualId } from '@/lib/core/virtual-ids'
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
const local = { source: 'tx' as const, songmid: 'local', name: 'Sample & One', singer: 'Test', albumName: 'A', raw: { genre: 'TestGenre', time_public: '2022-05-01' }, interval: '01:11' }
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
  const [item] = (await call('getPlaylists')).playlists.playlist
  assert.equal(item.owner, u)
  assert.equal(item.public, false)
  assert.equal(item.duration, 71)
  assert.equal(item.coverArt, created.playlist.coverArt)
  const cover = await GET(new Request(url('getCoverArt', { id: item.coverArt })))
  assert.equal(cover.status, 200)
  assert.equal(await cover.text(), 'cover')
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
  assert.equal((await call('getCoverArt', { ...otherAuth, id: item.coverArt })).error.code, 70)
  assert.deepEqual((await call('getStarred2', otherAuth)).starred2.song, [])
  await call('deletePlaylist', { id: playlistId })
  await call('unstar', { id, albumId, artistId })
  assert.deepEqual((await call('getStarred2')).starred2.song, [])
  await call('scrobble', { id, submission: 'false' })
  await call('scrobble', { id, time: '1700000000000' })
  assert.equal(db.prepare('SELECT * FROM play_events WHERE user_id=?').all(user.id).length, 1)
})

test('live search merges by songmid and sends an uncached MP3 Range GET through shared playback without credentials', async t => {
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
  assert.deepEqual(modules, ['music.musicasset.PlaylistBaseRead'])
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
  assert.deepEqual((await call('getPlaylists', otherAuth)).playlists.playlist, [])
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

test('QQ failure schedules retry and local stars remain consistent in playlists and details', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('fixture offline') })
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
  const retry = { ...local, songmid: 'retryFixture', singer: 'Retry', albumName: 'Retry', raw: { songId: 221 } }
  rememberVirtualSong(retry)
  const key = songVirtualId(retry)
  const { artistId, albumId } = (await call('getSong', { id: key })).song
  assert.equal((await call('star', { id: key, artistId, albumId })).status, 'ok')
  assert.ok((await call('getArtist', { id: artistId })).artist.starred)
  assert.ok((await call('getAlbum', { id: albumId })).album.starred)
  assert.ok((await call('getSong', { id: key })).song.starred)
  const row = db.prepare('SELECT attempts, next_retry_at FROM user_favorites WHERE user_id=? AND desired_state=?')
    .get(user.id, 'favorite') as { attempts: number; next_retry_at: string }
  assert.equal(row.attempts, 1)
  assert.ok(row.next_retry_at)
  const { playlist } = await call('createPlaylist', { name: 'Test' })
  await call('updatePlaylist', { playlistId: playlist.id, comment: 'Mock', songIdToAdd: key })
  const detail = (await call('getPlaylist', { id: playlist.id })).playlist
  assert.equal(detail.comment, 'Mock')
  assert.equal(detail.owner, u)
  assert.ok(detail.entry[0].starred)
  assert.equal((await call('getStarred2')).starred2.song[0].id, key)
  await call('unstar', { id: key, artistId, albumId })
  assert.equal((await call('getPlaylist', { id: playlist.id })).playlist.entry[0].starred, undefined)
  assert.deepEqual((await call('getStarred2')).starred2.song, [])
})

test('QQ-only favorites resolve in details, successful removal overrides stale QQ lists', async t => {
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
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
  const state = db.prepare('SELECT sync_state FROM user_favorites f JOIN tracks t ON f.track_id=t.id WHERE user_id=? AND songmid=?')
    .get(user.id, mid)
  assert.deepEqual(state, { sync_state: 'synced' })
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
  assert.deepEqual(reports, [{ cookie, data: [{ id: '123412', type: 2, lastTime: 1731000000, listenCnt: 1 }] }])
})

test('submitted plays report only for authorized accounts and exact timestamp retries are ignored', async t => {
  const track = { ...local, songmid: 'submitFixture', raw: { songId: 7123 } }
  rememberVirtualSong(track)
  const args = { id: songVirtualId(track), time: '1731000000123' }
  const other = await createUser({ username: 'offline_submit', password: randomUUID() })
  const otherAuth = { u: other.user.username, t: createHash('md5').update(other.playerPassword + salt).digest('hex') }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, req: { code: 0 } }))
  assert.equal((await call('scrobble', { ...args, ...otherAuth })).status, 'ok')
  assert.equal(fetch.mock.callCount(), 0)
  bindQQAuthorization(user.id, 'uin=o700011; qm_keyst=test-key; euin=fixture')
  for (const submission of ['false', 'true', 'true']) {
    assert.equal((await call('scrobble', { ...args, submission })).status, 'ok')
  }
  assert.equal(fetch.mock.callCount(), 1)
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
