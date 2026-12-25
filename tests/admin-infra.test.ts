import { loadVirtualSong } from '@/lib/core/virtual-store'
import assert from 'node:assert/strict'
import test from 'node:test'
import crypto from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { db } from '@/lib/db'
import { appConfig } from '@/lib/config'
import { getEffectiveSettings } from '@/lib/db/settings'
import { beginSnapshot, saveSnapshot } from '@/lib/db/music-snapshots'
import { playlistScope } from '@/lib/core/playlist-scope'
import { cachedFavorites } from '@/lib/core/favorites'
import { submitPlays } from '@/lib/core/history'
import { getAccountByQQ, getAccountDetail, getAccountProfile, listAccountSummaries, markAccountActive, updateAccountEmbyConfig } from '@/lib/db/accounts'
import { clearQQLoginCookie, saveQQLoginCookie } from '@/lib/db/qq-session'
import { dispatchPlayerRequest } from '@/lib/protocols/registry'
import { handleLocalEmbyRequest } from '@/lib/emby/local-handlers'
import { normalizeEmbyPath, stripOptionalEmbyPrefix } from '@/lib/emby/paths'
import { ampcastAutoConnectConfig, ampcastAutoInitHtml, playerPathFromEmbyPath, proxyToAmpcast } from '@/lib/ampcast/proxy'
import { createLocalAccessToken, readEmbyAccessToken } from '@/lib/emby/tokens'
import { decodeVirtualId, encodeVirtualId, songVirtualId } from '@/lib/emby/virtual-ids'
import { updateAccountEmbyPassword } from '@/lib/db/accounts'
import { ensureTrack } from '@/lib/cache/store'
import type { MusicInfo } from '@/lib/types'
import { logCompletedRequest, logFailedRequest, logServiceEvent, requestLoggingEnabled, safeRequestPath } from '@/lib/request-log'
import { requireActiveQQAccount } from '@/lib/qq/auth-state'
import { decryptQQMusicAg1Request } from '@/lib/qq/crypto'
import { GET as getAdminUsers } from '@/app/api/admin/users/route'

function configureAccountWebdav(qqUin: string): void {
  db.prepare(`
    UPDATE accounts
    SET emby_source_webdav_dsn = 'https://webdav-user:webdav-pass@webdav.example/dav/music'
    WHERE qq_uin = ?
  `).run(qqUin)
}

function localEmbyRequestForAccount(account: NonNullable<ReturnType<typeof getAccountByQQ>>, url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  headers.set('X-Emby-Token', createLocalAccessToken(account))
  return new Request(url, { ...init, headers })
}

function rememberTestVirtualSong(song: MusicInfo): void {
  db.prepare(`
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `).run(`virtual.song.${song.songmid}`, JSON.stringify({ song }))
}

function qqRadioSessionResponse(): Response {
  return Response.json({
    code: 0,
    req: {
      code: 0,
      data: { session: { uid: 'device-session-uid', sid: 'device-session-sid' } },
    },
  })
}

function parseQQRequestBody(init?: RequestInit): any {
  const body = typeof init?.body === 'string' ? init.body : '{}'
  try {
    return JSON.parse(body)
  } catch {
    return JSON.parse(decryptQQMusicAg1Request(body))
  }
}

function qqResponseItem(body: any): any {
  return body.req_0 ?? body.req
}

function isQQMusicHost(hostname: string): boolean {
  return hostname === 'u.y.qq.com' || hostname === 'u6.y.qq.com'
}

function qqFavoriteWriteResponse(body: any, favorited: boolean): Response {
  const item = qqResponseItem(body)
  if (item?.method === 'IsSongFanByMid') {
    const songmids = Array.isArray(item.param?.v_songMid) ? item.param.v_songMid as string[] : []
    return Response.json({
      code: 0,
      req_0: {
        code: 0,
        data: {
          m_fan: Object.fromEntries(songmids.map(songmid => [songmid, favorited])),
        },
      },
    })
  }
  return Response.json({
    code: 0,
    req_0: {
      code: 0,
      data: { retCode: 0 },
    },
  })
}

function seedFavorites(account: NonNullable<ReturnType<typeof getAccountByQQ>>, songs: MusicInfo[]) {
  const scope = playlistScope(account)
  const expected = beginSnapshot(account.userId, scope, 'favorites')
  assert.ok(saveSnapshot(account.userId, scope, 'favorites', songs, expected))
}

test('runtime settings only expose source, per-account gateway and player configuration', () => {
  const settings = getEffectiveSettings()
  assert.deepEqual(Object.keys(settings).sort(), ['gateway', 'lx', 'player'])
  assert.equal(settings.gateway.accountMode, 'per-account')
  assert.equal(settings.player.ampcastUrl, appConfig.ampcastUrl)
  assert.equal(settings.lx.sourceScriptUrl, appConfig.lxMusicSourceScript)
})

test('persisted user roles control account permissions and summaries', () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin IN (?, ?)').run('123456', '999777')

    saveQQLoginCookie('uin=o123456; qm_keyst=test-key')
    saveQQLoginCookie('uin=o999777; qm_keyst=test-key')
    db.prepare("UPDATE users SET role = 'admin' WHERE id IN ('123456', '999777')").run()
    markAccountActive('123456')

    const users = listAccountSummaries().filter(user => user.qqUin === '123456' || user.qqUin === '999777')
    assert.equal(users.length, 2)
    assert.ok(users.every(user => user.isAdmin))
    assert.ok(users.find(user => user.qqUin === '123456')?.lastActiveAt)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin IN (?, ?)').run('123456', '999777')
    clearQQLoginCookie()
  }
})

test('account summaries include login ip and per-account playback and favorite counts', async () => {
  const song: MusicInfo = {
    source: 'tx',
    songmid: 'account-admin-song-1',
    name: 'Account Admin Song',
    singer: 'Account Singer',
  }
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555123')
  db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(song.songmid)
  try {
    saveQQLoginCookie('uin=o555123; euin=encrypted555123; qm_keyst=test-key', { loginIp: '203.0.113.9' })
    const account = getAccountByQQ('555123')!
    submitPlays(account, [{ song, quality: '320k' }])
    seedFavorites(account, [song])

    const summary = listAccountSummaries().find(user => user.qqUin === '555123')
    assert.equal(summary?.lastLoginIp, '203.0.113.9')
    assert.equal(summary?.playCount, 1)
    assert.equal(summary?.favoriteCount, 1)

    const detail = await getAccountDetail('555123')
    const recentPlays = Array.isArray(detail?.recentPlays) ? detail.recentPlays : detail?.recentPlays?.items
    assert.equal(recentPlays?.[0]?.songmid, song.songmid)
    assert.ok(detail?.favorites.items.some(item => item.songmid === song.songmid))
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555123')
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(song.songmid)
    clearQQLoginCookie()
  }
})

test('request logging defaults to production only and logs only non-success responses', () => {
  const previous = process.env.X_MUSIC_REQUEST_LOGS
  const previousMode = process.env.X_MUSIC_REQUEST_LOG_MODE
  const previousNodeEnv = process.env.NODE_ENV
  const originalInfo = console.info
  const originalError = console.error
  const messages: string[] = []
  const errorMessages: string[] = []
  try {
    delete process.env.X_MUSIC_REQUEST_LOGS
    assert.equal(requestLoggingEnabled(), false)
    Object.defineProperty(process.env, 'NODE_ENV', { value: 'production', configurable: true, enumerable: true, writable: true })
    assert.equal(requestLoggingEnabled(), true)
    Object.defineProperty(process.env, 'NODE_ENV', { value: previousNodeEnv, configurable: true, enumerable: true, writable: true })

    process.env.X_MUSIC_REQUEST_LOGS = 'true'
    assert.equal(requestLoggingEnabled(), true)
    assert.equal(
      safeRequestPath('http://local/Items/1?api_key=secret&Token=abc&plain=ok'),
      '/Items/1?api_key=%5Bredacted%5D&Token=%5Bredacted%5D&plain=ok',
    )

    console.info = (message?: unknown) => {
      messages.push(String(message))
    }
    console.error = (message?: unknown) => {
      errorMessages.push(String(message))
    }
    const request = new Request('http://local/Audio/item/stream?api_key=secret', {
      headers: {
        'user-agent': 'test-agent',
        range: 'bytes=0-',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
      },
    })
    logCompletedRequest(request, new Response(null, {
      status: 206,
      headers: {
        'x-x-music-source': 'local',
        'content-range': 'bytes 0-9/100',
      },
    }), Date.now() - 5, { route: '/Audio' })

    assert.equal(messages.length, 0)

    logCompletedRequest(request, new Response(null, {
      status: 404,
      headers: {
        'x-x-music-source': 'upstream',
        'content-length': '0',
        'server-timing': 'emby-upstream;dur=12',
      },
    }), Date.now() - 5, { route: '/Audio' })

    assert.equal(messages.length, 2)
    const requestPayload = JSON.parse(messages[0]!) as Record<string, unknown>
    assert.equal(requestPayload.event, 'http_request')
    assert.equal(requestPayload.status, undefined)
    assert.equal(requestPayload.path, '/Audio/item/stream?api_key=%5Bredacted%5D')
    assert.equal(requestPayload.ip, '203.0.113.10')
    assert.equal(requestPayload.range, 'bytes=0-')

    const responsePayload = JSON.parse(messages[1]!) as Record<string, unknown>
    assert.equal(responsePayload.event, 'http_response')
    assert.equal(responsePayload.status, 404)
    assert.equal(responsePayload.path, '/Audio/item/stream?api_key=%5Bredacted%5D')
    assert.equal(responsePayload.source, 'upstream')
    assert.equal(responsePayload.serverTiming, 'emby-upstream;dur=12')

    logFailedRequest(request, Date.now() - 5, new Error('boom'), { route: '/Audio' })
    assert.equal(errorMessages.length, 2)
    const failedRequestPayload = JSON.parse(errorMessages[0]!) as Record<string, unknown>
    assert.equal(failedRequestPayload.event, 'http_request')
    assert.equal(failedRequestPayload.path, '/Audio/item/stream?api_key=%5Bredacted%5D')
    const failedResponsePayload = JSON.parse(errorMessages[1]!) as Record<string, unknown>
    assert.equal(failedResponsePayload.event, 'http_response')
    assert.equal(failedResponsePayload.status, 500)
    assert.equal(failedResponsePayload.error, 'boom')

    logServiceEvent('virtual_audio_playback_failed', { songmid: 'song-1', error: 'upstream returned 404' }, 'error')
    assert.equal(errorMessages.length, 3)
    const eventPayload = JSON.parse(errorMessages[2]!) as Record<string, unknown>
    assert.equal(eventPayload.event, 'virtual_audio_playback_failed')
    assert.equal(eventPayload.songmid, 'song-1')
    assert.equal(eventPayload.error, 'upstream returned 404')
  } finally {
    console.info = originalInfo
    console.error = originalError
    if (previous === undefined) {
      delete process.env.X_MUSIC_REQUEST_LOGS
    } else {
      process.env.X_MUSIC_REQUEST_LOGS = previous
    }
    if (previousMode === undefined) {
      delete process.env.X_MUSIC_REQUEST_LOG_MODE
    } else {
      process.env.X_MUSIC_REQUEST_LOG_MODE = previousMode
    }
    Object.defineProperty(process.env, 'NODE_ENV', { value: previousNodeEnv, configurable: true, enumerable: true, writable: true })
  }
})

test('catch-all route returns friendly 404 for browser navigation to unknown paths', async () => {
  const route = await import('@/app/[...path]/route')
  const response = await route.GET(new Request('http://local/xxx', {
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'sec-fetch-mode': 'navigate',
    },
  }), { params: Promise.resolve({ path: ['xxx'] }) })

  assert.equal(response.status, 404)
  assert.match(response.headers.get('content-type') ?? '', /text\/html/)
  const body = await response.text()
  assert.match(body, /页面不存在/)
  assert.match(body, /\/xxx/)
})

