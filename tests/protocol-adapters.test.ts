import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { dispatchPlayerRequest, resolveProtocol } from '@/lib/protocols/registry'

test('protocol routing reserves application URLs and prioritizes explicit namespaces', async () => {
  for (const path of ['/api/account', '/@player', '/%40player/app.js', '/_next/image', '/public/image']) {
    assert.equal(resolveProtocol(path), undefined)
  }
  assert.equal(resolveProtocol('/Users/Me')?.id, 'emby')
  assert.equal(resolveProtocol('/restoration')?.id, 'emby')
  assert.equal(resolveProtocol('/rest/ping.view')?.id, 'subsonic')
  assert.equal(resolveProtocol('/rest/ping')?.id, 'subsonic')
  const response = await dispatchPlayerRequest(new Request('https://local/rest/ping?f=json'))
  assert.equal((await response.json())['subsonic-response'].error.code, 40)
  const options = await dispatchPlayerRequest(new Request('https://local/rest/ping', { method: 'OPTIONS' }))
  assert.equal(options.status, 204)
  assert.match(options.headers.get('access-control-allow-headers')!, /Range/)
})

test('the core and adapters do not depend on sibling protocol implementations', () => {
  const root = resolve('src/lib')
  for (const layer of ['core', 'subsonic', 'emby']) {
    const dir = join(root, layer)
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue
      const path = join(dir, file)
      const source = readFileSync(path, 'utf8')
      for (const [, spec] of source.matchAll(/(?:from\s+|import\s*\(?\s*)['"]([^'"]+)['"]/g)) {
        const target = spec.startsWith('@/lib/') ? spec.slice(6) : relative(root, resolve(dirname(path), spec))
        const peer = target.split('/')[0]
        if (peer === 'emby' || peer === 'subsonic') assert.equal(peer, layer, layer + '/' + file + ' imports ' + target)
        assert.notEqual(target, 'protocols/registry')
        if (layer === 'core') assert.notEqual(peer, 'protocols')
        if (layer !== 'core' && /(?:playlists|recommendations|favorites|catalog|personal|images)\.ts$/.test(file)) {
          assert.ok(!['qq', 'cache', 'webdav', 'archive'].includes(peer) && target !== 'db',
            layer + '/' + file + ' must call core instead of ' + target)
          assert.doesNotMatch(source, /^const \w+\s*=\s*new Map/m)
        }
      }
    }
  }
})

test('a player login alone cannot start an unarchived QQ stream', async t => {
  const { createUser } = await import('@/lib/db/users')
  const { rememberVirtualSong } = await import('@/lib/core/virtual-store')
  const { songVirtualId } = await import('@/lib/core/virtual-ids')
  const { user, playerPassword } = await createUser({ username: 'offline_user', password: crypto.randomUUID() })
  const song = { songmid: 'offline-test', source: 'tx' as const, name: 'Fixture', singer: 'Artist' }
  rememberVirtualSong(song)
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected provider request') })
  const params = new URLSearchParams({ id: songVirtualId(song), u: user.username, p: playerPassword, f: 'json', v: '1.16.1', c: 'test' })
  const response = await dispatchPlayerRequest(new Request('https://local/rest/stream?' + params))
  assert.equal((await response.json())['subsonic-response'].error.code, 50)
  const auth = await dispatchPlayerRequest(new Request('https://local/Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: user.username, Pw: playerPassword }),
  }))
  assert.equal(auth.status, 428)
  params.delete('id')
  const ping = await dispatchPlayerRequest(new Request('https://local/rest/ping?' + params))
  assert.equal((await ping.json())['subsonic-response'].error.code, 50)
  assert.equal(fetch.mock.callCount(), 0)
})

test('a rejected QQ create cannot leave a private playlist behind', async t => {
  const { createUser } = await import('@/lib/db/users')
  const { bindQQAuthorization } = await import('@/lib/db/accounts')
  const { db } = await import('@/lib/db')
  const { user, playerPassword } = await createUser({ username: 'playlist_owner', password: crypto.randomUUID() })
  bindQQAuthorization(user.id, 'uin=o700775; qm_keyst=test')
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 403 }))
  const params = new URLSearchParams({ name: 'Rejected', u: user.username, p: playerPassword, f: 'json', v: '1.16.1', c: 'test' })
  const result = await dispatchPlayerRequest(new Request('https://local/rest/createPlaylist?' + params))
  assert.equal((await result.json())['subsonic-response'].status, 'failed')
  assert.ok(upstream.mock.callCount())
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='subsonic_playlists'").get(), undefined)
})

