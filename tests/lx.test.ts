import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync, unlinkSync } from 'node:fs'
import test from 'node:test'
import { GET, POST, HEAD } from '../src/app/api/lx/music/[...path]/route'
import { bindQQAuthorization } from '../src/lib/db/accounts'
import { rememberVirtualSong } from '../src/lib/emby/virtual-store'
import { createUser } from '../src/lib/db/users'
import { db } from '../src/lib/db'
import { ensureTrack, upsertTrackFileStatus } from '../src/lib/cache/store'
import { decryptSecret, encryptSecret } from '../src/lib/security'

const base = 'http://localhost:8098/api/lx/music/'
const username = 'lx_listener'
const password = randomUUID()
const account = createUser({ username, password })

test('LX accepts player password via XiaoMusic headers or Basic only', async () => {
  const { playerPassword } = await account
  const config = (headers: HeadersInit) => GET(new Request(base + 'config', { headers }))
  assert.equal((await config({})).status, 401)
  assert.equal((await config({ 'x-user-name': username, 'x-user-token': password })).status, 401)
  const basic = 'Basic ' + Buffer.from(username + ':' + playerPassword).toString('base64')
  assert.deepEqual(await (await config({ authorization: basic })).json(), {
    'player.enableAuth': true, 'user.enablePublicRestriction': true,
  })
  assert.equal((await config({ 'x-user-name': username, 'x-user-token': playerPassword })).status, 200)
})

test('LX returns local and QQ songs, scoped URLs, HEAD and byte ranges', async t => {
  const { playerPassword } = await account
  const headers = { 'x-user-name': username, 'x-user-token': playerPassword, host: 'music.example', 'x-forwarded-proto': 'https' }
  const get = (path: string) => GET(new Request(base + path, { headers }))
  const post = (songInfo: unknown) => POST(new Request(base + 'url', {
    method: 'POST', headers, body: JSON.stringify({ songInfo, quality: '320k' }),
  }))
  const file = '/tmp/' + randomUUID() + '.mp3'
  writeFileSync(file, 'fixture')
  t.after(() => unlinkSync(file))
  const track = ensureTrack({ source: 'tx', songmid: 'local', name: 'demo', singer: 'tester' })
  upsertTrackFileStatus(track.id, '128k', 'ready', { finalPath: file })
  const song = { mid: 'remote', title: 'demo2', singer: [{ name: 'artist' }], interval: 90 }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).includes('getcdinfo')) return Response.json({ code: 0, cdlist: [{ disstid: 123, songlist: [song] }] })
    if (String(url).includes('songlist')) return Response.json({ code: 0, data: { list: [], sum: 0 } })
    return Response.json({ code: 0, req: { code: 0, data: { body: { item_song: [song] } } } })
  })
  const songs = await (await get('search?source=tx&name=demo&page=1&limit=20')).json()
  assert.deepEqual(songs.map((s: { songmid: string }) => s.songmid), ['local', 'remote'])
  assert.equal(songs[1].singer, 'artist')
  assert.equal(songs[1].raw, undefined)
  assert.deepEqual((await (await get('songList/search?text=demo')).json()).list, [])
  assert.equal((await (await get('songList/detail?id=123')).json()).list[0].songmid, 'remote')
  assert.equal((await get('progress?reqId=abc')).headers.get('content-type'), 'text/event-stream')
  assert.equal((await (await get('cache/check?songmid=local')).json()).exists, true)
  assert.equal((await (await get('cache/check?songmid=remote')).json()).exists, false)
  assert.equal((await post({ songmid: '../evil' })).status, 400)
  assert.equal((await post(songs[1])).status, 200)
  const { url } = await (await post(songs[0])).json()
  assert.equal(new URL(url).origin, 'https://music.example')
  assert.ok(!url.includes(playerPassword))
  const head = await HEAD(new Request(url, { method: 'HEAD' }))
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), '7')
  const range = await GET(new Request(url, { headers: { Range: 'bytes=1-3' } }))
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-range'), 'bytes 1-3/7')
  assert.equal(await range.text(), 'ixt')
  const expired = new URL(url)
  const data = JSON.parse(decryptSecret(expired.searchParams.get('ticket')!))
  expired.searchParams.set('ticket', encryptSecret(JSON.stringify({ ...data, expires: 1 })))
  assert.equal((await GET(new Request(expired))).status, 401)
  assert.equal((await GET(new Request(base + 'stream?ticket=invalid'))).status, 401)
  assert.equal(db.prepare('SELECT 1 FROM player_tokens').get(), undefined)
})

test('uncached LX Range GET resolves through Emby and returns the media redirect', async t => {
  const { user, playerPassword } = await account
  bindQQAuthorization(user.id, 'uin=o700009; qm_keyst=test-key')
  const songInfo = { source: 'tx' as const, songmid: 'uncached', name: 'Sample', singer: 'Test', types: [{ type: '320k' }] }
  rememberVirtualSong(songInfo)
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://source.example/music/url?key=fixture'
  t.after(() => { delete process.env.LX_MUSIC_SOURCE_SCRIPT })
  const requests: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).hostname !== 'source.example') return Response.json({})
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ url: 'https://cdn.example/sample.mp3' })
  })
  const issued = await POST(new Request(base + 'url', {
    method: 'POST', headers: { 'x-user-name': username, 'x-user-token': playerPassword },
    body: JSON.stringify({ songInfo, quality: '320k' }),
  }))
  const { url } = await issued.json()
  const response = await GET(new Request(url, { headers: { range: 'bytes=1-4096' } }))
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://cdn.example/sample.mp3')
  assert.deepEqual(requests, [{ source: 'tx', musicId: 'uncached', quality: '320k' }])
})