test('catch-all route handles apple touch icon probes locally', async () => {
  const route = await import('@/app/[...path]/route')
  const originalFetch = globalThis.fetch
  try {
    let upstreamRequests = 0
    globalThis.fetch = (async () => {
      upstreamRequests += 1
      return Response.json({ error: 'should not proxy apple icon' }, { status: 500 })
    }) as typeof fetch

    const response = await route.GET(new Request('http://local/apple-touch-icon-120x120-precomposed.png'), {
      params: Promise.resolve({ path: ['apple-touch-icon-120x120-precomposed.png'] }),
    })

    assert.equal(response.status, 404)
    assert.equal(response.headers.get('cache-control'), 'public, max-age=86400')
    assert.equal(upstreamRequests, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('catch-all route proxies ampcast player and manifest without an XMusic session', async () => {
  const route = await import('@/app/[...path]/route')
  const originalFetch = globalThis.fetch
  clearQQLoginCookie()
  try {
    let upstreamRequests = 0
    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests += 1
      if (!new URL(url.toString()).pathname.endsWith('/manifest.json')) {
        return new Response('<main>ampcast player</main>', {
          headers: { 'content-type': 'text/html' },
        })
      }
      return Response.json({ name: 'ampcast', start_url: '/' }, {
        headers: { 'content-type': 'application/manifest+json' },
      })
    }) as typeof fetch

    const playerResponse = await route.GET(new Request('http://local/@player'), {
      params: Promise.resolve({ path: ['@player'] }),
    })
    const manifestResponse = await route.GET(new Request('http://local/@player/manifest.json'), {
      params: Promise.resolve({ path: ['@player', 'manifest.json'] }),
    })

    assert.equal(playerResponse.status, 200)
    assert.match(await playerResponse.text(), /ampcast player/)
    assert.equal(manifestResponse.status, 200)
    assert.equal(upstreamRequests, 2)
    assert.equal((await manifestResponse.json()).start_url, '/@player/auto-init')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ampcast auto-init redirects anonymous users to the regular player', async () => {
  const route = await import('@/app/[...path]/route')
  clearQQLoginCookie()

  const response = await route.GET(new Request('http://local/@player/auto-init'), {
    params: Promise.resolve({ path: ['@player', 'auto-init'] }),
  })

  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), '/@player')
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('ampcast auto-init keeps automatic XMusic configuration for signed-in users', async () => {
  const route = await import('@/app/[...path]/route')
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555779')
  try {
    saveQQLoginCookie('uin=o555779; qm_keyst=test-key')

    const response = await route.GET(new Request('http://local/@player/auto-init'), {
      params: Promise.resolve({ path: ['@player', 'auto-init'] }),
    })
    const body = await response.text()

    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/html/)
    assert.match(body, /"userName":"QQ555779"/)
    assert.match(body, /"service":"subsonic"/)
    assert.match(body, /"credentials":"/)
    assert.ok(!body.includes(getAccountByQQ('555779')!.embyPassword))
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555779')
    clearQQLoginCookie()
  }
})

test('test compatibility QQ login creates a user-scoped Emby gateway account', () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123456')
  try {
    const saved = saveQQLoginCookie('uin=o123456; qm_keyst=test-key')
    const account = getAccountByQQ('123456')
    assert.equal(saved.uin, '123456')
    assert.equal(account?.embyUsername, 'QQ123456')
    assert.equal(typeof account?.embyPassword, 'string')
    assert.ok(account?.embyPassword && account.embyPassword.length >= 16)
    assert.equal(saved.emby.generatedPassword, account?.embyPassword)

    const savedAgain = saveQQLoginCookie('uin=o123456; qm_keyst=next-key')
    assert.equal(savedAgain.emby.generatedPassword, undefined)
    assert.equal(getAccountByQQ('123456')?.embyPassword, account?.embyPassword)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123456')
    clearQQLoginCookie()
  }
})

test('explicit QQ refresh rejection does not expire an otherwise active account', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999905')
    saveQQLoginCookie([
      'uin=o999905',
      'euin=encrypted999905',
      'qm_keyst=test-key',
      'psrf_qqaccess_token=access-token',
      'psrf_qqrefresh_token=refresh-token',
      'psrf_qqopenid=openid-999905',
    ].join('; '))
    const account = getAccountByQQ('999905')
    assert.ok(account)

    globalThis.fetch = (async () => Response.json({ code: -1000, message: '请登录' })) as typeof fetch

    const result = await requireActiveQQAccount(account, { force: true })
    assert.equal(result?.qqAuthState, 'active')
    const updated = getAccountByQQ('999905')
    assert.equal(updated?.qqAuthState, 'active')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999905')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('emby path helpers normalize optional emby prefix', () => {
  assert.equal(stripOptionalEmbyPrefix('/emby/Items'), '/Items')
  assert.equal(stripOptionalEmbyPrefix('/Items'), '/Items')
  assert.equal(normalizeEmbyPath(['emby', 'Audio', 'mix_song', 'universal']), '/Audio/mix_song/universal')
  assert.equal(normalizeEmbyPath(['emby', 'Items', 'mix_song', 'Lyrics']), '/Items/mix_song/Lyrics')
  assert.equal(normalizeEmbyPath(['emby', 'System', 'Info', 'Public']), '/System/Info/Public')
})

test('ampcast player path maps to embedded proxy route', () => {
  assert.equal(playerPathFromEmbyPath('/@player'), '/')
  assert.equal(playerPathFromEmbyPath('/@Player'), '/')
  assert.equal(playerPathFromEmbyPath('/@player/auto-init'), undefined)
  assert.equal(playerPathFromEmbyPath('/@player/assets/app.js'), '/assets/app.js')
  assert.equal(playerPathFromEmbyPath(normalizeEmbyPath(['@player'])), '/')
  assert.equal(playerPathFromEmbyPath(normalizeEmbyPath(['@player', 'assets', 'app.js'])), '/assets/app.js')
  assert.equal(playerPathFromEmbyPath('/v0.9.31/lib/media-services.js'), '/v0.9.31/lib/media-services.js')
  assert.equal(playerPathFromEmbyPath('/service-worker-v2.js'), '/service-worker-v2.js')
  assert.equal(playerPathFromEmbyPath('/Items'), undefined)
})

test('ampcast auto-init html stores local config and redirects to embedded player', () => {
  const body = ampcastAutoInitHtml(ampcastAutoConnectConfig({
    userId: 'test-user-555777',
    embyUsername: 'player-user',
  }, 'http://local', 'emby'))

  assert.match(body, /"service":"emby"/)
  assert.match(body, /"host":"http:\/\/local"/)
  assert.match(body, /"userName":"player-user"/)
  assert.match(body, new RegExp(`"userId":"${crypto.createHash('sha256').update('x-music:emby-user:test-user-555777').digest('hex').slice(0, 32)}"`))
  assert.match(body, /"libraryId":"x-music-music"/)
  assert.match(body, /"emby":false/)
  assert.match(body, /"subsonic":true/)
})

test('ampcast auto-init credentials pass startup validation requests', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555778')
  try {
    saveQQLoginCookie('uin=o555778; qm_keyst=test-key')
    const account = getAccountByQQ('555778')
    assert.ok(account)

    const config = ampcastAutoConnectConfig(account, 'http://local', 'emby')
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", DeviceId="test-device", Token="${config.token}"`
    const endpoint = await handleLocalEmbyRequest(new Request('http://local/emby/System/Endpoint', {
      headers: { 'X-Emby-Authorization': authHeader },
    }), stripOptionalEmbyPrefix('/emby/System/Endpoint'))
    assert.equal(endpoint?.status, 200)

    const views = await handleLocalEmbyRequest(new Request(`http://local/emby/Users/${config.userId}/Views`, {
      headers: { 'X-Emby-Authorization': authHeader },
    }), stripOptionalEmbyPrefix(`/emby/Users/${config.userId}/Views`))
    assert.equal(views?.status, 200)
    const viewsPayload = await views!.json()
    assert.equal(viewsPayload.Items?.[0]?.Id, 'x-music-music')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('555778')
    clearQQLoginCookie()
  }
})

test('ampcast proxy forwards to configured upstream and rewrites embedded assets', async () => {
  const originalFetch = globalThis.fetch
  const originalAmpcastUrl = process.env.AMPCAST_URL
  try {
    delete process.env.AMPCAST_URL
    let forwardedUrl = ''
    globalThis.fetch = (async (url: string | URL | Request) => {
      forwardedUrl = url.toString()
      return new Response('<script src="/assets/app.js"></script><link href="/style.css"><script>import("/v0.9.31/lib/media-services.js")</script><main action="/login"></main>', {
        headers: {
          'content-type': 'text/html',
          'content-encoding': 'br',
          'content-length': '99',
          'x-frame-options': 'DENY',
        },
      })
    }) as typeof fetch

    const response = await proxyToAmpcast(new Request('http://local/@player/?theme=dark'), '/')
    const text = await response.text()

    assert.equal(forwardedUrl, 'http://ampcast:8000/?theme=dark')
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal(response.headers.get('content-length'), null)
    assert.equal(response.headers.get('x-frame-options'), null)
    assert.match(text, /src="\/@player\/assets\/app\.js"/)
    assert.match(text, /href="\/@player\/style\.css"/)
    assert.match(text, /"\/@player\/v0\.9\.31\/lib\/media-services\.js"/)
    assert.match(text, /action="\/@player\/login"/)
  } finally {
    globalThis.fetch = originalFetch
    if (originalAmpcastUrl === undefined) delete process.env.AMPCAST_URL
    else process.env.AMPCAST_URL = originalAmpcastUrl
  }
})

test('ampcast proxy rewrites manifest startup into the player scope', async () => {
  const originalFetch = globalThis.fetch
  const originalAmpcastUrl = process.env.AMPCAST_URL
  try {
    delete process.env.AMPCAST_URL
    globalThis.fetch = (async () => Response.json({
      name: 'ampcast',
      start_url: '/',
      icons: [{ src: 'icon-192.png', sizes: '192x192' }],
      shortcuts: [{ name: 'Library', url: '/library', icons: [{ src: '/icons/library.png' }] }],
    }, {
      headers: { 'content-type': 'application/manifest+json' },
    })) as typeof fetch

    const response = await proxyToAmpcast(new Request('http://local/@player/manifest.json'), '/manifest.json')
    const manifest = await response.json() as {
      id?: string
      start_url?: string
      scope?: string
      icons?: Array<{ src?: string }>
      shortcuts?: Array<{ url?: string; icons?: Array<{ src?: string }> }>
    }

    assert.equal(manifest.id, '/')
    assert.equal(manifest.start_url, '/@player/auto-init')
    assert.equal(manifest.scope, '/@player')
    assert.equal(manifest.icons?.[0]?.src, '/@player/icon-192.png')
    assert.equal(manifest.shortcuts?.[0]?.url, '/@player/library')
    assert.equal(manifest.shortcuts?.[0]?.icons?.[0]?.src, '/@player/icons/library.png')
  } finally {
    globalThis.fetch = originalFetch
    if (originalAmpcastUrl === undefined) delete process.env.AMPCAST_URL
    else process.env.AMPCAST_URL = originalAmpcastUrl
  }
})

test('ampcast proxy returns friendly unavailable page when upstream fails', async () => {
  const originalFetch = globalThis.fetch
  const originalAmpcastUrl = process.env.AMPCAST_URL
  try {
    delete process.env.AMPCAST_URL
    globalThis.fetch = (async () => {
      throw new TypeError('connect failed')
    }) as typeof fetch

    const response = await proxyToAmpcast(new Request('http://local/@player/', {
      headers: { accept: 'text/html' },
    }), '/')
    const body = await response.text()

    assert.equal(response.status, 502)
    assert.match(response.headers.get('content-type') ?? '', /text\/html/)
    assert.match(body, /播放器暂时不可用/)
    assert.match(body, /请稍后重试，或联系管理员检查播放器服务/)
    assert.doesNotMatch(body, /ampcast/i)
  } finally {
    globalThis.fetch = originalFetch
    if (originalAmpcastUrl === undefined) delete process.env.AMPCAST_URL
    else process.env.AMPCAST_URL = originalAmpcastUrl
  }
})

test('ampcast proxy maps root versioned assets to the configured upstream', async () => {
  const originalFetch = globalThis.fetch
  const originalAmpcastUrl = process.env.AMPCAST_URL
  try {
    delete process.env.AMPCAST_URL
    let forwardedUrl = ''
    globalThis.fetch = (async (url: string | URL | Request) => {
      forwardedUrl = url.toString()
      return new Response('console.log("media")', {
        headers: { 'content-type': 'application/javascript' },
      })
    }) as typeof fetch

    const response = await proxyToAmpcast(new Request('http://local/v0.9.31/lib/media-services.js'), '/v0.9.31/lib/media-services.js')

    assert.equal(forwardedUrl, 'http://ampcast:8000/v0.9.31/lib/media-services.js')
    assert.equal(response.headers.get('content-type'), 'application/javascript')
    assert.equal(await response.text(), 'console.log("media")')
  } finally {
    globalThis.fetch = originalFetch
    if (originalAmpcastUrl === undefined) delete process.env.AMPCAST_URL
    else process.env.AMPCAST_URL = originalAmpcastUrl
  }
})

test('ampcast proxy uses optional AMPCAST_URL environment override', async () => {
  const originalFetch = globalThis.fetch
  const originalAmpcastUrl = process.env.AMPCAST_URL
  try {
    process.env.AMPCAST_URL = 'https://legacy-ampcast.example/'
    let forwardedUrl = ''
    globalThis.fetch = (async (url: string | URL | Request) => {
      forwardedUrl = url.toString()
      return new Response('<main></main>', {
        headers: { 'content-type': 'text/html' },
      })
    }) as typeof fetch

    await proxyToAmpcast(new Request('http://local/@player/'), '/')

    assert.equal(forwardedUrl, 'https://legacy-ampcast.example/')
  } finally {
    if (originalAmpcastUrl === undefined) {
      delete process.env.AMPCAST_URL
    } else {
      process.env.AMPCAST_URL = originalAmpcastUrl
    }
    globalThis.fetch = originalFetch
  }
})

test('local emby public info supports original emby routes', async () => {
  const response = await handleLocalEmbyRequest(new Request('http://local/System/Info/Public'), '/System/Info/Public')
  assert.equal(response?.status, 200)
  const payload = await response!.json()
  assert.equal(payload.ServerName, 'XMusic')
})

test('local emby system info supports prefixed client probe route', async () => {
  const response = await handleLocalEmbyRequest(
    new Request('http://local/emby/System/Info'),
    stripOptionalEmbyPrefix('/emby/System/Info'),
  )
  assert.equal(response?.status, 200)
  const payload = await response!.json()
  assert.equal(payload.ServerName, 'XMusic')
  assert.equal(payload.Id, 'x-music')
})

test('local emby startup probes return compatibility payloads', async () => {
  const config = await handleLocalEmbyRequest(
    new Request('http://local/emby/System/Configuration'),
    stripOptionalEmbyPrefix('/emby/System/Configuration'),
  )
  assert.equal(config?.status, 200)
  assert.equal((await config!.json()).ServerName, 'XMusic')

  const ping = await handleLocalEmbyRequest(
    new Request('http://local/emby/System/Ping'),
    stripOptionalEmbyPrefix('/emby/System/Ping'),
  )
  assert.equal(ping?.status, 200)
  assert.equal(await ping!.text(), 'XMusic')

  const branding = await handleLocalEmbyRequest(
    new Request('http://local/emby/Branding/Configuration'),
    stripOptionalEmbyPrefix('/emby/Branding/Configuration'),
  )
  assert.equal(branding?.status, 200)
  assert.equal((await branding!.json()).SplashscreenEnabled, false)

  const css = await handleLocalEmbyRequest(
    new Request('http://local/emby/Branding/Css'),
    stripOptionalEmbyPrefix('/emby/Branding/Css'),
  )
  assert.equal(css?.status, 200)
  assert.equal(css?.headers.get('content-type'), 'text/css; charset=utf-8')
  assert.equal(await css!.text(), '')
})

test('narjo no lyrics capability probe is handled locally', async () => {
  const response = await dispatchPlayerRequest(
    new Request('http://local/emby-no-lyrics-api', {
      headers: { 'user-agent': 'Narjo/93' },
    }),
    stripOptionalEmbyPrefix('/emby-no-lyrics-api'),
  )

  assert.equal(response.status, 204)
  assert.equal(response.headers.get('x-x-music-source'), 'local')
})

test('emby dispatch adds cors headers for external players', async () => {
  const response = await dispatchPlayerRequest(new Request('http://local/System/Info/Public'), '/System/Info/Public')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*')
})

test('emby token parser accepts ampcast authorization header', () => {
  const request = new Request('http://local/emby/System/Endpoint', {
    headers: {
      'X-Emby-Authorization': 'MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="abc123"',
    },
  })
  assert.equal(readEmbyAccessToken(request), 'abc123')
  assert.equal(readEmbyAccessToken(new Request('http://local/emby/System/Endpoint?Token=abc123')), 'abc123')
})

test('local emby authenticate by name succeeds and rejects bad credentials', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999001')
    saveQQLoginCookie('uin=o999001; qm_keyst=test-key')
    const account = getAccountByQQ('999001')
    assert.ok(account)

    const ok = await handleLocalEmbyRequest(new Request('http://local/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), '/Users/AuthenticateByName')
    assert.equal(ok?.status, 200)
    const payload = await ok!.json()
    assert.equal(payload.User.Name, account.embyUsername)
    assert.equal(payload.ServerId, 'x-music')
    assert.equal(typeof payload.AccessToken, 'string')
    assert.ok(payload.AccessToken.length > 20)

    const bad = await handleLocalEmbyRequest(new Request('http://local/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: 'local-user', Pw: 'bad-pass' }),
    }), '/Users/AuthenticateByName')
    assert.equal(bad?.status, 401)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999001')
    clearQQLoginCookie()
  }
})

test('local emby authenticate by name works without upstream Emby configuration', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999901')
    saveQQLoginCookie('uin=o999901; qm_keyst=test-key')
    const account = getAccountByQQ('999901')
    assert.ok(account)

    const response = await handleLocalEmbyRequest(new Request('http://local/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), '/Users/AuthenticateByName')
    assert.equal(response?.status, 200)
    const payload = await response!.json()
    assert.equal(payload.User.Name, account.embyUsername)
    assert.equal(typeof payload.AccessToken, 'string')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999901')
    clearQQLoginCookie()
  }
})

test('local emby dispatch returns local-only 404 without upstream Emby configuration', async () => {
  const response = await dispatchPlayerRequest(new Request('http://local/Unknown/Path'), '/Unknown/Path')
  assert.equal(response.status, 404)
  const payload = await response.json()
  assert.equal(payload.message, 'Unsupported Emby gateway path.')
})

