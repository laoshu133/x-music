import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createUser } from '@/lib/db/users'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { db } from '@/lib/db'
import { invalidateResource, patchResource, peekResource, readResource, schedule } from '@/lib/core/resources'
import { accountScope } from '@/lib/core/account-scope'
import { dispatchPlayerRequest } from '@/lib/protocols/registry'
import { createLocalAccessToken } from '@/lib/core/tokens'
import { playlistVirtualId, songVirtualId } from '@/lib/core/virtual-ids'
import { rememberVirtualSong } from '@/lib/core/virtual-store'
import { decryptQQMusicAg1Request } from '@/lib/qq/crypto'

const { user, playerPassword } = await createUser({ username: 'resource_tests', password: crypto.randomUUID() })
const account = bindQQAuthorization(user.id, 'uin=o850001; qm_keyst=unit-key; euin=unit-user')
const other = await createUser({ username: 'resource_tests2', password: crypto.randomUUID() })
const second = bindQQAuthorization(other.user.id, 'uin=o850002; qm_keyst=other-key; euin=unit-user')
const scope = accountScope(account)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('QQ renewal shares a flight, but account, binding and inactive credentials never share data', async () => {
  const gate = deferred<number>()
  let calls = 0
  const load = () => { calls++; return gate.promise }
  const first = readResource(account, 'shared', load)
  const renewed = readResource({ ...account, qqCookie: 'uin=o850001; qm_keyst=new' }, 'shared', load)
  gate.resolve(42)
  assert.deepEqual(await Promise.all([first, renewed]), [42, 42])
  assert.equal(calls, 1)
  assert.equal(peekResource({ ...account, userId: second.userId }, 'shared'), undefined)
  assert.equal(peekResource({ ...account, qqUin: second.qqUin }, 'shared'), undefined)
  await assert.rejects(readResource({ ...account, qqAuthState: 'expired' }, 'shared', load), /authorization/)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM music_snapshots').all()), /unit-key|unit-user/)
})

test('a successful write detaches earlier reads and invalidates dependent resources', async () => {
  await readResource(account, 'favorites', async () => ['old'])
  await readResource(account, 'playlists:created', async () => [88])
  await readResource(account, 'recommendation:guess', async () => ['guess'])
  await readResource(second, 'playlist:88', async () => ['other'])
  const gate = deferred<string[]>()
  const pending = readResource(account, 'favorites', () => gate.promise, { fresh: true })
  const pendingDetail = readResource(account, 'playlist:88', () => gate.promise)
  patchResource<string[]>(account, 'favorites', songs => ['new', ...songs])
  assert.equal(peekResource(account, 'playlists:created'), undefined)
  assert.equal(peekResource(account, 'recommendation:guess'), undefined)
  await readResource(account, 'playlist:88', async () => ['current'])
  gate.resolve(['obsolete'])
  await Promise.all([pending, pendingDetail])
  assert.deepEqual(peekResource(account, 'favorites')?.value, ['new', 'old'])
  assert.deepEqual(peekResource(account, 'playlist:88')?.value, ['current'])
  assert.deepEqual(peekResource(second, 'playlist:88')?.value, ['other'])
})

test('worker conditional fill respects concurrent cold writes, updates, deletion and hot cache coherence', async () => {
  const external = db.prepare(`UPDATE music_snapshots SET updated_at=updated_at+1, value_json=?
    WHERE user_id=? AND scope=? AND resource='worker'`)
  const gate = deferred<string>()
  const pending = readResource(account, 'worker', () => gate.promise, { priority: 'background' })
  assert.equal(external.run('"web"', user.id, scope).changes, 1)
  gate.resolve('obsolete')
  await pending
  assert.equal(peekResource(account, 'worker')?.value, 'web')
  const update = readResource(account, 'worker', async () => 'worker', { fresh: true })
  external.run('"updated"', user.id, scope)
  await update
  assert.equal(peekResource(account, 'worker')?.value, 'updated')
  const removed = readResource(account, 'worker', async () => 'worker', { fresh: true })
  db.prepare("DELETE FROM music_snapshots WHERE resource='worker'").run()
  await removed
  assert.equal(peekResource(account, 'worker'), undefined)
})

