import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { GET, HEAD } from '@/app/[...path]/route'
import { ampcastAutoConnectConfig, ampcastAutoInitHtml, proxyToAmpcast } from '@/lib/ampcast/proxy'
import { ownerKey, recentKey } from '@/lib/ampcast/storage'
import { getAccountByQQ, updateAccountEmbyPassword } from '@/lib/db/accounts'
import { clearQQLoginCookie, saveQQLoginCookie } from '@/lib/db/qq-session'
import { findAccountByAccessToken } from '@/lib/core/tokens'

const origin = 'https://music.test'
const path = '/@player/auto-init'
const context = { params: Promise.resolve({ path: ['@player', 'auto-init'] }) }
const sub = 'ampcast/subsonic/'
const emby = 'ampcast/emby/'

function browser() {
  const values = new Map<string, string>()
  const localStorage = {
    setItem: (key: string, value: string) => values.set(key, String(value)),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  }
  const listeners = new Map<string, () => void>()
  let target = ''
  const location = { origin, replace: (url: string) => { target = url } }
  const indexedDB = { open: (name: string) => name, deleteDatabase: (name: string) => name }
  function run(html: string) {
    const code = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    assert.ok(code)
    target = ''
    runInNewContext(code, {
      window: { location, indexedDB }, localStorage, location, indexedDB, crypto,
      addEventListener: (key: string, cb: () => void) => listeners.set(key, cb),
    })
    return target
  }
  return { run, values, indexedDB, listeners, target: () => target }
}

test('0.9.31 receives a URL-encoded salted credential without password or script injection', () => {
  const account = { userId: 'a', embyUsername: '中文 +&</script>', embyPassword: 'private-only-🧪' }
  const config = ampcastAutoConnectConfig(account, 'http://internal')
  const html = ampcastAutoInitHtml(config)
  assert.ok(!html.includes(account.embyPassword))
  assert.equal(html.match(/<\/script>/g)?.length, 1)
  const client = browser()
  assert.equal(client.run(html), '/@player')
  assert.equal(client.values.get(sub + 'host'), origin)
  assert.equal(client.values.get(sub + 'userName'), account.embyUsername)
  assert.equal(client.values.get(sub + 'libraryId'), '')
  assert.equal(client.values.get('ampcast/sources/selectedId'), 'subsonic')
  const hidden = JSON.parse(client.values.get('ampcast/services/hidden')!)
  assert.equal(hidden.subsonic, false)
  assert.equal(hidden.emby, true)
  const p = new URLSearchParams(client.values.get(sub + 'credentials'))
  assert.deepEqual(Object.fromEntries(p), {
    u: account.embyUsername, v: '1.16.1', c: 'ampcast', f: 'json', s: p.get('s'),
    t: createHash('md5').update(account.embyPassword + p.get('s')).digest('hex'),
  })
  assert.match(p.get('s')!, /^[0-9a-f]{32}$/)
  assert.notEqual(config.credentials, ampcastAutoConnectConfig(account, origin).credentials)
})

test('startup requests authenticate, reject a changed username or rotated password and allow explicit Emby fallback', async () => {
  saveQQLoginCookie('uin=o880011; qm_keyst=mock-only')
  try {
    const account = getAccountByQQ('880011')!
    const client = browser()
    const init = async (query = '') => {
      const response = await GET(new Request(origin + path + query), context)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(client.run(await response.text()), '/@player')
    }
    await init()
    const params = new URLSearchParams(client.values.get(sub + 'credentials'))
    const request = async (name: string, p = params) => {
      const response = await GET(new Request(origin + '/rest/' + name + '?' + p), {
        params: Promise.resolve({ path: ['rest', name] }),
      })
      return (await response.json())['subsonic-response']
    }
    assert.equal((await request('ping')).openSubsonic, true)
    assert.equal((await request('getMusicFolders')).musicFolders.musicFolder[0].name, 'XMusic')
    assert.ok(Array.isArray((await request('getOpenSubsonicExtensions')).openSubsonicExtensions))
    const other = new URLSearchParams(params)
    other.set('u', 'another-account')
    assert.equal((await request('ping', other)).error.code, 40)
    updateAccountEmbyPassword(account.userId, crypto.randomUUID())
    assert.equal((await request('ping')).error.code, 40)
    await init('?service=emby')
    assert.equal(client.values.has(sub + 'credentials'), false)
    assert.equal(findAccountByAccessToken(client.values.get(emby + 'token'))?.userId, account.userId)
    assert.equal(client.values.get(emby + 'libraryId'), 'x-music-music')
    const deviceId = client.values.get(emby + 'deviceId')
    await init()
    assert.equal(client.values.has(emby + 'token'), false)
    assert.equal(client.values.get(emby + 'deviceId'), deviceId)
    assert.equal((await request('ping', new URLSearchParams(client.values.get(sub + 'credentials')))).status, 'ok')
    assert.equal((await HEAD(new Request(origin + path, { method: 'HEAD' }), context)).body, null)
  } finally {
    clearQQLoginCookie()
  }
})

test('proxy isolates queues, stops stale tabs and removes automatic credentials on anonymous startup', async t => {
  const client = browser()
  const { values } = client
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) => {
    assert.equal(new URL(url).search, '?theme=dark')
    const headers = new Headers(init.headers)
    for (const key of ['cookie', 'authorization', 'referer']) assert.equal(headers.has(key), false)
    return new Response('<html><head></head></html>', { headers: { 'content-type': 'text/html', 'set-cookie': 'test=1' } })
  })
  const player = async () => {
    const response = await proxyToAmpcast(new Request(origin + '/@player?theme=dark&t=secret&s=salt', {
      headers: { cookie: 'test=mock', authorization: 'mock', referer: 'https://music.test' },
    }), '/')
    assert.equal(response.headers.has('set-cookie'), false)
    assert.match(response.headers.get('cache-control')!, /no-store/)
    client.run(await response.text())
  }
  try {
    saveQQLoginCookie('uin=o880012; qm_keyst=mock-only')
    const first = getAccountByQQ('880012')!
    values.set(emby + 'host', 'https://other.test')
    values.set(emby + 'token', 'manual')
    client.run(ampcastAutoInitHtml(ampcastAutoConnectConfig(first, origin)))
    await player()
    const owner = values.get(ownerKey)
    assert.equal(client.indexedDB.open('ampcast/playlist'), 'x-music/' + owner + '/ampcast/playlist')
    assert.equal(client.indexedDB.open('other'), 'other')
    values.set(recentKey, 'old playlist')
    client.run(ampcastAutoInitHtml(ampcastAutoConnectConfig({ ...first, userId: 'new-user', embyUsername: 'new' }, origin)))
    assert.notEqual(values.get(ownerKey), owner)
    assert.equal(values.has(recentKey), false)
    client.listeners.get('storage')!()
    assert.equal(client.target(), 'about:blank')
    clearQQLoginCookie()
    await player()
    assert.equal(values.has(sub + 'credentials'), false)
    assert.equal(values.has(ownerKey), false)
    assert.equal(values.get(emby + 'token'), 'manual')
  } finally {
    clearQQLoginCookie()
  }
})