test('local emby authenticate accepts mobile-compatible casing and form credentials', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999025')
    saveQQLoginCookie('uin=o999025; qm_keyst=test-key')
    const account = getAccountByQQ('999025')
    assert.ok(account)

    const lowerJson = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: account.embyUsername.toLowerCase(), password: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(lowerJson?.status, 200)
    assert.equal((await lowerJson!.json()).User.Name, account.embyUsername)

    const lowerPath = await handleLocalEmbyRequest(new Request('http://local/emby/Users/authenticatebyname', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Username: account.embyUsername.toLowerCase(), Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/authenticatebyname'))
    assert.equal(lowerPath?.status, 200)
    assert.equal((await lowerPath!.json()).User.Name, account.embyUsername)

    const form = new URLSearchParams({
      Username: account.embyUsername.toLowerCase(),
      Password: account.embyPassword,
    })
    const formResponse = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(formResponse?.status, 200)
    assert.equal((await formResponse!.json()).User.Name, account.embyUsername)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999025')
    clearQQLoginCookie()
  }
})

test('narjo users current returns the authenticated local user', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999117')
    saveQQLoginCookie('uin=o999117; qm_keyst=test-key')
    const account = getAccountByQQ('999117')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Users/Current?api_key=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'Narjo/93' },
      }),
      stripOptionalEmbyPrefix('/Users/Current'),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.Id, authPayload.User.Id)
    assert.equal(payload.Name, account.embyUsername)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999117')
    clearQQLoginCookie()
  }
})

test('local emby authorized startup helpers are handled locally', async () => {
  const originalFetch = globalThis.fetch
  const upstreamRequests: string[] = []
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999116')
    saveQQLoginCookie('uin=o999116; qm_keyst=test-key')
    const account = getAccountByQQ('999116')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const headers = { 'X-Emby-Token': authPayload.AccessToken }

    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'unexpected upstream request' }, { status: 500 })
    }) as typeof fetch

    const capabilities = await dispatchPlayerRequest(
      new Request('http://local/emby/Sessions/Capabilities/Full', { method: 'POST', headers }),
      stripOptionalEmbyPrefix('/emby/Sessions/Capabilities/Full'),
    )
    assert.equal(capabilities.status, 204)

    const sessions = await dispatchPlayerRequest(
      new Request('http://local/emby/Sessions', { headers }),
      stripOptionalEmbyPrefix('/emby/Sessions'),
    )
    assert.equal(sessions.status, 200)
    assert.deepEqual(await sessions.json(), [])

    const preferences = await dispatchPlayerRequest(
      new Request(`http://local/emby/DisplayPreferences/${authPayload.User.Id}?Client=Narjo`, { headers }),
      stripOptionalEmbyPrefix(`/emby/DisplayPreferences/${authPayload.User.Id}`),
    )
    assert.equal(preferences.status, 200)
    const preferencesPayload = await preferences.json()
    assert.equal(preferencesPayload.Id, authPayload.User.Id)
    assert.equal(preferencesPayload.Client, 'Narjo')

    const mediaFolders = await dispatchPlayerRequest(
      new Request('http://local/emby/Library/MediaFolders', { headers }),
      stripOptionalEmbyPrefix('/emby/Library/MediaFolders'),
    )
    assert.equal(mediaFolders.status, 200)
    assert.equal((await mediaFolders.json()).Items[0].Id, 'x-music-music')

    const counts = await dispatchPlayerRequest(
      new Request(`http://local/emby/Items/Counts?UserId=${authPayload.User.Id}`, { headers }),
      stripOptionalEmbyPrefix('/emby/Items/Counts'),
    )
    assert.equal(counts.status, 200)
    assert.equal((await counts.json()).SongCount, 0)
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999116')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('Emby player sessions require renewed QQ authorization after expiration', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999904')
    saveQQLoginCookie('uin=o999904; qm_keyst=test-key')
    const account = getAccountByQQ('999904')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    db.prepare(`
      UPDATE accounts
      SET qq_auth_state = 'expired',
          qq_auth_error = 'expired test'
      WHERE qq_uin = ?
    `).run('999904')

    const response = await handleLocalEmbyRequest(new Request('http://local/emby/Users/Current', {
      headers: { 'X-Emby-Token': authPayload.AccessToken },
    }), stripOptionalEmbyPrefix('/emby/Users/Current'))
    assert.equal(response?.status, 428)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999904')
    clearQQLoginCookie()
  }
})

test('Emby system requests do not contact QQ after authorization expires', async () => {
  const originalFetch = globalThis.fetch
  let upstreamRequests = 0
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999906')
    saveQQLoginCookie('uin=o999906; qm_keyst=test-key')
    const account = getAccountByQQ('999906')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    db.prepare(`
      UPDATE accounts
      SET qq_auth_state = 'expired',
          qq_auth_error = 'expired authorization test'
      WHERE qq_uin = ?
    `).run('999906')
    globalThis.fetch = (async () => {
      upstreamRequests += 1
      return Response.json({ ok: true })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(new Request('http://local/emby/System/Info', {
      headers: { 'X-Emby-Token': authPayload.AccessToken },
    }), stripOptionalEmbyPrefix('/emby/System/Info'))
    assert.equal(response.status, 428)
    assert.equal(upstreamRequests, 0)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999906')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('account emby password can be manually changed', () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999026')
    saveQQLoginCookie('uin=o999026; qm_keyst=test-key')
    const account = getAccountByQQ('999026')
    assert.ok(account)

    const updated = updateAccountEmbyPassword(account.qqUin, ' manual-player-password ')
    assert.equal(updated?.embyPassword, 'manual-player-password')
    assert.equal(getAccountByQQ('999026')?.embyPassword, 'manual-player-password')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999026')
    clearQQLoginCookie()
  }
})

test('account profile details remain inaccessible without an admin session', async () => {
  const response = await getAdminUsers(new Request('http://local/api/admin/users?userId=test&section=profile'))

  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { error: 'Admin permission required', code: 'FORBIDDEN' })
})

test('local emby user views returns music library for ampcast startup', async () => {
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999002')
    saveQQLoginCookie('uin=o999002; qm_keyst=test-key')
    const account = getAccountByQQ('999002')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const views = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Views`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", DeviceId="test-device", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Views`),
    )
    assert.equal(views.status, 200)
    assert.equal(views.headers.get('Access-Control-Allow-Origin'), '*')
    const payload = await views.json()
    assert.equal(payload.TotalRecordCount, 1)
    assert.equal(payload.Items[0].CollectionType, 'music')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999002')
    clearQQLoginCookie()
  }
})