test('SWR refreshes once per TTL and daily data cannot cross Shanghai midnight', async t => {
  const account = { ...second, qqUin: 'time-test' }
  let now = Date.parse('2036-10-01T15:59:59Z')
  t.mock.method(Date, 'now', () => now)
  for (const [key, minutes] of [['recommendation:daily', 0], ['favorites', 5], ['playlists:created', 10],
    ['playlist:44', 30], ['recommendation:guess', 2]] as const) {
    invalidateResource(account, key)
    let calls = 0
    const load = async () => ++calls
    await readResource(account, key, load)
    if (!minutes) {
      now += 2000
      assert.equal(await readResource(account, key, load), 2)
      continue
    }
    now += minutes * 60000 - 100
    assert.equal(await readResource(account, key, load), 1)
    assert.equal(calls, 1)
    now += 200
    assert.deepEqual(await Promise.all([readResource(account, key, load), readResource(account, key, load)]), [1, 1])
    await setImmediate()
    assert.equal(peekResource(account, key)?.value, 2)
    assert.equal(calls, 2)
  }
  invalidateResource(account, 'favorites')
})

test('foreground takes precedence, background leaves capacity, failures back off', async () => {
  const gate = deferred<void>()
  const order: number[] = []
  const run = (i: number) => async () => { order.push(i); await gate.promise }
  const pending = [0, 1, 2, 3, 4].map(i => schedule(run(i), () => 'background'))
  await setImmediate()
  assert.deepEqual(order, [0, 1, 2])
  pending.push(schedule(run(5)), schedule(run(6)))
  await setImmediate()
  assert.deepEqual(order, [0, 1, 2, 5])
  gate.resolve()
  await Promise.all(pending)
  assert.deepEqual(order, [0, 1, 2, 5, 6, 3, 4])
  let calls = 0
  const fail = async () => { calls++; throw Error('offline') }
  await assert.rejects(readResource(account, 'failure', fail), /offline/)
  await assert.rejects(readResource(account, 'failure', fail), /temporarily/)
  assert.equal(calls, 1)
})