test('Emby and Subsonic share one QQ snapshot, ordered tracks and first-track cover per authorization', async t => {
  const { createUser } = await import('@/lib/db/users')
  const { bindQQAuthorization } = await import('@/lib/db/accounts')
  const { createLocalAccessToken } = await import('@/lib/core/tokens')
  const { user, playerPassword } = await createUser({ username: 'shared_snapshot', password: crypto.randomUUID() })
  const other = await createUser({ username: 'different_snapshot', password: crypto.randomUUID() })
  const cookie = 'uin=o706611; qm_keyst=snapshot; euin=fixture'
  const token = createLocalAccessToken(bindQQAuthorization(user.id, cookie))
  const otherToken = createLocalAccessToken(bindQQAuthorization(other.user.id, cookie.replace('706611', '706612')))
  const emby = (path: string, key = token) => dispatchPlayerRequest(new Request('https://local' + path, {
    headers: { 'X-Emby-Token': key },
  }))
  const sonic = (method: string, id = '') => dispatchPlayerRequest(new Request('https://local/rest/' + method + '?' +
    new URLSearchParams({ id, u: user.username, p: playerPassword, c: 'Amperfy', f: 'json', v: '1.16.1' })))
  let lists = 0
  let details = 0
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const href = String(input)
    if (href.startsWith('https://y.gtimg.cn/')) {
      return new Response(href.includes('sharedAlbum') ? 'first' : 'wrong', { headers: { 'content-type': 'image/jpeg' } })
    }
    if (href.includes('disstid=')) {
      details++
      const first = { mid: 'sharedFirst', id: 111, title: 'first', interval: 60, album: { mid: 'sharedAlbum' } }
      const second = { mid: 'sharedSecond', id: 112, title: 'second', interval: 17, album: { mid: 'otherAlbum' } }
      return Response.json({ code: 0, cdlist: [{ songlist: [first, {}, second, first] }] })
    }
    const req = JSON.parse(String(init?.body)).req
    if (req?.method !== 'GetPlaylistByUin') throw Error('recommendations offline')
    lists++
    const rows = lists === 1 ? [{ tid: 432, dirName: 'Shared fixture', songNum: 18 }] : []
    return Response.json({ code: 0, req: { code: 0, data: { v_playlist: rows } } })
  })
  const [a, b] = await Promise.all([sonic('getPlaylists'), emby('/Items?ParentId=x-music-music&IncludeItemTypes=Playlist')])
  const list = (await a.json())['subsonic-response'].playlists.playlist.find((p: {id: string}) => p.id === 'qq_432')
  const item = (await b.json()).Items.find((p: {Name: string}) => p.Name === list.name)
  assert.equal(list.songCount, 3)
  assert.equal(list.duration, 137)
  assert.equal(item.RecursiveItemCount, list.songCount)
  assert.equal(item.RunTimeTicks, list.duration * 10_000_000)
  assert.ok(item.ImageTags.Primary)
  const path = '/Playlists/' + item.Id + '/Items'
  const entries = (await (await sonic('getPlaylist', list.id)).json())['subsonic-response'].playlist.entry
  const page = await (await emby(path)).json()
  assert.equal(page.TotalRecordCount, 3)
  assert.deepEqual(page.Items.map((s: {Id: string}) => s.Id), entries.map((s: {id: string}) => s.id))
  const image = '/Items/' + item.Id + '/Images/Primary'
  assert.equal(await (await emby(image)).text(), 'first')
  assert.equal(await (await sonic('getCoverArt', list.coverArt)).text(), 'first')
  assert.equal(lists, 1)
  assert.equal(details, 1)
  assert.equal((await emby(path, otherToken)).status, 404)
  assert.equal((await emby(image, otherToken)).status, 204)
  bindQQAuthorization(user.id, 'uin=o706611; qm_keyst=changed; euin=fixture')
  assert.equal((await (await sonic('getPlaylist', list.id)).json())['subsonic-response'].playlist.songCount, 3)
  assert.equal(lists, 2)
  bindQQAuthorization(user.id, 'uin=o706613; qm_keyst=changed; euin=fixture')
  assert.equal((await (await sonic('getPlaylist', list.id)).json())['subsonic-response'].error.code, 70)
  assert.equal(lists, 3)
  assert.equal(details, 1)
})