test('local emby search caps QQ song expansion for large client pages', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999016')
    saveQQLoginCookie('uin=o999016; qm_keyst=test-key')
    const account = getAccountByQQ('999016')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const qqPageSizes: number[] = []
    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        const page = Number(body.req?.param?.page_num ?? 1)
        const pageSize = Number(body.req?.param?.num_per_page ?? 0)
        qqPageSizes.push(pageSize)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              body: {
                item_song: Array.from({ length: pageSize }, (_, index) => {
                  const id = (page - 1) * pageSize + index + 1
                  return {
                    id,
                    mid: `qq-search-page-${id}`,
                    title: `QQ Search ${id}`,
                    interval: 188,
                    singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                    album: { name: 'QQ Album', mid: 'qq-album-1' },
                    file: { media_mid: `qq-media-${id}`, size_320mp3: 1024 },
                  }
                }),
              },
              meta: { estimate_sum: 250 },
            },
          },
        })
      }

      upstreamRequests.push(String(url))
      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&SearchTerm=song&Limit=250&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.Items.length, 50)
    assert.equal(payload.TotalRecordCount, 50)
    assert.deepEqual(qqPageSizes, [50])
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999016')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-search-page-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('musiver audio search stays bounded even when client requests 500 media-source items', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999018')
    saveQQLoginCookie('uin=o999018; qm_keyst=test-key')
    const account = getAccountByQQ('999018')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    let qqRequests = 0
    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        qqRequests += 1
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        const pageSize = Number(body.req?.param?.num_per_page ?? 0)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              body: {
                item_song: Array.from({ length: pageSize }, (_, index) => ({
                  id: index + 1,
                  mid: `qq-musiver-search-${index + 1}`,
                  title: `QQ Musiver Search ${index + 1}`,
                  interval: 188,
                  singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Album', mid: 'qq-album-1' },
                  file: { media_mid: `qq-media-${index + 1}`, size_320mp3: 1024 },
                })),
              },
              meta: { estimate_sum: 500 },
            },
          },
        })
      }

      upstreamRequests.push(String(url))
      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=AudioInfo%2CSortName%2CMediaSources%2CDateCreated%2CProductionYear%2CCanDelete&StartIndex=0&Limit=500&ImageTypeLimit=1&EnableImageTypes=Primary&SortBy=DateCreated&SortOrder=Descending&SearchTerm=${encodeURIComponent('花好月圆')}`, {
        headers: {
          authorization: `MediaBrowser Client="Musiver", Version="1.3.9", Token="${authPayload.AccessToken}"`,
          'user-agent': 'musiver/1.3.9 (Macintosh)',
        },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    const text = await response.text()
    const payload = JSON.parse(text)
    assert.equal(payload.Items.length, 50)
    assert.equal(payload.TotalRecordCount, 50)
    assert.equal(qqRequests, 1)
    assert.deepEqual(upstreamRequests, [])

    assert.match(response.headers.get('server-timing') ?? '', /qq-search;dur=\d+/)
    assert.ok(Buffer.byteLength(text) < 500_000)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999018')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-musiver-search-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby playlist search caps QQ playlist expansion for large client pages', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999017')
    saveQQLoginCookie('uin=o999017; qm_keyst=test-key')
    const account = getAccountByQQ('999017')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const qqPageSizes: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'c.y.qq.com') {
        const pageNo = Number(requestUrl.searchParams.get('page_no') ?? 0)
        const pageSize = Number(requestUrl.searchParams.get('num_per_page') ?? 0)
        qqPageSizes.push(`${pageNo}:${pageSize}`)
        return Response.json({
          code: 0,
          data: {
            list: Array.from({ length: pageSize }, (_, index) => {
              const id = pageNo * pageSize + index + 1
              return {
                dissid: `qq-playlist-page-${id}`,
                dissname: `QQ Playlist ${id}`,
                creator: { name: 'QQ User' },
                song_count: 12,
              }
            }),
            sum: 120,
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Playlist&ParentId=x-music-music&SearchTerm=playlist&Limit=120&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.Items.length, 50)
    assert.equal(payload.TotalRecordCount, 50)
    assert.deepEqual(qqPageSizes, ['0:50'])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999017')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

for (const method of ['POST', 'DELETE']) {
  test('Emby ' + method + ' refuses deletion of an unowned QQ playlist after checking ownership', async t => {
    const uin = method === 'POST' ? '999034' : '999036'
    saveQQLoginCookie('uin=o' + uin + '; qm_keyst=test-key')
    const account = getAccountByQQ(uin)!
    t.after(() => {
      db.prepare('DELETE FROM accounts WHERE qq_uin=?').run(uin)
      clearQQLoginCookie()
    })
    const methods: string[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      methods.push(qqResponseItem(parseQQRequestBody(init)).method)
      return Response.json({ code: 0, req: { code: 0, data: { v_playlist: [] } } })
    })
    const id = encodeVirtualId({ kind: 'qq-playlist', id: '123456789' })
    const path = method === 'POST' ? '/Items/Delete' : '/Items/' + id
    const url = 'http://local/emby' + path + (method === 'POST' ? '?Ids=' + id : '')
    const response = await dispatchPlayerRequest(localEmbyRequestForAccount(account, url, { method }), path)
    assert.equal(response.status, 403)
    assert.deepEqual(methods, ['GetPlaylistByUin'])
  })
}

test('musiver virtual favorite item post returns emby user data payload', async () => {
  const originalFetch = globalThis.fetch
  const songmid = 'favorite-post-song'
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999042')
    saveQQLoginCookie('uin=o999042; euin=encrypted999042; qm_keyst=test-key')
    const account = getAccountByQQ('999042')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="Musiver", Version="1.3.9", Token="${authPayload.AccessToken}"`

    const song = {
      source: 'tx' as const,
      songmid,
      name: 'Favorite Post Song',
      singer: 'Favorite Artist',
      raw: { songId: 665544, songType: 0 },
    }
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run(`virtual.song.${songmid}`, JSON.stringify({ song }))
    seedFavorites(account, [])

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        return qqFavoriteWriteResponse(parseQQRequestBody(init), true)
      }
      return Response.json({ error: 'virtual favorite mutation leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const virtualId = songVirtualId(song)
    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/FavoriteItems/${encodeURIComponent(virtualId)}`, {
        method: 'POST',
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/FavoriteItems/${encodeURIComponent(virtualId)}`),
    )

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.ItemId, virtualId)
    assert.equal(payload.IsFavorite, true)
    assert.equal(payload.PlaybackPositionTicks, 0)
    assert.equal(cachedFavorites(account)[0]?.songmid, songmid)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999042')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('local emby favorites merge QQ songs without deriving favorite albums', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999011')
    saveQQLoginCookie('uin=o999011; euin=encrypted999011; qm_keyst=test-key')
    const account = getAccountByQQ('999011')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    let qqFavoriteRequests = 0
    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        qqFavoriteRequests += 1
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [{
                id: 123,
                mid: 'qq-favorite-song-1',
                title: 'QQ Favorite Song',
                interval: 188,
                singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                album: { name: 'QQ Favorite Album', mid: 'qq-album-1', time_public: '2024-01-01' },
                file: { media_mid: 'qq-media-1', size_320mp3: 1024 },
              }],
              total_song_num: 1,
            },
          },
        })
      }

      return Response.json({
        Items: [{ Id: 'emby-favorite-album-1', Name: 'Emby Favorite Album', Type: 'MusicAlbum' }],
        TotalRecordCount: 1,
      })
    }) as typeof fetch

    const songs = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(songs.status, 200)
    const songsPayload = await songs.json()
    assert.equal(songsPayload.TotalRecordCount, 1)
    assert.equal(songsPayload.Items[0].Name, 'QQ Favorite Song')
    assert.equal(songsPayload.Items[0].UserData.IsFavorite, true)

    const albums = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=MusicAlbum&ParentId=x-music-music&Filters=IsFavorite&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(albums.status, 200)
    const albumsPayload = await albums.json()
    assert.equal(albumsPayload.TotalRecordCount, 0)
    assert.deepEqual(albumsPayload.Items, [])


    assert.equal(qqFavoriteRequests, 1)

    const musiverFavoriteSongs = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=AudioInfo%2CSortName%2CMediaSources%2CDateCreated%2CProductionYear%2CCanDelete&StartIndex=0&Limit=100&ImageTypeLimit=1&EnableImageTypes=Primary&SortBy=SortName&SortOrder=Descending&isFavorite=true&ParentId=x-music-music`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(musiverFavoriteSongs.status, 200)
    const musiverFavoriteSongsPayload = await musiverFavoriteSongs.json()
    assert.equal(musiverFavoriteSongsPayload.TotalRecordCount, 1)
    assert.equal(musiverFavoriteSongsPayload.Items[0].Name, 'QQ Favorite Song')
    assert.equal(musiverFavoriteSongsPayload.Items[0].CanDelete, false)
    assert.equal(musiverFavoriteSongsPayload.Items[0].Container, 'mp3')
    assert.ok(musiverFavoriteSongsPayload.Items[0].SortName)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaType, 'Audio')
    assert.equal(musiverFavoriteSongsPayload.Items[0].IsFolder, false)
    assert.equal(musiverFavoriteSongsPayload.Items[0].Size, 1024)
    assert.equal(musiverFavoriteSongsPayload.Items[0].Bitrate, 320000)
    assert.equal(musiverFavoriteSongsPayload.Items[0].ProductionYear, 2024)
    assert.equal(musiverFavoriteSongsPayload.Items[0].AlbumPrimaryImageTag, musiverFavoriteSongsPayload.Items[0].Id)
    assert.equal(musiverFavoriteSongsPayload.Items[0].ImageTags.Primary, musiverFavoriteSongsPayload.Items[0].Id)
    assert.equal(musiverFavoriteSongsPayload.Items[0].UserData.Played, false)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].Protocol, 'Http')
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].Type, 'Default')
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].Size, 1024)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].Bitrate, 320000)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].DefaultAudioStreamIndex, 0)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].MediaStreams[0].Type, 'Audio')
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].MediaStreams[0].DisplayTitle, 'MP3 stereo')
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].MediaStreams[0].AttachmentSize, 0)
    assert.equal(musiverFavoriteSongsPayload.Items[0].HasLyrics, true)
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].MediaStreams[1].Type, 'Subtitle')
    assert.equal(musiverFavoriteSongsPayload.Items[0].MediaSources[0].MediaStreams[1].Codec, 'lrc')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999011')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-favorite-song-1')
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.album.qq-album-1')
    globalThis.fetch = originalFetch
  }
})

test('local emby favorite songs pages through QQ results beyond 200', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999012')
    saveQQLoginCookie('uin=o999012; euin=encrypted999012; qm_keyst=test-key')
    const account = getAccountByQQ('999012')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    const favoriteRequests: URL[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        favoriteRequests.push(requestUrl)
        const body = parseQQRequestBody(init)
        const item = qqResponseItem(body)
        const begin = Number(item?.param?.song_begin ?? 0)
        const count = Number(item?.param?.song_num ?? 0)
        const total = 450
        const pageLength = Math.max(0, Math.min(count, total - begin))
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: Array.from({ length: pageLength }, (_, index) => {
                const id = begin + index + 1
                return {
                  id,
                  mid: `qq-favorite-page-${id}`,
                  title: `QQ Favorite ${id}`,
                  interval: 188,
                  singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                  file: { media_mid: `qq-media-${id}`, size_320mp3: 1024 },
                }
              }),
              total_song_num: total,
            },
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const songs = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(songs.status, 200)
    const payload = await songs.json()
    assert.equal(payload.TotalRecordCount, 450)
    assert.equal(payload.Items.length, 450)
    assert.equal(payload.Items[449].Name, 'QQ Favorite 450')
    assert.equal(favoriteRequests.length, 5)

    const cachedSongs = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=100&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(cachedSongs.status, 200)
    assert.equal((await cachedSongs.json()).TotalRecordCount, 450)
    assert.equal(favoriteRequests.length, 5)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999012')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-favorite-page-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby favorite songs include QQ songs without media mid', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999023')
    saveQQLoginCookie('uin=o999023; euin=encrypted999023; qm_keyst=test-key')
    const account = getAccountByQQ('999023')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [{
                id: 2,
                mid: 'qq-favorite-no-media-mid',
                title: 'QQ Favorite Without Media Mid',
                interval: 188,
                singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                file: {},
              }],
              total_song_num: 1,
            },
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const songs = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(songs.status, 200)
    const payload = await songs.json()
    assert.equal(payload.TotalRecordCount, 1)
    assert.equal(payload.Items[0].Name, 'QQ Favorite Without Media Mid')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999023')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-favorite-no-media-mid'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby favorite songs return all QQ pages when client omits pagination', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999021')
    saveQQLoginCookie('uin=o999021; euin=encrypted999021; qm_keyst=test-key')
    const account = getAccountByQQ('999021')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    const favoriteBegins: number[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        const item = qqResponseItem(parseQQRequestBody(init))
        const begin = Number(item?.param?.song_begin ?? 0)
        const count = Number(item?.param?.song_num ?? 0)
        const total = 225
        favoriteBegins.push(begin)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: Array.from({ length: Math.max(0, Math.min(count, total - begin)) }, (_, index) => {
                const id = begin + index + 1
                return {
                  id,
                  mid: `qq-favorite-all-${id}`,
                  title: `QQ Favorite All ${id}`,
                  interval: 188,
                  singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                  file: { media_mid: `qq-media-${id}`, size_320mp3: 1024 },
                }
              }),
              total_song_num: total,
            },
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 225)
    assert.equal(payload.Items.length, 225)
    assert.equal(payload.Items[224].Name, 'QQ Favorite All 225')
    assert.deepEqual(favoriteBegins, [0, 100, 200])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999021')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-favorite-all-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby favorite songs sort QQ results by favorite time descending', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999022')
    saveQQLoginCookie('uin=o999022; euin=encrypted999022; qm_keyst=test-key')
    const account = getAccountByQQ('999022')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        const item = qqResponseItem(parseQQRequestBody(init))
        const begin = Number(item?.param?.song_begin ?? 0)
        const count = Number(item?.param?.song_num ?? 0)
        const total = 2
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: Array.from({ length: Math.max(0, Math.min(count, total - begin)) }, (_, index) => {
                const id = begin + index + 1
                return {
                  id,
                  mid: `qq-favorite-order-${id}`,
                  title: `QQ Favorite Order ${id}`,
                  interval: 188,
                  singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                  fav_time: id === 1 ? '2024-01-04T00:00:00.000Z' : '2024-01-01T00:00:00.000Z',
                  file: { media_mid: `qq-media-${id}`, size_320mp3: 1024 },
                }
              }),
              total_song_num: total,
            },
          },
        })
      }

      return Response.json({
        Items: [
          { Id: 'emby-real-favorite-1', Name: 'Emby Real Favorite 1', Type: 'Audio', DateCreated: '2024-01-02T00:00:00.000Z' },
          { Id: 'emby-real-favorite-2', Name: 'Emby Real Favorite 2', Type: 'Audio', DateCreated: '2024-01-03T00:00:00.000Z' },
        ],
        TotalRecordCount: 2,
      })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=3&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 2)
    assert.deepEqual(payload.Items.map((item: { Name: string }) => item.Name), ['QQ Favorite Order 1', 'QQ Favorite Order 2'])





  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999022')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-favorite-order-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('musiver favorite list keeps selected virtual song ids stable across detail and playback', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999043')
    saveQQLoginCookie('uin=o999043; euin=encrypted999043; qm_keyst=test-key')
    const account = getAccountByQQ('999043')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="Musiver", Device="Mi-Mini-M2", Version="1.3.9", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        const item = qqResponseItem(parseQQRequestBody(init))
        const begin = Number(item?.param?.song_begin ?? 0)
        const count = Number(item?.param?.song_num ?? 0)
        const songs = [
          {
            id: 1,
            mid: 'qq-musiver-before-target',
            title: 'Before Target Song',
            interval: 188,
            singer: [{ name: 'Before Artist', mid: 'qq-artist-before' }],
            album: { name: 'Before Album', mid: 'qq-album-before' },
            fav_time: '2024-01-02T00:00:00.000Z',
            file: { media_mid: 'qq-media-before', size_320mp3: 1024 },
          },
          {
            id: 2,
            mid: '004a6D4b14LK4E',
            title: '萬千花蕊慈母悲哀',
            interval: 188,
            singer: [{ name: '珂拉琪 Collage', mid: 'qq-artist-collage' }],
            album: { name: 'MEmento MORI', mid: 'qq-album-collage' },
            fav_time: '2024-01-01T00:00:00.000Z',
            file: {
              media_mid: '004a6D4b14LK4E',
              size_flac: 49_863_855,
              size_320mp3: 7_520_000,
              size_128mp3: 3_008_000,
            },
          },
        ].slice(begin, begin + count)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: songs,
              total_song_num: 2,
            },
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const list = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=AudioInfo%2CSortName%2CMediaSources%2CDateCreated%2CProductionYear%2CCanDelete&StartIndex=0&Limit=30&ImageTypeLimit=1&EnableImageTypes=Primary&SortBy=SortName&SortOrder=Descending&isFavorite=true&ParentId=x-music-music`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(list.status, 200)
    const listPayload = await list.json()
    assert.deepEqual(listPayload.Items.map((item: { Name: string }) => item.Name), [
      'Before Target Song',
      '萬千花蕊慈母悲哀',
    ])
    const target = listPayload.Items[1]
    const targetId = encodeVirtualId({ kind: 'qq-song', songmid: '004a6D4b14LK4E' })
    assert.equal(target.Id, targetId)
    assert.equal(target.MediaSources.length, 3)
    assert.equal(target.MediaSources[0].Id, targetId)
    assert.equal(target.MediaSources[0].ItemId, targetId)
    assert.equal(target.MediaSources[0].Path, `/Audio/${encodeURIComponent(targetId)}/universal`)
    assert.equal(target.ImageTags.Primary, targetId)
    assert.equal(target.AlbumPrimaryImageTag, targetId)
    assert.equal(target.HasLyrics, true)

    const detail = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items/${encodeURIComponent(targetId)}`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items/${encodeURIComponent(targetId)}`),
    )
    assert.equal(detail.status, 200)
    const detailPayload = await detail.json()
    assert.equal(detailPayload.Id, targetId)
    assert.equal(detailPayload.Name, '萬千花蕊慈母悲哀')
    assert.equal(detailPayload.MediaSources[0].Path, target.MediaSources[0].Path)

    const playbackInfo = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(targetId)}/PlaybackInfo`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(targetId)}/PlaybackInfo`),
    )
    assert.equal(playbackInfo.status, 200)
    const playbackPayload = await playbackInfo.json()
    assert.equal(playbackPayload.MediaSources.length, 3)
    assert.equal(playbackPayload.MediaSources[0].Id, targetId)
    assert.equal(playbackPayload.MediaSources[0].ItemId, targetId)
    assert.equal(playbackPayload.MediaSources[0].Path, target.MediaSources[0].Path)
    assert.deepEqual(
      playbackPayload.MediaSources.map((source: { Bitrate: number }) => source.Bitrate),
      [900_000, 320_000, 128_000],
    )
    assert.deepEqual(
      playbackPayload.MediaSources.map((source: { SupportsTranscoding: boolean }) => source.SupportsTranscoding),
      [false, false, false],
    )
    assert.ok(playbackPayload.MediaSources.every((source: { SupportsDirectPlay: boolean }) => source.SupportsDirectPlay))
    assert.ok(playbackPayload.MediaSources.every((source: { SupportsDirectStream: boolean }) => source.SupportsDirectStream))
    assert.equal(playbackPayload.MediaSources[0].DirectStreamUrl, `/Audio/${encodeURIComponent(targetId)}/universal?quality=flac`)
    assert.equal(playbackPayload.MediaSources[1].Path, `/Audio/${encodeURIComponent(targetId)}/universal?quality=320k`)
    assert.equal(playbackPayload.MediaSources[1].DirectStreamUrl, playbackPayload.MediaSources[1].Path)
    assert.equal(playbackPayload.MediaSources[2].Path, `/Audio/${encodeURIComponent(targetId)}/universal?quality=128k`)
    assert.ok(playbackPayload.MediaSources.every((source: { AddApiKeyToDirectStreamUrl: boolean }) => source.AddApiKeyToDirectStreamUrl))

    const remotePlaybackInfo = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(targetId)}/PlaybackInfo`, {
        method: 'POST',
        headers: { authorization: authHeader, 'content-type': 'application/json', 'user-agent': 'Amcfy Music/1.2.10' },
        body: JSON.stringify({ MaxStreamingBitrate: 320_000 }),
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(targetId)}/PlaybackInfo`),
    )
    assert.equal(remotePlaybackInfo.status, 200)
    const remotePlaybackPayload = await remotePlaybackInfo.json()
    assert.deepEqual(
      remotePlaybackPayload.MediaSources.map((source: { Bitrate: number }) => source.Bitrate),
      [320_000, 128_000, 900_000],
    )
    assert.match(remotePlaybackPayload.MediaSources[0].DirectStreamUrl, /quality=320k$/)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999043')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-musiver-before-target'").run()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.004a6D4b14LK4E'").run()
    globalThis.fetch = originalFetch
  }
})

test('virtual song items omit invalid album ids while keeping primary image tag', async () => {
  const songmid = 'qq-null-album-song'
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999118')
    saveQQLoginCookie('uin=o999118; qm_keyst=test-key')
    const account = getAccountByQQ('999118')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const virtualId = encodeVirtualId({ kind: 'qq-song', songmid })
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run(`virtual.song.${songmid}`, JSON.stringify({
      song: {
        source: 'tx',
        songmid,
        name: 'Null Album Song',
        singer: 'QQ Artist',
        albumName: 'QQ Album',
        albumId: 'null',
        img: 'https://img.example/null-album.jpg',
        interval: '03:00',
        types: [],
      },
    }))

    const detail = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(virtualId)}`, {
        headers: { 'X-Emby-Authorization': `MediaBrowser Client="musiver", Version="1.3.9", Device="Macintosh", Token="${authPayload.AccessToken}"` },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(virtualId)}`),
    )

    assert.equal(detail.status, 200)
    const payload = await detail.json()
    assert.equal(payload.Id, virtualId)
    assert.equal(payload.AlbumId, undefined)
    assert.equal(payload.ImageTags.Primary, virtualId)
    assert.equal(payload.AlbumPrimaryImageTag, virtualId)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999118')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
  }
})