test('Subsonic creates an owned QQ list, Emby edits and deletes it, and mismatched ownership fails closed', async t => {
  const token = createLocalAccessToken(account)
  const sonic = async (method: string, input: Record<string, string>) => {
    const params = new URLSearchParams({ u: user.username, p: playerPassword, f: 'json', c: 'ampcast', ...input })
    return (await (await dispatchPlayerRequest(new Request('https://local/rest/' + method + '?' + params))).json())['subsonic-response']
  }
  const emby = (path: string, method: string) => dispatchPlayerRequest(new Request('https://local' + path, {
    method, headers: { 'X-Emby-Token': token },
  }))
  const song = { source: 'tx' as const, songmid: 'editTest', name: 'Fixture', singer: 'Author', raw: { songId: 45 } }
  rememberVirtualSong(song)
  let exists = false
  let added = false
  let owner = account.qqUin
  let title = 'Fixture'
  let desc = 'Keep'
  let confirm = true
  let directoryId = 23
  const writes: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    if (String(input).includes('disstid=450')) return Response.json({ code: 0, cdlist: [{
      songlist: added ? [{ mid: song.songmid, title: song.name, id: 45 }] : [],
    }] })
    if (String(input).includes('encoding=ag-1')) {
      const { method, param } = JSON.parse(decryptQQMusicAg1Request(String(init.body))).req_0
      writes.push(method)
      if (method === 'AddPlaylist') exists = true
      else {
        assert.equal(param.dirId, 23)
        if (method === 'EditPlaylist') {
          assert.deepEqual(param, { dirId: 23, mask: 95, dirNewName: 'Renamed', dirNewDesc: param.dirNewDesc,
            dirNewPicUrl: 'cover', dirNewPicUrl2: 'large', dirNewtaglist: '3,8', dirShow: 0 })
          if (confirm) { title = param.dirNewName; desc = param.dirNewDesc }
        } else if (method === 'DelPlaylist') exists = false
        else {
          assert.equal(param.v_songInfo[0].songId, 45)
          added = method === 'AddSonglist'
        }
      }
      return Response.json({ code: 0, req_0: { code: 0, data: { retCode: 0, result: { dirId: 23, tid: 450 } } } })
    }
    const req = JSON.parse(String(init.body)).req
    if (req.method === 'uniform_get_Dissinfo') return Response.json({ code: 0, req: { code: 0, data: { dirinfo: {
      id: 450, dirid: directoryId, host_uin: 0, encrypt_uin: 'unit-user', title, desc, picurl: 'cover', picurl2: 'large',
      vec_tagid: [3, 8], dir_show: 0,
    } } } })
    const data = req.method === 'GetPlaylistByUin'
      ? { v_playlist: exists ? [{ tid: 450, dirId: 23, dirName: title, desc, uin: owner }] : [] } : { v_list: [] }
    return Response.json({ code: 0, req: { code: 0, data } })
  })
  const created = await sonic('createPlaylist', { name: 'Fixture', songId: songVirtualId(song) })
  assert.equal(created.playlist.songCount, 1)
  assert.equal(created.playlist.owner, user.username)
  const key = playlistVirtualId('450')
  const update = (comment: string) => dispatchPlayerRequest(new Request('https://local/Items/' + key, {
    method: 'POST', headers: { 'X-Emby-Token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ Overview: comment }),
  }))
  directoryId = 24
  assert.equal((await update('Wrong ID')).status, 502)
  directoryId = 23
  owner = second.qqUin
  assert.equal((await update('Wrong user')).status, 403)
  owner = account.qqUin
  assert.equal((await sonic('updatePlaylist', { playlistId: 'qq_450', name: 'Renamed' })).status, 'ok')
  assert.equal(desc, 'Keep')
  assert.equal((await update('New')).status, 204)
  const changed = (await sonic('getPlaylist', { id: 'qq_450' })).playlist
  assert.equal(changed.comment, 'New')
  assert.equal(changed.name, 'Renamed')
  confirm = false
  assert.equal((await update('Not saved')).status, 502)
  const path = '/Playlists/' + key + '/Items'
  assert.equal((await emby(path + '?EntryIds=0', 'DELETE')).status, 204)
  assert.equal((await sonic('getPlaylist', { id: 'qq_450' })).playlist.songCount, 0)
  assert.equal((await emby(path + '?Ids=' + songVirtualId(song), 'POST')).status, 204)
  const count = async () => (await (await emby(path, 'GET')).json()).TotalRecordCount
  assert.equal(await count(), 1)
  const edit = (fields: Record<string, string>) => sonic('updatePlaylist', { playlistId: 'qq_450', ...fields })
  assert.equal((await edit({ songIndexToRemove: '1' })).error.code, 70)
  assert.equal((await edit({ songIndexToRemove: '0' })).status, 'ok')
  assert.equal(await count(), 0)
  assert.equal((await edit({ songIdToAdd: songVirtualId(song) })).status, 'ok')
  assert.equal(await count(), 1)
  owner = second.qqUin
  assert.equal((await edit({ songIndexToRemove: '0' })).error.code, 50)
  assert.equal((await edit({ songIdToAdd: songVirtualId(song) })).error.code, 50)
  assert.equal((await emby('/Items/Delete?Ids=' + key, 'POST')).status, 403)
  owner = account.qqUin
  assert.equal((await emby('/Items/Delete?Ids=' + key, 'POST')).status, 204)
  assert.equal((await sonic('getPlaylist', { id: 'qq_450' })).error.code, 70)
  assert.deepEqual(writes, ['AddPlaylist', 'AddSonglist', 'EditPlaylist', 'EditPlaylist', 'EditPlaylist', 'DelSonglist', 'AddSonglist',
    'DelSonglist', 'AddSonglist', 'DelPlaylist'])
})

test('Emby favorite changes require QQ verification and update Subsonic without a second collection read', async t => {
  const song = { source: 'tx' as const, songmid: 'favshared', name: 'Favorite', singer: 'Fixture', raw: { songId: 987 } }
  rememberVirtualSong(song)
  invalidateResource(account, 'favorites')
  await readResource(account, 'favorites', async () => [])
  const id = songVirtualId(song)
  const token = createLocalAccessToken(account)
  const emby = (method: string) => dispatchPlayerRequest(new Request('https://local/Users/me/FavoriteItems/' + id, {
    method, headers: { 'X-Emby-Token': token },
  }))
  const sonic = async () => {
    const params = new URLSearchParams({ u: user.username, p: playerPassword, f: 'json', c: 'ampcast' })
    const response = await dispatchPlayerRequest(new Request('https://local/rest/getStarred2?' + params))
    return (await response.json())['subsonic-response'].starred2.song
  }
  let favorite = false
  let reject = false
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_input: string, init: RequestInit) => {
    const { method } = JSON.parse(decryptQQMusicAg1Request(String(init.body))).req_0
    calls.push(method)
    if (reject) return Response.json({ code: 0, req_0: { code: 500 } })
    if (method !== 'IsSongFanByMid') favorite = method === 'AddSonglist'
    return Response.json({ code: 0, req_0: { code: 0, data: { retCode: 0, m_fan: { favshared: favorite } } } })
  })
  assert.equal((await emby('POST')).status, 200)
  assert.equal((await sonic())[0].id, id)
  reject = true
  assert.equal((await emby('DELETE')).status, 502)
  assert.equal((await sonic())[0].id, id)
  reject = false
  assert.equal((await emby('DELETE')).status, 200)
  assert.deepEqual(await sonic(), [])
  assert.deepEqual(calls, ['AddSonglist', 'IsSongFanByMid', 'DelSonglist', 'DelSonglist', 'IsSongFanByMid'])
})

test('authenticated Emby and Subsonic clients share one public resolution across accounts', async t => {
  const old = process.env.LX_MUSIC_SOURCE_SCRIPT
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
  t.after(() => { if (old) process.env.LX_MUSIC_SOURCE_SCRIPT = old; else delete process.env.LX_MUSIC_SOURCE_SCRIPT })
  const track = {source:'tx' as const, name:'Shared', singer:'Artist', songmid:'sharedFixture',types:[{type:'320k'}]}
  rememberVirtualSong(track)
  const id = songVirtualId(track)
  const token = createLocalAccessToken(account)
  const emby = () => dispatchPlayerRequest(new Request('https://local/Audio/' + id + '/stream', {
    method:'HEAD', headers:{'x-emby-token': token},
  }))
  const sub = (p = other.playerPassword) => dispatchPlayerRequest(new Request('https://local/rest/stream.view?' +
    new URLSearchParams({ u: other.user.username, p, f:'json', c:'fixture', id, format:'mp3', maxBitRate:'320' }),
    {headers:{range:'bytes=0-'}}))
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    await setImmediate()
    return Response.json({data:{url:'https://cdn.example/shared.mp3'}})
  })
  const results = await Promise.all([emby(), sub()])
  assert.deepEqual(results.map(r => r.status),[302,302])
  assert.equal((await sub()).status, 302)
  assert.equal((await sub('incorrect')).headers.get('location'),null)
  assert.equal(calls, 1)
  const {reportPlayback} = await import('@/lib/core/play-events')
  reportPlayback(second,{client:JSON.stringify(['fixture','']),song:track,quality:'320k',state:'stopped',failed:true})
  await emby()
  assert.equal(calls, 2)
})

test('public flights expire, reject without caching failures and ignore stale invalidations', async t => {
  const {sharedMedia, invalidateAudio} = await import('@/lib/core/media-loader')
  const key = ['media-fixture']
  const value = {url:'https://cdn.example/song',source:'tx' as const,songmid:'fixture',quality:'flac' as const}
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  await assert.rejects(sharedMedia('audio', key, async () => { throw Error('offline') }).promise)
  const load = () => sharedMedia('audio', key, async () => ({...value}), () => 5000)
  const cold = load()
  assert.equal(cold.state,'miss')
  assert.equal(load().state,'joined')
  const previous = await cold.promise
  assert.equal(load().state,'hit')
  time += 5001
  const next = load()
  assert.equal(next.state,'miss')
  await next.promise
  invalidateAudio(previous)
  assert.equal(load().state,'hit')
})

test('cold recommendations expose the first batch and fence late background writes', async () => {
  const key = 'recommendation:preview'
  const gate = deferred<number[]>()
  const pending = readResource<number[]>(account, key, async (_, preview) => {
    preview([1])
    return gate.promise
  }, {priority:'background'})
  await setImmediate()
  assert.deepEqual(await readResource(account, key, async () => [99]), [1])
  assert.equal(peekResource(second,key),undefined)
  invalidateResource(account,key)
  gate.resolve([1,2])
  await pending
  assert.equal(peekResource(account,key),undefined)
})