test('local emby favorite songs count merged deduped items', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999024')
    saveQQLoginCookie('uin=o999024; euin=encrypted999024; qm_keyst=test-key')
    const account = getAccountByQQ('999024')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        const item = qqResponseItem(parseQQRequestBody(init))
        assert.equal(Number(item?.param?.song_begin ?? 0), 0)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [
                {
                  id: 1,
                  mid: 'qq-favorite-overlap-1',
                  title: 'Overlapped Favorite',
                  interval: 188,
                  singer: [{ name: 'Shared Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                  file: { media_mid: 'qq-media-overlap-1', size_320mp3: 1024 },
                },
                {
                  id: 2,
                  mid: 'qq-favorite-unique-2',
                  title: 'QQ Unique Favorite',
                  interval: 188,
                  singer: [{ name: 'QQ Artist', mid: 'qq-artist-2' }],
                  album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                  file: { media_mid: 'qq-media-unique-2', size_320mp3: 1024 },
                },
              ],
              total_song_num: 2,
            },
          },
        })
      }

      return Response.json({
        Items: [
          { Id: 'emby-overlap-1', Name: 'Overlapped Favorite', Type: 'Audio', Artists: ['Shared Artist'] },
          { Id: 'emby-real-favorite-2', Name: 'Emby Unique Favorite', Type: 'Audio', Artists: ['Emby Artist'] },
        ],
        TotalRecordCount: 2,
      })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsFavorite&Limit=10&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 2)
    assert.deepEqual(payload.Items.map((item: { Name: string }) => item.Name).sort(), [

      'Overlapped Favorite',
      'QQ Unique Favorite',
    ])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999024')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-favorite-overlap-%'").run()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-favorite-unique-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby genres include QQ favorite album bucket when upstream has no genres', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999015')
    saveQQLoginCookie('uin=o999015; euin=encrypted999015; qm_keyst=test-key')
    const account = getAccountByQQ('999015')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname)) {
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [{
                id: 123,
                mid: 'qq-genre-song-1',
                title: 'QQ Genre Song',
                interval: 188,
                singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                album: { name: 'QQ Favorite Album', mid: 'qq-album-1' },
                file: { media_mid: 'qq-media-1', size_320mp3: 1024 },
              }],
              total_song_num: 1,
            },
          },
        })
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const genres = await dispatchPlayerRequest(
      new Request(`http://local/emby/Genres?UserId=${authPayload.User.Id}&ParentId=x-music-music&IncludeItemTypes=MusicAlbum&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix('/emby/Genres'),
    )
    assert.equal(genres.status, 200)
    const payload = await genres.json()
    assert.equal(payload.TotalRecordCount, 1)
    assert.equal(payload.Items[0].Name, 'QQ Music')
    assert.equal(payload.Items[0].Type, 'Genre')
    assert.equal(decodeVirtualId(payload.Items[0].Id)?.kind, 'qq-genre')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999015')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('local emby query parent id expands QQ virtual playlist items', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999008')
    saveQQLoginCookie('uin=o999008; qm_keyst=test-key')
    const account = getAccountByQQ('999008')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const dailyId = encodeVirtualId({ kind: 'qq-daily' })
    const upstreamRequests: string[] = []

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as any : undefined
      if (requestUrl.hostname === 'u.y.qq.com' && body?.req?.module === 'music.recommend.RecommendFeed') {
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              v_shelf: [{ v_niche: [{ v_card: [{ id: '123456789', title: '每日30首' }] }] }],
            },
          },
        })
      }

      if (requestUrl.hostname === 'u.y.qq.com' && body?.req?.module === 'music.srfDissInfo.DissInfo') {
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [{
                id: 123,
                mid: 'qq-daily-song-1',
                title: 'QQ Daily Song',
                interval: 188,
                singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                album: { name: 'QQ Album', mid: 'qq-album-1' },
                file: { media_mid: 'qq-media-1', size_320mp3: 1024 },
              }],
            },
          },
        })
      }

      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual parent leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio%2CMusicVideo&Fields=AudioInfo&EnableUserData=true&Recursive=true&ParentId=${encodeURIComponent(dailyId)}&SortBy=ListItemOrder&SortOrder=Ascending&Limit=1000&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 1)
    assert.equal(payload.Items[0].Name, 'QQ Daily Song')
    assert.equal(decodeVirtualId(payload.Items[0].Id)?.kind, 'qq-song')
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999008')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-daily-song-1')
    globalThis.fetch = originalFetch
  }
})

test('local emby recommendation playlists cap each page and reuse the per-user pool', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999018')
    saveQQLoginCookie([
      'uin=o999018',
      'euin=encrypted999018',
      'qm_keyst=test-key',
      'psrf_qqaccess_token=access-999018',
      'psrf_qqrefresh_token=refresh-999018',
      'psrf_qqopenid=openid-999018',
      'psrf_access_token_expiresAt=1798761600',
    ].join('; '))
    const account = getAccountByQQ('999018')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const guessId = encodeVirtualId({ kind: 'qq-guess' })

    const recommendationLimits: number[] = []
    let recommendationRequestCode = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        if (body.QQRefreshKey) {
          return Response.json({
            code: 0,
            QQRefreshKey: {
              code: 0,
              data: {
                musickey: 'refreshed-test-key',
                access_token: 'refreshed-access-token',
                refresh_token: 'refreshed-refresh-token',
                refresh_key: 'refreshed-refresh-key',
                openid: 'openid-999018',
                expired_at: 1798761600,
              },
            },
          })
        }
        if (body.req?.module === 'music.getSession.session') return qqRadioSessionResponse()
        if (body.req?.module === 'music.radioProxy.MbTrackRadioSvr') {
          const pageSize = Number(body.req.param.num ?? 0)
          recommendationLimits.push(pageSize)
          return Response.json({
            code: 0,
            req: {
              code: recommendationRequestCode,
              data: {
                Tracks: Array.from({ length: pageSize }, (_, index) => {
                  const id = recommendationLimits.length * 1000 + index
                  return {
                    id,
                    mid: `qq-rec-song-${id}`,
                    title: `QQ Rec ${id}`,
                    interval: 188,
                    singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                    album: { name: 'QQ Album', mid: 'qq-album-1' },
                    file: { media_mid: `qq-media-${id}`, size_320mp3: 1024 },
                  }
                }),
              },
            },
          })
        }
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const firstPage = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio%2CMusicVideo&ParentId=${encodeURIComponent(guessId)}&Limit=5&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(firstPage.status, 200)
    const firstPagePayload = await firstPage.json()
    assert.equal(firstPagePayload.Items.length, 5)
    assert.equal(firstPagePayload.TotalRecordCount, 30)
    assert.equal(recommendationLimits.reduce((sum, n) => sum + n, 0), 30)
    const calls = recommendationLimits.length

    recommendationRequestCode = 2000
    const cachedFallback = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio%2CMusicVideo&ParentId=${encodeURIComponent(guessId)}&Limit=250&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(cachedFallback.status, 200)
    const cached = await cachedFallback.json()
    assert.equal(cached.Items.length, 30)
    assert.deepEqual(cached.Items.slice(0, 5), firstPagePayload.Items)
    assert.equal(recommendationLimits.length, calls)

    const secondPageRequest = () => dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio%2CMusicVideo&ParentId=${encodeURIComponent(guessId)}&Limit=30&StartIndex=30`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    const secondPage = await secondPageRequest()
    assert.equal(secondPage.status, 200)
    const secondPagePayload = await secondPage.json()
    assert.equal(secondPagePayload.Items.length, 0)
    assert.equal(secondPagePayload.TotalRecordCount, 30)
    assert.equal(recommendationLimits.length, calls)
    assert.equal(getAccountByQQ('999018')?.qqAuthState, 'active')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999018')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-rec-song-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby recommendation playlists filter recently unavailable songs', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999122')
    saveQQLoginCookie('uin=o999122; qm_keyst=test-key')
    const account = getAccountByQQ('999122')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const guessId = encodeVirtualId({ kind: 'qq-guess' })

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('music-url.unplayable.tx.qq-rec-unavailable', JSON.stringify({
      source: 'tx',
      songmid: 'qq-rec-unavailable',
      reason: 'ERR无版权',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        if (body.req?.module === 'music.getSession.session') return qqRadioSessionResponse()
        if (body.req?.module === 'music.radioProxy.MbTrackRadioSvr') {
          return Response.json({
            code: 0,
            req: {
              code: 0,
              data: {
                Tracks: [
                  {
                    id: 1,
                    mid: 'qq-rec-unavailable',
                    title: 'Unavailable Rec',
                    interval: 188,
                    singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                    album: { name: 'QQ Album', mid: 'qq-album-1' },
                    file: { media_mid: 'qq-media-1', size_320mp3: 1024 },
                  },
                  {
                    id: 2,
                    mid: 'qq-rec-playable',
                    title: 'Playable Rec',
                    interval: 188,
                    singer: [{ name: 'QQ Artist', mid: 'qq-artist-1' }],
                    album: { name: 'QQ Album', mid: 'qq-album-1' },
                    file: { media_mid: 'qq-media-2', size_320mp3: 1024 },
                  },
                ],
              },
            },
          })
        }
      }

      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=${encodeURIComponent(guessId)}&Limit=10&StartIndex=0`, {
        headers: {
          'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`,
        },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.deepEqual(payload.Items.map((item: any) => item.Name), ['Playable Rec'])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999122')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key IN ('music-url.unplayable.tx.qq-rec-unavailable', 'virtual.song.qq-rec-playable')").run()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-rec-unavailable'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual playlist item details stay local', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999027')
    saveQQLoginCookie('uin=o999027; qm_keyst=test-key')
    const account = getAccountByQQ('999027')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const guessId = encodeVirtualId({ kind: 'qq-guess' })
    const dailyId = encodeVirtualId({ kind: 'qq-daily' })
    const scope = playlistScope(account)
    for (const key of ['recommendation:guess', 'recommendation:daily']) {
      saveSnapshot(account.userId, scope, key, { songs: [] }, beginSnapshot(account.userId, scope, key))
    }
    const upstreamRequests: string[] = []

    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual playlist id leaked upstream' }, { status: 500 })
    }) as typeof fetch

    for (const [id, name] of [[guessId, '猜你喜欢'], [dailyId, '每日推荐']] as const) {
      const response = await dispatchPlayerRequest(
        new Request(`http://local/emby/Users/${authPayload.User.Id}/Items/${encodeURIComponent(id)}`, {
          headers: { 'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"` },
        }),
        stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items/${encodeURIComponent(id)}`),
      )
      assert.equal(response.status, 200)
      const payload = await response.json()
      assert.equal(payload.Name, name)
      assert.equal(payload.IsFolder, true)
      assert.equal(payload.Type, 'Playlist')
    }
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999027')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual genre video filters stay local and empty', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999028')
    saveQQLoginCookie('uin=o999028; qm_keyst=test-key')
    const account = getAccountByQQ('999028')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const genreId = encodeVirtualId({ kind: 'qq-genre', id: 'QQ Music' })
    const upstreamRequests: string[] = []

    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual genre id leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?Fields=BasicSyncInfo%2CCanDelete%2CContainer%2CPrimaryImageAspectRatio%2CProductionYear%2CStatus%2CEndDate%2CPrefix&EnableImageTypes=Primary%2CBackdrop%2CThumb&ImageTypeLimit=1&StartIndex=0&Limit=50&ParentId=11696830&SortBy=SortName&SortOrder=Ascending&IncludeItemTypes=Movie%2CSeries%2CVideo&Recursive=true&GenreIds=${encodeURIComponent(genreId)}`, {
        headers: { 'X-Emby-Authorization': `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"` },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { Items: [], TotalRecordCount: 0 })
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999028')
    clearQQLoginCookie()
    globalThis.fetch = originalFetch
  }
})

test('local emby played lists merge local QQ play history', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999013')
    saveQQLoginCookie('uin=o999013; qm_keyst=test-key')
    const account = getAccountByQQ('999013')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    const song = {
      source: 'tx' as const,
      songmid: 'qq-played-song-1',
      name: 'QQ Played Song',
      singer: 'QQ Artist',
      albumName: 'QQ Album',
      albumId: 'qq-album',
      interval: '03:08',
      img: 'https://example.com/cover.jpg',
    }
    db.prepare(`
      INSERT INTO tracks (source, songmid, name, singer, album_name, album_id, interval, image_url, raw_json, updated_at)
      VALUES ('tx', @songmid, @name, @singer, @albumName, @albumId, @interval, @img, @raw, CURRENT_TIMESTAMP)
      ON CONFLICT(source, songmid) DO UPDATE SET name = excluded.name, updated_at = CURRENT_TIMESTAMP
    `).run({ ...song, raw: JSON.stringify(song) })
    const track = db.prepare("SELECT id FROM tracks WHERE source = 'tx' AND songmid = ?").get(song.songmid) as { id: number }
    db.prepare('INSERT INTO play_events (user_id, binding, track_id, quality, played_at) VALUES (?, ?, ?, ?, ?)').run(account.userId, account.qqUin, track.id, '320k', '2026-05-21T10:00:00.000Z')
    db.prepare('INSERT INTO play_events (user_id, binding, track_id, quality, played_at) VALUES (?, ?, ?, ?, ?)').run(account.userId, account.qqUin, track.id, '320k', '2026-05-22T10:00:00.000Z')

    globalThis.fetch = (async () => Response.json({ Items: [], TotalRecordCount: 0 })) as typeof fetch

    const mostPlayed = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&Filters=IsPlayed&SortBy=PlayCount%2CDatePlayed&SortOrder=Descending&Limit=500&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(mostPlayed.status, 200)
    const mostPlayedPayload = await mostPlayed.json()
    assert.ok(mostPlayedPayload.TotalRecordCount >= 1)
    const mostPlayedSong = mostPlayedPayload.Items.find((item: { Name: string }) => item.Name === 'QQ Played Song')
    assert.ok(mostPlayedSong)
    assert.equal(mostPlayedSong.UserData.PlayCount, 2)
    assert.equal(mostPlayedSong.UserData.LastPlayedDate, '2026-05-22T10:00:00.000Z')

    const recentlyPlayed = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&ParentId=x-music-music&SortBy=DatePlayed&SortOrder=Descending&Filters=IsPlayed&Limit=200&StartIndex=0`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(recentlyPlayed.status, 200)
    const recentlyPlayedPayload = await recentlyPlayed.json()
    assert.ok(recentlyPlayedPayload.TotalRecordCount >= 1)
    assert.ok(recentlyPlayedPayload.Items.some((item: { Name: string }) => item.Name === 'QQ Played Song'))
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999013')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-played-song-1'").run()
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run('qq-played-song-1')
    globalThis.fetch = originalFetch
  }
})

test('Emby song details stay local and HEAD fails without a usable source', async () => {
  const originalFetch = globalThis.fetch
  const originalSource = process.env.LX_MUSIC_SOURCE_SCRIPT
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://source.example/music/url?key=fixture'
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999009')
    saveQQLoginCookie('uin=o999009; qm_keyst=test-key')
    const account = getAccountByQQ('999009')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const playlistId = encodeVirtualId({ kind: 'qq-guess' })
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-play-song-1', playlistId })
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-play-song-1', JSON.stringify({
      playlistId,
      song: {
        source: 'tx',
        songmid: 'qq-play-song-1',
        name: 'QQ Play Song',
        singer: 'QQ Artist',
        albumName: 'QQ Album',
        albumId: 'qq-album',
        img: 'https://img.example/qq-play-song.jpg',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { strMediaMid: 'qq-media-1' },
      },
    }))

    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual id leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const details = await dispatchPlayerRequest(
      new Request(`http://local/emby/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`),
    )
    assert.equal(details.status, 200)
    const detailsPayload = await details.json()
    assert.equal(detailsPayload.Name, 'QQ Play Song')
    assert.equal(detailsPayload.Id, encodeVirtualId({ kind: 'qq-song', songmid: 'qq-play-song-1' }))

    assert.equal(upstreamRequests.length, 0)
    const head = await dispatchPlayerRequest(
      new Request(`http://local/emby/Audio/${encodeURIComponent(songId)}/universal?api_key=${authPayload.AccessToken}`, {
        method: 'HEAD',
      }),
      stripOptionalEmbyPrefix(`/emby/Audio/${encodeURIComponent(songId)}/universal`),
    )
    assert.equal(head.status, 502)
    assert.equal(head.body, null)
    assert.equal(db.prepare('SELECT COUNT(*) FROM play_events WHERE user_id=?').pluck().get(account.userId), 0)
    assert.ok(upstreamRequests.length > 0)
    assert.equal(new URL(upstreamRequests[0]).hostname, 'source.example')
    assert.ok(upstreamRequests.every(url => !url.includes(authPayload.AccessToken) && !url.includes(songId)))
  } finally {
    if (originalSource === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalSource
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999009')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-play-song-1')
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual song similar items stay local', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999023')
    saveQQLoginCookie('uin=o999023; qm_keyst=test-key')
    const account = getAccountByQQ('999023')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-similar-song-1' })
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-similar-song-1', JSON.stringify({
      song: {
        source: 'tx',
        songmid: 'qq-similar-song-1',
        name: 'QQ Similar Seed',
        singer: 'QQ Similar Artist',
        albumName: 'QQ Album',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { strMediaMid: 'qq-media-seed' },
      },
    }))

    const upstreamRequests: string[] = []
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-artist-seed', JSON.stringify({
      song: {
        source: 'tx',
        songmid: 'qq-artist-seed',
        name: 'QQ Artist Seed',
        singer: 'QQ Artist From Cache',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { strMediaMid: 'qq-media-seed' },
      },
    }))
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        const pageSize = Number(body.req?.param?.num_per_page ?? 0)
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              body: {
                item_song: Array.from({ length: pageSize }, (_, index) => ({
                  id: index + 1,
                  mid: `qq-similar-result-${index + 1}`,
                  title: `QQ Similar Result ${index + 1}`,
                  interval: 188,
                  singer: [{ name: 'QQ Similar Artist', mid: 'qq-artist-1' }],
                  album: { name: 'QQ Album', mid: 'qq-album-1' },
                  file: { media_mid: `qq-media-${index + 1}`, size_320mp3: 1024 },
                })),
              },
              meta: { estimate_sum: pageSize },
            },
          },
        })
      }
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual id leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/Similar?Limit=3&Fields=AudioInfo`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/Similar`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.Items.length, 3)
    assert.equal(payload.Items[0].Type, 'Audio')
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999023')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-similar-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual song lyrics return timed lyric lines', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999024')
    saveQQLoginCookie('uin=o999024; qm_keyst=test-key')
    const account = getAccountByQQ('999024')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-lyrics-song-1' })
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-lyrics-song-1', JSON.stringify({
      song: {
        source: 'tx',
        songmid: 'qq-lyrics-song-1',
        name: 'QQ Lyrics Song',
        singer: 'QQ Lyrics Artist',
        albumName: 'QQ Lyrics Album',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { songId: 813021, strMediaMid: 'qq-media-lyrics' },
      },
    }))

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com' && requestUrl.pathname === '/cgi-bin/musicu.fcg') {
        return Response.json({ code: 0, req: { code: 0, data: { lyric: '32dabb4c5e9846fa6f3a98a26231e62ff79f20da667563566a10a49d7de6de0825700d8576a54a713c5ebe21e0226190' } } })
      }
      return Response.json({ error: 'unexpected upstream request' }, { status: 500 })
    }) as typeof fetch

    const prefetchedPlayback = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/PlaybackInfo`, {
        headers: { authorization: authHeader, 'user-agent': 'Amcfy Music/1.2.5' },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/PlaybackInfo`),
    )
    assert.equal(prefetchedPlayback.status, 200)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const cached = db.prepare("SELECT 1 FROM resource_cache WHERE resource_type = 'lyrics' AND url = ?").get('https://u.y.qq.com/cgi-bin/musicu.fcg')
      if (cached) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.ok(db.prepare("SELECT 1 FROM resource_cache WHERE resource_type = 'lyrics' AND url = ?").get('https://u.y.qq.com/cgi-bin/musicu.fcg'))

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/Lyrics`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/Lyrics`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.deepEqual(payload.Lyrics, [
      { Start: 12300000, Text: '第一句' },
      { Start: 40000000, Text: '第二句' },
    ])
    assert.deepEqual(payload.Lines, payload.Lyrics)
    assert.match(payload.Text, /第一句/)

    const raw = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/Lyrics?format=lrc`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/Lyrics`),
    )
    assert.equal(raw.status, 200)
    assert.match(await raw.text(), /第二句/)

    const audioLyrics = await dispatchPlayerRequest(
      new Request(`http://local/Audio/${encodeURIComponent(songId)}/Lyrics`, {
        headers: { authorization: authHeader, 'user-agent': 'Narjo/93' },
      }),
      stripOptionalEmbyPrefix(`/Audio/${encodeURIComponent(songId)}/Lyrics`),
    )
    assert.equal(audioLyrics.status, 200)
    const audioLyricsPayload = await audioLyrics.json()
    assert.deepEqual(audioLyricsPayload.Lyrics, payload.Lyrics)

    const playbackInfo = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/PlaybackInfo`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/PlaybackInfo`),
    )
    assert.equal(playbackInfo.status, 200)
    const playbackPayload = await playbackInfo.json()
    assert.equal(playbackPayload.MediaSources[0].MediaStreams[1].Type, 'Subtitle')
    assert.equal(playbackPayload.MediaSources[0].MediaStreams[1].Index, 1)
    assert.equal(playbackPayload.MediaSources[0].MediaStreams[1].IsDefault, true)
    assert.equal(playbackPayload.MediaSources[0].DefaultSubtitleStreamIndex, 1)
    assert.equal(playbackPayload.MediaSources[0].MediaStreams[1].DeliveryMethod, 'External')
    assert.match(playbackPayload.MediaSources[0].MediaStreams[1].DeliveryUrl, /Stream\.js$/)
    assert.match(playbackPayload.MediaSources[0].MediaStreams[1].DeliveryUrl, /\/Subtitles\/1\/Stream\.js$/)

    const declaredSubtitle = await dispatchPlayerRequest(
      new Request(`http://local${playbackPayload.MediaSources[0].MediaStreams[1].DeliveryUrl}?Token=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(playbackPayload.MediaSources[0].MediaStreams[1].DeliveryUrl),
    )
    assert.equal(declaredSubtitle.status, 200)
    assert.match(declaredSubtitle.headers.get('content-type') ?? '', /application\/json/)
    const declaredPayload = await declaredSubtitle.json()
    assert.equal(declaredPayload.TrackEvents[0].Text, '第一句')

    const subtitle = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/1/Stream.lrc`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/1/Stream.lrc`),
    )
    assert.equal(subtitle.status, 200)
    assert.match(subtitle.headers.get('content-type') ?? '', /text\/plain/)
    assert.match(await subtitle.text(), /第一句/)

    const amcfySubtitle = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/Subtitles/2/Stream.js?id=${encodeURIComponent(songId)}&content-type=application%2Fjson&X-Emby-Client=Amcfy%20Music%20for%20iOS&X-Emby-Client-Version=1.2.5&X-Emby-Token=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'Amcfy Music/1.2.5' },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/Subtitles/2/Stream.js`),
    )
    assert.equal(amcfySubtitle.status, 200)
    assert.match(amcfySubtitle.headers.get('content-type') ?? '', /application\/json/)
    const amcfyPayload = await amcfySubtitle.json()
    assert.equal(amcfyPayload.TrackEvents[0].Text, '第一句')

    const queryTokenSubtitle = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/1/Stream.js?MediaBrowser%20Client=Musiver&Device=Mi-Mini-M2&Version=1.3.9&Token=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/1/Stream.js?MediaBrowser%20Client=Musiver&Device=Mi-Mini-M2&Version=1.3.9&Token=${authPayload.AccessToken}`),
    )
    assert.equal(queryTokenSubtitle.status, 200)
    assert.match(queryTokenSubtitle.headers.get('content-type') ?? '', /application\/json/)
    const subtitlePayload = await queryTokenSubtitle.json()
    assert.deepEqual(subtitlePayload.TrackEvents, [
      { Id: '1', Text: '第一句', StartPositionTicks: 12300000, EndPositionTicks: 40000000 },
      { Id: '2', Text: '第二句', StartPositionTicks: 40000000, EndPositionTicks: 70000000 },
    ])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999024')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-lyrics-song-1'").run()
    globalThis.fetch = originalFetch
  }
})

test('musiver subtitle js stream returns empty track events when QQ lyrics are unavailable', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999044')
    saveQQLoginCookie('uin=o999044; qm_keyst=test-key')
    const account = getAccountByQQ('999044')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-empty-lyrics-song' })

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-empty-lyrics-song', JSON.stringify({
      song: {
        source: 'tx',
        songmid: 'qq-empty-lyrics-song',
        name: 'QQ Empty Lyrics Song',
        singer: 'QQ Lyrics Artist',
        albumName: 'QQ Lyrics Album',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { songId: 813022, strMediaMid: 'qq-media-empty-lyrics' },
      },
    }))

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com' && requestUrl.pathname === '/cgi-bin/musicu.fcg') {
        return Response.json({})
      }
      return Response.json({ error: 'unexpected upstream request' }, { status: 500 })
    }) as typeof fetch

    const subtitle = await dispatchPlayerRequest(
      new Request(`http://local/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/2/Stream.js?MediaBrowser%20Client=Musiver&Device=Mi-Mini-M2&Version=1.3.9&Token=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Items/${encodeURIComponent(songId)}/${encodeURIComponent(songId)}/Subtitles/2/Stream.js?MediaBrowser%20Client=Musiver&Device=Mi-Mini-M2&Version=1.3.9&Token=${authPayload.AccessToken}`),
    )
    assert.equal(subtitle.status, 200)
    assert.match(subtitle.headers.get('content-type') ?? '', /application\/json/)
    assert.equal(subtitle.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await subtitle.json(), { TrackEvents: [] })
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999044')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-empty-lyrics-song'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual artist filters stay local instead of leaking invalid ids upstream', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999025')
    saveQQLoginCookie('uin=o999025; euin=encrypted999025; qm_keyst=test-key')
    const account = getAccountByQQ('999025')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    const upstreamRequests: string[] = []
    seedFavorites(account, [
      { source: 'tx', songmid: 'qq-artist-seed', singer: 'QQ Artist From Cache', name: 'QQ Artist Seed' },
      { source: 'tx', songmid: 'qq-artist-other', singer: 'Other Artist', name: 'Other Song' },
    ])
    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      throw Error('Unexpected artist request')
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&Recursive=true&Limit=30&ArtistIds=qq-artist-seed-artist-0`, {
        headers: { authorization: authHeader },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 1)
    assert.equal(payload.Items[0].Name, 'QQ Artist Seed')
    assert.equal(payload.Items[0].HasLyrics, true)
    assert.equal(payload.Items[0].MediaSources[0].MediaStreams[1].Codec, 'lrc')
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999025')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-artist-filter-%'").run()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-artist-seed'").run()
    globalThis.fetch = originalFetch
  }
})

test('musiver virtual song detail and artist filter keep lyrics and cover metadata', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999031')
    saveQQLoginCookie('uin=o999031; qm_keyst=test-key')
    const account = getAccountByQQ('999031')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: '0017Zt260lV7ll' })
    const authHeader = `MediaBrowser Client="Musiver", Device="Mi-Mini-M2", Version="1.3.9", Token="${authPayload.AccessToken}"`

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.0017Zt260lV7ll', JSON.stringify({
      song: {
        source: 'tx',
        songmid: '0017Zt260lV7ll',
        name: 'Musiver Virtual Song',
        singer: 'Musiver Artist',
        albumName: 'Musiver Album',
        albumId: '003virtualAlbum',
        interval: '03:08',
        img: 'https://y.gtimg.cn/music/photo_new/T002R500x500M000003virtualAlbum.jpg',
        types: [{ type: '320k', size: '1 MB' }],
        raw: { strMediaMid: 'qq-media-musiver' },
      },
    }))

    seedFavorites(account, [loadVirtualSong('0017Zt260lV7ll')!.song])
    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual request leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const detail = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`),
    )
    assert.equal(detail.status, 200)
    const detailPayload = await detail.json()
    assert.equal(detailPayload.Name, 'Musiver Virtual Song')
    assert.equal(detailPayload.ImageTags.Primary, songId)
    assert.equal(detailPayload.AlbumPrimaryImageTag, songId)
    assert.equal(detailPayload.HasLyrics, true)
    assert.equal(detailPayload.MediaSources[0].MediaStreams[1].Codec, 'lrc')

    const artistItems = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=AudioInfo%2CSortName%2CMediaSources%2CDateCreated%2CProductionYear%2CCanDelete&StartIndex=0&Limit=30&ImageTypeLimit=1&EnableImageTypes=Primary&SortBy=CommunityRating&SortOrder=Descending&ArtistIds=0017Zt260lV7ll-artist-0`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items`),
    )
    assert.equal(artistItems.status, 200)
    const artistPayload = await artistItems.json()
    assert.equal(artistPayload.TotalRecordCount, 1)
    assert.equal(artistPayload.Items[0].Name, 'Musiver Virtual Song')
    assert.equal(artistPayload.Items[0].ImageTags.Primary, songId)
    assert.equal(artistPayload.Items[0].HasLyrics, true)
    assert.equal(artistPayload.Items[0].MediaSources[0].MediaStreams[1].DeliveryMethod, 'External')
    assert.deepEqual(upstreamRequests, [])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999031')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.0017Zt260lV7ll'").run()
    globalThis.fetch = originalFetch
  }
})

test('musiver virtual song detail fetches QQ metadata when cache is missing', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999037')
    saveQQLoginCookie('uin=o999037; qm_keyst=test-key')
    const account = getAccountByQQ('999037')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-missing-cache-song' })
    const authHeader = `MediaBrowser Client="Musiver", Device="Mi-Mini-M2", Version="1.3.9", Token="${authPayload.AccessToken}"`

    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { songinfo?: { param?: { song_mid?: string } } } : {}
        assert.equal(body.songinfo?.param?.song_mid, 'qq-missing-cache-song')
        return Response.json({
          code: 0,
          songinfo: {
            code: 0,
            data: {
              track_info: {
                id: 123,
                mid: 'qq-missing-cache-song',
                title: 'QQ Missing Cache Song',
                interval: 201,
                singer: [{ name: 'QQ Detail Artist', mid: 'qq-detail-artist' }],
                album: { name: 'QQ Detail Album', mid: 'qq-detail-album', time_public: '2026-01-01' },
                file: { media_mid: 'qq-detail-media', size_128mp3: 1024, size_320mp3: 2048 },
              },
            },
          },
        })
      }
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual request leaked upstream' }, { status: 500 })
    }) as typeof fetch

    const detail = await dispatchPlayerRequest(
      new Request(`http://local/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`, {
        headers: { authorization: authHeader, 'user-agent': 'musiver/1.3.9 (Macintosh)' },
      }),
      stripOptionalEmbyPrefix(`/Users/${authPayload.User.Id}/Items/${encodeURIComponent(songId)}`),
    )
    assert.equal(detail.status, 200)
    const payload = await detail.json()
    assert.equal(payload.Name, 'QQ Missing Cache Song')
    assert.equal(payload.ImageTags.Primary, songId)
    assert.equal(payload.AlbumPrimaryImageTag, songId)
    assert.equal(payload.HasLyrics, true)
    assert.equal(payload.MediaSources[0].MediaStreams[1].Codec, 'lrc')
    assert.deepEqual(upstreamRequests, [])
    const cached = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get('virtual.song.qq-missing-cache-song') as { value_json: string } | undefined
    assert.ok(cached)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999037')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key = 'virtual.song.qq-missing-cache-song'").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby virtual audio GET fetches QQ metadata when cache is missing', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999214')
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    saveQQLoginCookie('uin=o999214; qm_keyst=test-key')
    const account = getAccountByQQ('999214')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songmid = 'qq-audio-missing-cache'
    const songId = encodeVirtualId({ kind: 'qq-song', songmid })
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`
    const qqDetailRequests: string[] = []
    const requestedQualities: string[] = []

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'u.y.qq.com') {
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body) as {
            songinfo?: { param?: { song_mid?: string } }
            req?: { module?: string }
          }
          : {}
        if (body.req?.module === 'music.musicasset.PlayRecentlyWrite') {
          return Response.json({ code: 0, req: { code: 0, data: { ret: 0 } } })
        }
        if (!body.songinfo) return Response.json({ error: 'unexpected QQ request' }, { status: 500 })
        qqDetailRequests.push(body.songinfo.param?.song_mid ?? '')
        return Response.json({
          code: 0,
          songinfo: {
            code: 0,
            data: {
              track_info: {
                id: 214,
                mid: songmid,
                title: 'QQ Audio Missing Cache',
                interval: 188,
                singer: [{ name: 'QQ Audio Artist', mid: 'qq-audio-artist' }],
                album: { name: 'QQ Audio Album', mid: 'qq-audio-album' },
                file: { media_mid: 'qq-audio-media', size_128mp3: 1024, size_320mp3: 2048 },
              },
            },
          },
        })
      }
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: 'https://cdn.example/audio.mp3' })
      }
      if (requestUrl.hostname === 'cdn.example') return new Response('audio-from-cdn', { headers: { 'content-type': 'audio/mpeg' } })
      if (requestUrl.hostname === 'stat6.y.qq.com') return new Response('{}')
      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby/Audio/${encodeURIComponent(songId)}/universal?api_key=${authPayload.AccessToken}`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(`/emby/Audio/${encodeURIComponent(songId)}/universal`),
    )
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), 'https://cdn.example/audio.mp3')
    assert.deepEqual(qqDetailRequests, [songmid])
    assert.deepEqual(requestedQualities, ['320k'])
    const cached = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(`virtual.song.${songmid}`) as { value_json: string } | undefined
    assert.ok(cached)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999214')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-audio-missing-cache')
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run('qq-audio-missing-cache')
    db.prepare("DELETE FROM jobs WHERE type = 'archive.track' AND json_extract(payload_json, '$.songmid') = ?").run('qq-audio-missing-cache')
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) {
      delete process.env.LX_MUSIC_SOURCE_SCRIPT
    } else {
      process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
    }
  }
})

test('narjo MP3 fallback rejects malformed FLAC instead of redirecting incompatible audio', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const songmid = `qq-narjo-mp3-fallback-${Date.now()}`
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999118')
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    saveQQLoginCookie('uin=o999118; qm_keyst=test-key')
    const account = getAccountByQQ('999118')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid })
    const authHeader = `MediaBrowser Client="Narjo", Version="93", Device="iOS", Token="${authPayload.AccessToken}"`
    const song: MusicInfo = {
      source: 'tx',
      songmid,
      name: 'Narjo MP3 Fallback Song',
      singer: 'QQ Artist',
      interval: '03:08',
      types: [{ type: 'flac', size: '49 MB' }, { type: '320k', size: '5 MB' }],
    }
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run(`virtual.song.${songmid}`, JSON.stringify({ song }))

    const requestedQualities: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        if (body.quality === '320k') throw new TypeError('fetch failed')
        return Response.json({ url: `https://cdn.example/audio-${body.quality}.flac` })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response(`audio-${requestUrl.pathname}`, { headers: { 'content-type': 'audio/flac' } })
      }
      if (requestUrl.hostname === 'stat6.y.qq.com') return new Response('{}')
      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const response = await dispatchPlayerRequest(
      new Request(`http://local/Audio/${encodeURIComponent(songId)}/universal.mp3?api_key=${authPayload.AccessToken}`, {
        headers: { 'X-Emby-Authorization': authHeader, 'user-agent': 'Narjo/93' },
      }),
      stripOptionalEmbyPrefix(`/Audio/${encodeURIComponent(songId)}/universal.mp3`),
    )
    assert.equal(response.status, 502)
    assert.equal(response.headers.get('location'), null)
    assert.ok(requestedQualities.includes('320k'))
    assert.ok(requestedQualities.includes('flac'))
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999118')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run(songmid)
    db.prepare("DELETE FROM jobs WHERE json_extract(payload_json, '$.songmid') = ?").run(songmid)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) {
      delete process.env.LX_MUSIC_SOURCE_SCRIPT
    } else {
      process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
    }
  }
})

test('Amcfy remote main.m3u8 request uses direct audio at the bitrate limit', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999032')
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'music-url.unplayable.tx.003CnoIy3AcyPE%'").run()
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    saveQQLoginCookie('uin=o999032; qm_keyst=test-key')
    const account = getAccountByQQ('999032')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: '003CnoIy3AcyPE' })
    const authHeader = `MediaBrowser Client="Amcfy Music for iOS", Device="iPhone", Version="1.2.10", Token="${authPayload.AccessToken}"`
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.003CnoIy3AcyPE', JSON.stringify({
      song: {
        source: 'tx',
        songmid: '003CnoIy3AcyPE',
        name: '天公疼憨人',
        singer: '曾心梅',
        albumName: '天公疼憨人',
        albumId: '001ujqZ31d05Tm',
        interval: '4:22',
        types: [{ type: 'flac', size: '30MB' }, { type: '320k', size: '10MB' }, { type: '128k', size: '4.01MB' }],
        raw: { songId: 104833610, strMediaMid: '000Tgfyk3sAoaL' },
      },
    }))

    const requestedQualities: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: 'https://cdn.example/audio.mp3' })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('audio-bytes', { headers: { 'content-type': 'audio/mpeg' } })
      }
      if (requestUrl.hostname === 'stat6.y.qq.com') return new Response('{}')
      return Response.json({ Items: [], TotalRecordCount: 0 })
    }) as typeof fetch

    const requestPath = `/Audio/${encodeURIComponent(songId)}/main.m3u8`
    const requestQuery = `MaxStreamingBitrate=320000&AudioCodec=mp3&TranscodingContainer=ts&TranscodingProtocol=hls&EnableRedirection=true&api_key=${authPayload.AccessToken}`
    const head = await dispatchPlayerRequest(
      new Request(`http://local/emby${requestPath}?${requestQuery}`, {
        method: 'HEAD',
        headers: { authorization: authHeader, 'user-agent': 'Amcfy Music/1.2.10' },
      }),
      stripOptionalEmbyPrefix(requestPath),
    )
    assert.equal(head.status, 302)
    assert.equal(head.headers.get('content-type'), 'audio/mpeg')
    assert.deepEqual(requestedQualities, ['320k'])

    const response = await dispatchPlayerRequest(
      new Request(`http://local/emby${requestPath}?${requestQuery}`, {
        headers: { authorization: authHeader, 'user-agent': 'Amcfy Music/1.2.10' },
      }),
      stripOptionalEmbyPrefix(requestPath),
    )
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), 'https://cdn.example/audio.mp3')
    assert.equal(requestedQualities[0], '320k')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999032')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.003CnoIy3AcyPE')
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'music-url.unplayable.tx.003CnoIy3AcyPE%'").run()
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run('003CnoIy3AcyPE')
    db.prepare("DELETE FROM jobs WHERE type = 'archive.track' AND json_extract(payload_json, '$.songmid') = ?").run('003CnoIy3AcyPE')
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) {
      delete process.env.LX_MUSIC_SOURCE_SCRIPT
    } else {
      process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
    }
  }
})

test('local emby virtual playback reports are consumed locally', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999010')
    saveQQLoginCookie('uin=o999010; qm_keyst=test-key')
    const account = getAccountByQQ('999010')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const playlistId = encodeVirtualId({ kind: 'qq-daily' })
    const songId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-report-song-1', playlistId })
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-report-song-1', JSON.stringify({
      playlistId,
      song: {
        source: 'tx',
        songmid: 'qq-report-song-1',
        name: 'QQ Report Song',
        singer: 'QQ Artist',
        albumName: 'QQ Album',
        albumId: 'qq-album',
        interval: '03:08',
        types: [{ type: '320k', size: '1 MB' }],
      },
    }))

    const upstreamRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      upstreamRequests.push(String(url))
      return Response.json({ error: 'virtual id leaked upstream' }, { status: 500 })
    }) as typeof fetch

    for (const path of ['/emby/Sessions/Playing', '/emby/Sessions/Playing/Stopped']) {
      const response = await dispatchPlayerRequest(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Emby-Authorization': authHeader,
          },
          body: JSON.stringify({
            ItemId: songId,
            IsPaused: false,
            PositionTicks: 0,
            PlaySessionId: 'test-session',
          }),
        }),
        stripOptionalEmbyPrefix(path),
      )
      assert.equal(response.status, 204)
    }

    assert.deepEqual(upstreamRequests, [])
    const syncJob = db.prepare(`
      SELECT id
      FROM jobs
      WHERE type = 'archive.track'
        AND json_extract(payload_json, '$.songmid') = ?
      LIMIT 1
    `).get('qq-report-song-1')
    assert.equal(syncJob, undefined)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999010')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-report-song-1')
    db.prepare("DELETE FROM tracks WHERE songmid = ? AND source = 'tx'").run('qq-report-song-1')
    globalThis.fetch = originalFetch
  }
})

test('local emby image requests fetch cached QQ virtual artwork', async () => {
  const originalFetch = globalThis.fetch
  const albumId = '001TestCover42'
  const albumCover = 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + albumId + '.jpg'
  try {
    saveQQLoginCookie('uin=o999890; qm_keyst=test-key')
    const account = getAccountByQQ('999890')!
    const virtualId = encodeVirtualId({ kind: 'qq-song', songmid: 'qq-image-song' })
    db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run('virtual.song.qq-image-song', JSON.stringify({
      song: {
        source: 'tx',
        songmid: 'qq-image-song',
        name: 'QQ Image Song',
        singer: 'QQ Artist',
        albumName: 'QQ Album',
        albumId,
        img: 'https://img.example/qq-image.jpg',
        interval: '03:00',
        types: [],
      },
    }))

    const imageRequests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'img.example') imageRequests.push(String(url))
      if (String(url) === albumCover) {
        assert.match(new Headers(init?.headers).get('user-agent') ?? '', /Chrome\/69\.0\.3497\.100/)
        return new Response('album-cover-bytes', { headers: { 'content-type': 'image/jpeg' } })
      }
      if (requestUrl.pathname.endsWith('/Items')) return Response.json({ Items: [] })
      return new Response('qq-image-bytes', {
        headers: { 'content-type': 'image/png' },
      })
    }) as typeof fetch

    db.prepare('DELETE FROM resource_cache WHERE url = ?').run('https://img.example/qq-image.jpg')
    rmSync(join(process.env.MUSIC_DATA_DIR ?? './data', 'resources', 'image'), { recursive: true, force: true })

    const response = await dispatchPlayerRequest(
      localEmbyRequestForAccount(account, `http://local/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary?maxWidth=480&maxHeight=480`),
      stripOptionalEmbyPrefix(`/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary`),
    )

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(await response.text(), 'qq-image-bytes')
    assert.deepEqual(imageRequests, ['https://img.example/qq-image.jpg'])
    await waitFor(() => Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE url = ?').get('https://img.example/qq-image.jpg')))

    const cached = await dispatchPlayerRequest(
      localEmbyRequestForAccount(account, `http://local/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary?maxWidth=480&maxHeight=480`),
      stripOptionalEmbyPrefix(`/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary`),
    )
    assert.equal(cached.status, 200)
    assert.equal(await cached.text(), 'qq-image-bytes')
    assert.equal(imageRequests.length, 1)

    const tagged = await dispatchPlayerRequest(
      localEmbyRequestForAccount(account, `http://local/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary/${encodeURIComponent(virtualId)}?maxWidth=480&maxHeight=480`),
      stripOptionalEmbyPrefix(`/emby/Items/${encodeURIComponent(virtualId)}/Images/Primary/${encodeURIComponent(virtualId)}`),
    )
    assert.equal(tagged.status, 200)
    assert.equal(await tagged.text(), 'qq-image-bytes')
    assert.equal(imageRequests.length, 1)

    const virtualAlbumId = encodeVirtualId({ kind: 'qq-album', id: albumId })
    for (const id of [virtualAlbumId, albumId]) {
      const path = '/emby/Items/' + id + '/Images/Primary'
      const response = await dispatchPlayerRequest(
        localEmbyRequestForAccount(account, 'http://local' + path + '?tag=' + virtualId),
        stripOptionalEmbyPrefix(path),
      )
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/jpeg')
      assert.equal(await response.text(), 'album-cover-bytes')
    }
    await waitFor(() => Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE url = ?').get(albumCover)))
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin=?').run('999890')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-image-song')
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('virtual.song.qq-stream-song-1')
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run('https://img.example/qq-image.jpg')
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(albumCover)
    globalThis.fetch = originalFetch
  }
})

test('narjo virtual playlist and songmid image requests stay local when artwork is unavailable', async () => {
  const originalFetch = globalThis.fetch
  const songmid = '000jUWj52SiXUb'
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999116')
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    saveQQLoginCookie('uin=o999116; qm_keyst=test-key')
    const account = getAccountByQQ('999116')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()

    const song: MusicInfo = {
      source: 'tx',
      songmid,
      name: 'Narjo No Artwork Song',
      singer: 'QQ Artist',
      albumName: 'QQ Album',
      interval: '03:08',
      types: [{ type: '320k', size: '1 MB' }],
    }
    ensureTrack(song)

    globalThis.fetch = (async () => Response.json({ error: 'should not proxy upstream' }, { status: 500 })) as typeof fetch

    const playlistCover = await dispatchPlayerRequest(
      new Request(`http://local/Items/pl-${encodeURIComponent(encodeVirtualId({ kind: 'qq-daily' }))}/Images/Primary?api_key=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'Narjo/93' },
      }),
      stripOptionalEmbyPrefix(`/Items/pl-${encodeURIComponent(encodeVirtualId({ kind: 'qq-daily' }))}/Images/Primary`),
    )
    assert.equal(playlistCover.status, 204)
    assert.equal(playlistCover.headers.get('x-x-music-source'), 'local')

    const songmidCover = await dispatchPlayerRequest(
      new Request(`http://local/Items/${songmid}/Images/Primary?api_key=${authPayload.AccessToken}`, {
        headers: { 'user-agent': 'Narjo/93' },
      }),
      stripOptionalEmbyPrefix(`/Items/${songmid}/Images/Primary`),
    )
    assert.equal(songmidCover.status, 204)
    assert.equal(songmidCover.headers.get('x-x-music-source'), 'local')
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999116')
    clearQQLoginCookie()
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('local emby root library reads cached QQ favorites and playlists without upstream', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999117')
    saveQQLoginCookie('uin=o999117; euin=encrypted999117; qm_keyst=test-key')
    const account = getAccountByQQ('999117')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="Amcfy Music for iOS", Version="1.0.20.5875", Device="iPhone", Token="${authPayload.AccessToken}"`

    let favoriteRequests = 0
    let playlistRequests = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname) && requestUrl.pathname.includes('/cgi-bin/musics.fcg')) {
        const body = parseQQRequestBody(init)
        const item = qqResponseItem(body)
        if (item?.method === 'CgiGetDiss') {
          favoriteRequests += 1
          return Response.json({
            code: 0,
            req: {
              code: 0,
              data: {
                songlist: [{
                  id: 123,
                  mid: 'qq-root-song-1',
                  title: 'Root Favorite Song',
                  interval: 180,
                  singer: [{ name: 'Root Artist', mid: 'root-artist-1' }],
                  album: { name: 'Root Album', mid: 'root-album-1', time_public: '2025-01-02' },
                  file: { media_mid: 'root-media-1', size_320mp3: 2048 },
                }],
                total_song_num: 1,
              },
            },
          })
        }
        if (item?.method === 'GetPlaylistByUin') {
          assert.equal(item.module, 'music.musicasset.PlaylistBaseRead')
          playlistRequests += 1
          return Response.json({
            code: 0,
            req: {
              code: 0,
              data: {
                total: 1,
                bFinish: true,
                v_playlist: [{
                  tid: 'root-playlist-1',
                  dirName: 'Root Playlist',
                  songNum: 12,
                  updateTime: 1738555506,
                  nick: 'Root User',
                  picUrl: 'https://y.qq.com/root-playlist.jpg',
                }],
              },
            },
          })
        }
      }

      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    const audioPath = `/emby/Users/${authPayload.User.Id}/Items`
    const audioQuery = 'StartIndex=0&Limit=21&SortBy=Random&SortOrder=Ascending&IncludeItemTypes=Audio&EnableImageTypes=Primary%2CBackdrop%2CThumb&Fields=BasicSyncInfo%2CProductionYear%2CThumb%2CPath&ImageTypeLimit=1&Recursive=true&ParentId=x-music-music'
    const [songs, cachedSongs] = await Promise.all([
      dispatchPlayerRequest(new Request(`http://local${audioPath}?${audioQuery}`, { headers: { 'X-Emby-Authorization': authHeader } }), stripOptionalEmbyPrefix(audioPath)),
      dispatchPlayerRequest(new Request(`http://local${audioPath}?${audioQuery}`, { headers: { 'X-Emby-Authorization': authHeader } }), stripOptionalEmbyPrefix(audioPath)),
    ])
    assert.equal(songs.status, 200)
    assert.equal(cachedSongs.status, 200)
    const songsPayload = await songs.json()
    const cachedSongsPayload = await cachedSongs.json()
    assert.equal(songsPayload.TotalRecordCount, 1)
    assert.equal(songsPayload.Items[0].Name, 'Root Favorite Song')
    assert.equal(songsPayload.Items[0].Type, 'Audio')
    assert.equal(songsPayload.Items[0].UserData.IsFavorite, true)
    assert.deepEqual(cachedSongsPayload, songsPayload)
    assert.equal(favoriteRequests, 1)

    const albumQuery = 'StartIndex=0&Limit=21&SortBy=Random&SortOrder=Ascending&IncludeItemTypes=MusicAlbum&Fields=PrimaryImageAspectRatio%2CChildCount%2CProductionYear&EnableImageTypes=Primary%2CThumb&ImageTypeLimit=1&Recursive=true&ParentId=x-music-music'
    const albums = await dispatchPlayerRequest(
      new Request(`http://local${audioPath}?${albumQuery}`, { headers: { 'X-Emby-Authorization': authHeader } }),
      stripOptionalEmbyPrefix(audioPath),
    )
    assert.equal(albums.status, 200)
    const albumsPayload = await albums.json()
    assert.equal(albumsPayload.TotalRecordCount, 3)
    assert.deepEqual(albumsPayload.Items.slice(0, 2).map((item: { Name: string; Type: string }) => [item.Name, item.Type]), [
      ['每日推荐', 'MusicAlbum'],
      ['猜你喜欢', 'MusicAlbum'],
    ])
    assert.ok(albumsPayload.Items.some((item: { Name: string; Type: string }) => item.Name === 'Root Playlist' && item.Type === 'MusicAlbum'))
    assert.ok(albumsPayload.Items.some((item: { Name: string; Type: string }) => item.Name === '每日推荐' && item.Type === 'MusicAlbum'))

    const playlists = await dispatchPlayerRequest(
      new Request(`http://local${audioPath}?StartIndex=0&Limit=21&SortBy=SortName&IncludeItemTypes=Playlist&Recursive=true&ParentId=x-music-music`, { headers: { 'X-Emby-Authorization': authHeader } }),
      stripOptionalEmbyPrefix(audioPath),
    )
    assert.equal(playlists.status, 200)
    const playlistsPayload = await playlists.json()
    assert.equal(playlistsPayload.TotalRecordCount, 3)
    assert.deepEqual(playlistsPayload.Items.slice(0, 2).map((item: { Name: string; Type: string }) => [item.Name, item.Type]), [
      ['每日推荐', 'Playlist'],
      ['猜你喜欢', 'Playlist'],
    ])
    assert.ok(playlistsPayload.Items.some((item: { Name: string; Type: string }) => item.Name === 'Root Playlist' && item.Type === 'Playlist'))
    assert.equal(playlistRequests, 1)

    const mixed = await dispatchPlayerRequest(
      new Request(`http://local${audioPath}?StartIndex=0&Limit=10&SortBy=SortName&IncludeItemTypes=Audio%2CMusicAlbum&Recursive=true&ParentId=x-music-music`, { headers: { 'X-Emby-Authorization': authHeader } }),
      stripOptionalEmbyPrefix(audioPath),
    )
    assert.equal(mixed.status, 200)
    const mixedPayload = await mixed.json()
    assert.equal(mixedPayload.TotalRecordCount, 4)
    assert.ok(mixedPayload.Items.some((item: { Name: string; Type: string }) => item.Name === 'Root Favorite Song' && item.Type === 'Audio'))
    assert.ok(mixedPayload.Items.some((item: { Name: string; Type: string }) => item.Name === 'Root Playlist' && item.Type === 'MusicAlbum'))
    assert.equal(favoriteRequests, 1)
    assert.equal(playlistRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999117')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key IN ('virtual.song.qq-root-song-1', 'virtual.album.root-album-1', 'virtual.playlist.root-playlist-1')").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby root audio defaults to created time descending without upstream sort params', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999121')
    saveQQLoginCookie('uin=o999121; euin=encrypted999121; qm_keyst=test-key')
    const account = getAccountByQQ('999121')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="ampcast", Version="0.9.28", Device="PC", Token="${authPayload.AccessToken}"`

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname) && requestUrl.pathname.includes('/cgi-bin/musics.fcg')) {
        const body = parseQQRequestBody(init)
        assert.equal(qqResponseItem(body)?.method, 'CgiGetDiss')
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: [{
                id: 1201,
                mid: 'qq-default-sort-old',
                title: 'A Older Favorite',
                interval: 180,
                favoriteTime: '2025-01-01T00:00:00.000Z',
                singer: [{ name: 'Sort Artist', mid: 'sort-artist-1' }],
                album: { name: 'Sort Album', mid: 'sort-album-1', time_public: '2025-01-02' },
                file: { media_mid: 'sort-media-1', size_320mp3: 2048 },
              }, {
                id: 1202,
                mid: 'qq-default-sort-new',
                title: 'Z Newer Favorite',
                interval: 180,
                favoriteTime: '2025-02-01T00:00:00.000Z',
                singer: [{ name: 'Sort Artist', mid: 'sort-artist-1' }],
                album: { name: 'Sort Album', mid: 'sort-album-1', time_public: '2025-01-02' },
                file: { media_mid: 'sort-media-2', size_320mp3: 2048 },
              }],
              total_song_num: 2,
            },
          },
        })
      }

      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    const audioPath = `/emby/Users/${authPayload.User.Id}/Items`
    const response = await dispatchPlayerRequest(
      new Request(`http://local${audioPath}?StartIndex=0&Limit=10&IncludeItemTypes=Audio&Recursive=true&ParentId=x-music-music`, {
        headers: { 'X-Emby-Authorization': authHeader },
      }),
      stripOptionalEmbyPrefix(audioPath),
    )
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.TotalRecordCount, 2)
    assert.deepEqual(payload.Items.map((item: { Name: string }) => item.Name), [
      'Z Newer Favorite',
      'A Older Favorite',
    ])
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999121')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key IN ('virtual.song.qq-default-sort-old', 'virtual.song.qq-default-sort-new')").run()
    globalThis.fetch = originalFetch
  }
})

test('local emby random root library order reshuffles cached QQ items per request', async () => {
  const originalFetch = globalThis.fetch
  try {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999119')
    saveQQLoginCookie('uin=o999119; euin=encrypted999119; qm_keyst=test-key')
    const account = getAccountByQQ('999119')
    assert.ok(account)

    const auth = await handleLocalEmbyRequest(new Request('http://local/emby/Users/AuthenticateByName', {
      method: 'POST',
      body: JSON.stringify({ Username: account.embyUsername, Pw: account.embyPassword }),
    }), stripOptionalEmbyPrefix('/emby/Users/AuthenticateByName'))
    assert.equal(auth?.status, 200)
    const authPayload = await auth!.json()
    const authHeader = `MediaBrowser Client="Amcfy Music for iOS", Version="1.0.20.5875", Device="iPhone", Token="${authPayload.AccessToken}"`

    let favoriteRequests = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (isQQMusicHost(requestUrl.hostname) && requestUrl.pathname.includes('/cgi-bin/musics.fcg')) {
        const body = parseQQRequestBody(init)
        assert.equal(qqResponseItem(body)?.method, 'CgiGetDiss')
        favoriteRequests += 1
        return Response.json({
          code: 0,
          req: {
            code: 0,
            data: {
              songlist: Array.from({ length: 12 }, (_, index) => ({
                id: 1000 + index,
                mid: `qq-random-song-${index}`,
                title: `Random Favorite Song ${index}`,
                interval: 180,
                singer: [{ name: 'Random Artist', mid: 'random-artist-1' }],
                album: { name: 'Random Album', mid: `random-album-${index}`, time_public: '2025-01-02' },
                file: { media_mid: `random-media-${index}`, size_320mp3: 2048 },
              })),
              total_song_num: 12,
            },
          },
        })
      }

      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    const audioPath = `/emby/Users/${authPayload.User.Id}/Items`
    const audioQuery = 'StartIndex=0&Limit=12&SortBy=Random&SortOrder=Ascending&IncludeItemTypes=Audio&Recursive=true&ParentId=x-music-music'
    const orders: string[] = []
    for (let index = 0; index < 6; index += 1) {
      const response = await dispatchPlayerRequest(
        new Request(`http://local${audioPath}?${audioQuery}`, { headers: { 'X-Emby-Authorization': authHeader } }),
        stripOptionalEmbyPrefix(audioPath),
      )
      assert.equal(response.status, 200)
      const payload = await response.json()
      assert.equal(payload.TotalRecordCount, 12)
      orders.push(payload.Items.map((item: { Id: string }) => item.Id).join(','))
    }

    assert.ok(new Set(orders).size > 1)
    assert.equal(favoriteRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('999119')
    clearQQLoginCookie()
    db.prepare("DELETE FROM app_settings WHERE key LIKE 'virtual.song.qq-random-song-%'").run()
    globalThis.fetch = originalFetch
  }
})

test('virtual emby ids round-trip structured ids', () => {
  const id = encodeVirtualId({ kind: 'qq-song', songmid: 'abc', playlistId: 'list1' })
  assert.deepEqual(decodeVirtualId(id), { kind: 'qq-song', songmid: 'abc', playlistId: 'list1' })
})

test('QQ song virtual ids are stable across playlists by default', () => {
  const song = {
    source: 'tx' as const,
    songmid: 'stable-song',
    name: 'Stable Song',
    singer: 'Artist',
  }
  assert.equal(songVirtualId(song), songVirtualId(song, encodeVirtualId({ kind: 'qq-playlist', id: 'playlist-a' })))
  assert.deepEqual(decodeVirtualId(songVirtualId(song)), { kind: 'qq-song', songmid: 'stable-song' })
})

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('player settings retain only local credentials and per-user WebDAV storage', () => {
  saveQQLoginCookie('uin=o998871; qm_keyst=test-key')
  const user = getAccountByQQ('998871')!
  try {
    const dsn = 'https://alice:private@dav.example/music'
    const saved = updateAccountEmbyConfig(user.userId, { sourceWebdavDsn: dsn })!
    assert.equal(saved.webdavDsn, dsn)
    assert.equal(saved.embyPassword, user.embyPassword)
    const profile = getAccountProfile(user.userId)!.account
    assert.equal(profile.sourceWebdavDsn, 'https://alice:********@dav.example/music')
    assert.equal(profile.hasWebdavDsn, true)
    for (const key of ['embyDsn', 'embyProxyTimeoutMs', 'embyUserId', 'embyAccessToken']) {
      assert.ok(!(key in saved) && !(key in profile))
    }
    assert.equal(updateAccountEmbyConfig(user.userId, { password: 'updated' })?.webdavDsn, dsn)
    assert.equal(updateAccountEmbyConfig(user.userId, { sourceWebdavDsn: '' })?.webdavDsn, undefined)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin=?').run('998871')
    clearQQLoginCookie()
  }
})

test('Emby favorite mutations patch the bound snapshot without scheduling playback or archive jobs', async t => {
  const id = '998880'
  saveQQLoginCookie('uin=o998880; euin=fixture; qm_keyst=test-key')
  configureAccountWebdav(id)
  const account = getAccountByQQ(id)!
  const song: MusicInfo = { source: 'tx', songmid: 'favorite-mutations', name: 'Favorite', singer: 'Test', raw: { songId: 998880 } }
  rememberTestVirtualSong(song)
  seedFavorites(account, [])
  t.after(() => {
    db.prepare('DELETE FROM users WHERE id=?').run(account.userId)
    db.prepare('DELETE FROM app_settings WHERE key=?').run('virtual.song.' + song.songmid)
    clearQQLoginCookie()
  })
  let favorite = false
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(isQQMusicHost(new URL(url).hostname))
    const body = parseQQRequestBody(init)
    calls.push(qqResponseItem(body).method)
    return qqFavoriteWriteResponse(body, favorite)
  })
  for (const [method, suffix] of [['POST', ''], ['DELETE', ''], ['POST', ''], ['POST', '/Delete']]) {
    favorite = method === 'POST' && !suffix
    const path = '/Users/' + id + '/FavoriteItems/' + songVirtualId(song) + suffix
    const response = await dispatchPlayerRequest(localEmbyRequestForAccount(account, 'http://local' + path, { method }), path)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).IsFavorite, favorite)
    assert.deepEqual(cachedFavorites(account).map(item => item.songmid), favorite ? [song.songmid] : [])
  }
  assert.ok(calls.length >= 4)
  assert.equal(db.prepare("SELECT count(*) FROM jobs WHERE user_id=? AND type IN ('archive.track','history.report')").pluck().get(id), 0)
})

test('Emby LX and WebDAV sessions both count once after halfway, only LX schedules archive', async t => {
  const original = process.env.LX_MUSIC_SOURCE_SCRIPT
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://source.example/music/url?key=fixture'
  const id = '998881'
  saveQQLoginCookie('uin=o998881; qm_keyst=test-key')
  configureAccountWebdav(id)
  const account = getAccountByQQ(id)!
  const song: MusicInfo = { source: 'tx', songmid: 'session-events', name: 'Test Song', singer: 'Test Artist',
    interval: '01:00', types: [{ type: '320k' }], raw: { songId: 998881 } }
  rememberTestVirtualSong(song)
  t.after(() => {
    db.prepare('DELETE FROM users WHERE id=?').run(account.userId)
    db.prepare('DELETE FROM app_settings WHERE key=?').run('virtual.song.' + song.songmid)
    db.prepare("DELETE FROM tracks WHERE source='tx' AND songmid=?").run(song.songmid)
    clearQQLoginCookie()
    if (original === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = original
  })
  const jobs = (type: string) => db.prepare('SELECT count(*) FROM jobs WHERE type=? AND user_id=?').pluck().get(type, id)
  const plays = () => db.prepare('SELECT count(*) FROM play_events WHERE user_id=?').pluck().get(id)
  const item = songVirtualId(song)
  let fallback = true
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const host = new URL(url).hostname
    if (host === 'webdav.example') {
      assert.equal(new Headers(init.headers).get('range'), 'bytes=0-2')
      return new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/3' } })
    }
    if (host === 'source.example' && !fallback) return Response.json({ url: 'https://cdn.example/music.mp3' })
    return new Response(null, { status: 404 })
  })
  for (const session of ['dav', 'lx']) {
    fallback = session === 'dav'
    const before = fallback ? 0 : 1
    const audio = '/Audio/' + item + '/universal'
    const response = await dispatchPlayerRequest(localEmbyRequestForAccount(account,
      'http://local' + audio + '?PlaySessionId=' + session, { headers: { range: 'bytes=0-2' } }), audio)
    assert.equal(response.status, fallback ? 206 : 302)
    if (fallback) assert.equal(await response.text(), 'abc')
    else assert.equal(response.headers.get('location'), 'https://cdn.example/music.mp3')
    const report = async (endpoint: string, seconds: number) => {
      const path = '/Sessions/Playing/' + endpoint
      const req = localEmbyRequestForAccount(account, 'http://local' + path, {
        method: 'POST', body: JSON.stringify({ ItemId: item, PlaySessionId: session, PositionTicks: seconds * 10000000 }),
      })
      assert.equal((await dispatchPlayerRequest(req, path)).status, 204)
    }
    await report('Progress', 30)
    assert.equal(plays(), before)
    assert.equal(jobs('history.report'), before)
    assert.equal(jobs('archive.track'), 0)
    await report('Progress', 31)
    await report('Stopped', 0)
    await report('Stopped', 45)
    assert.equal(plays(), before + 1)
    assert.equal(jobs('history.report'), before + 1)
    assert.equal(jobs('archive.track'), fallback ? 0 : 1)
  }
})
