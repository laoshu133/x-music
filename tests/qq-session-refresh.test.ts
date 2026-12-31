import { reactivateOnLogin } from '@/lib/core/qq-authorization'
import assert from 'node:assert/strict'
import test from 'node:test'
import { db } from '@/lib/db'
import { getAccountByQQ, summarizeAccount, type AccountRecord } from '@/lib/db/accounts'
import { clearQQLoginCookie, getStoredQQLoginState, saveQQLoginCookie } from '@/lib/db/qq-session'
import { buildQQLoginState, parseQQAccessTokenExpiresAt, parseQQMusickeyCreatedAt, replaceQQCookieValues } from '@/lib/qq/account'
import { getAccountQQAuthorizationRefreshDecision, refreshAccountQQAuthorization, refreshAccountQQAuthorizationIfNeeded } from '@/lib/qq/auth-refresh'
import { requireActiveQQAccount } from '@/lib/qq/auth-state'
import { QQMusicError, qqMusicErrorResponse } from '@/lib/qq/http'
import { getQQUserProfile } from '@/lib/qq/user'
import { refreshQQMusickey } from '@/lib/qq/session-refresh'

const originalFetch = globalThis.fetch

test.afterEach(() => {
  globalThis.fetch = originalFetch
  delete process.env.QQ_MUSIC_COOKIE
  clearQQLoginCookie()
})

test('replaceQQCookieValues updates musickey cookies without dropping existing values', () => {
  const cookie = replaceQQCookieValues('uin=o123456; qqmusic_key=old; foo=bar', {
    qqmusic_key: 'new-key',
    qm_keyst: 'new-key',
    psrf_musickey_createtime: '1782666210',
  })

  assert.equal(cookie, 'uin=o123456; qqmusic_key=new-key; foo=bar; qm_keyst=new-key; psrf_musickey_createtime=1782666210')
})

test('QQ login state exposes access token expiration from cookie', () => {
  const expiresAt = parseQQAccessTokenExpiresAt('uin=o123456; qm_keyst=key; psrf_access_token_expiresAt=1787850210')
  const state = buildQQLoginState('uin=o123456; qm_keyst=key; psrf_access_token_expiresAt=1787850210', 'request')

  assert.equal(expiresAt, '2026-08-27T17:03:30.000Z')
  assert.equal(state.accessTokenExpiresAt, expiresAt)
})

test('QQ login state exposes musickey creation time from cookie', () => {
  assert.equal(
    parseQQMusickeyCreatedAt('uin=o123456; qm_keyst=key; psrf_musickey_createtime=1782666210'),
    '2026-06-28T17:03:30.000Z',
  )
})

test('account summary exposes persisted QQ authorization timing', () => {
  saveQQLoginCookie([
    'uin=o123456',
    'qm_keyst=key',
    'psrf_access_token_expiresAt=1787850210',
    'psrf_musickey_createtime=1782666210',
  ].join('; '))
  const account = getAccountByQQ('123456')
  assert.ok(account)

  const summary = summarizeAccount(account)
  assert.equal(summary.qq.accessTokenExpiresAt, '2026-08-27T17:03:30.000Z')
  assert.equal(summary.qq.musickeyCreatedAt, '2026-06-28T17:03:30.000Z')
})

test('refreshQQMusickey exchanges current musickey for a new one', async () => {
  const requests: Array<{ url: string; body: any; headers: Headers }> = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init)
    requests.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      headers: request.headers,
    })
    return Response.json({
      code: 0,
      QQRefreshKey: {
        code: 0,
        data: {
          musickey: 'next-key',
          access_token: 'access-next',
          refresh_token: 'refresh-next',
          openid: 'openid-next',
          expired_at: 1790000000,
          musickeyCreateTime: 1780000000,
        },
      },
    })
  }) as typeof fetch

  const result = await refreshQQMusickey({
    cookie: modernCookie('123456'),
  })

  assert.equal(result.uin, '123456')
  assert.equal(result.musickey, 'next-key')
  assert.equal(result.changed, true)
  assert.match(result.cookie, /qm_keyst=next-key/)
  assert.match(result.cookie, /qqmusic_key=next-key/)
  assert.match(result.cookie, /psrf_qqaccess_token=access-next/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
  assert.equal(requests[0].body.QQRefreshKey.param.expired_in, 0)
  assert.match(requests[0].headers.get('cookie') ?? '', /qm_keyst=old-key/)
  assert.deepEqual(
    {
      access_token: requests[0].body.QQRefreshKey.param.access_token,
      musicid: requests[0].body.QQRefreshKey.param.musicid,
      openid: requests[0].body.QQRefreshKey.param.openid,
      refresh_token: requests[0].body.QQRefreshKey.param.refresh_token,
    },
    {
      access_token: 'access-123456',
      musicid: 123456,
      openid: 'openid-123456',
      refresh_token: 'refresh-123456',
    },
  )
  assert.equal(requests[0].body.QQRefreshKey.param.musickey, 'old-key')
})

test('refreshQQMusickey accepts QQ no-refresh-needed responses without replacing the musickey', async () => {
  globalThis.fetch = (async () => Response.json({
    code: 0,
    QQRefreshKey: {
      code: 1000,
      data: {
        access_token: 'access-next',
        refresh_token: 'refresh-next',
        musickey: '',
        musicid: 123456,
        needRefreshKeyIn: 0,
      },
    },
  })) as typeof fetch

  const result = await refreshQQMusickey({ cookie: modernCookie('123456') })

  assert.equal(result.noRefreshNeeded, true)
  assert.equal(result.keyRefreshed, false)
  assert.equal(result.tokenRefreshed, true)
  assert.match(result.cookie, /qm_keyst=old-key/)
  assert.match(result.cookie, /psrf_qqaccess_token=access-next/)
})

test('refreshQQMusickey accepts musicid=0 as an omitted account id', async () => {
  globalThis.fetch = (async () => Response.json({
    code: 0,
    QQRefreshKey: {
      code: 1000,
      data: {
        access_token: 'access-next',
        refresh_token: 'refresh-next',
        musicid: 0,
        needRefreshKeyIn: 0,
      },
    },
  })) as typeof fetch

  const result = await refreshQQMusickey({ cookie: modernCookie('123456') })

  assert.equal(result.noRefreshNeeded, true)
  assert.equal(result.keyRefreshed, false)
  assert.equal(result.tokenRefreshed, true)
})

test('refreshQQMusickey rejects an ambiguous success response without session data', async () => {
  globalThis.fetch = (async () => Response.json({
    code: 0,
    QQRefreshKey: {
      code: 1000,
      data: {},
    },
  })) as typeof fetch

  await assert.rejects(
    () => refreshQQMusickey({ cookie: modernCookie('123456') }),
    (error: unknown) => error instanceof QQMusicError && error.status === 502,
  )
})

test('refreshQQMusickey sends expiry as remaining seconds and stores absolute expiry', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expiresAt = nowSeconds + 90 * 24 * 60 * 60
  let body: any
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body))
    return Response.json({
      code: 0,
      QQRefreshKey: {
        code: 0,
        data: {
          musickey: 'next-key',
          access_token: 'access-next',
          refresh_token: 'refresh-next',
          expired_at: 3600,
        },
      },
    })
  }) as typeof fetch

  const result = await refreshQQMusickey({
    cookie: `${modernCookie('123456')}; psrf_access_token_expiresAt=${expiresAt}`,
  })
  const sentExpiredIn = body.QQRefreshKey.param.expired_in
  const storedExpiry = parseQQAccessTokenExpiresAt(result.cookie)

  assert.ok(sentExpiredIn >= 89 * 24 * 60 * 60 && sentExpiredIn <= 90 * 24 * 60 * 60)
  assert.ok(storedExpiry)
  const storedExpirySeconds = Math.floor(Date.parse(storedExpiry) / 1000)
  assert.ok(storedExpirySeconds >= nowSeconds + 3599 && storedExpirySeconds <= nowSeconds + 3601)
})

test('refreshQQMusickey requires modern refresh credentials', async () => {
  let called = false
  globalThis.fetch = (async () => {
    called = true
    return Response.json({ code: 0 })
  }) as typeof fetch

  await assert.rejects(
    () => refreshQQMusickey({ cookie: 'uin=o123456; qm_keyst=old-key; qqmusic_key=old-key' }),
    /refresh credentials are incomplete/,
  )
  assert.equal(called, false)
})

test('refreshQQMusickey rejects incomplete cookies before remote request', async () => {
  let called = false
  globalThis.fetch = (async () => {
    called = true
    return Response.json({ code: 0 })
  }) as typeof fetch

  await assert.rejects(
    () => refreshQQMusickey({ cookie: 'uin=o123456; euin=encrypted-uin' }),
    /login cookie is incomplete/,
  )
  assert.equal(called, false)
})

function modernCookie(uin: string, key = 'old-key') {
  return [
    `uin=o${uin}`,
    `qm_keyst=${key}`,
    `qqmusic_key=${key}`,
    'euin=encrypted-uin',
    `psrf_qqaccess_token=access-${uin}`,
    `psrf_qqrefresh_token=refresh-${uin}`,
    `psrf_qqopenid=openid-${uin}`,
    'psrf_qqunionid=unionid-test',
    'tmeLoginType=2',
  ].join('; ')
}

function refreshResponse(musickey: string, overrides: Record<string, unknown> = {}) {
  return Response.json({
    code: 0,
    QQRefreshKey: {
      code: 0,
      data: {
        musickey,
        access_token: `access-${musickey}`,
        refresh_token: `refresh-${musickey}`,
        expired_at: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60,
        ...overrides,
      },
    },
  })
}

test('refreshAccountQQAuthorizationIfNeeded refreshes near-expiring account cookies', async () => {
  const expiresSoon = Math.floor((Date.now() + 60 * 60 * 1000) / 1000)
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123457')
  saveQQLoginCookie(`${modernCookie('123457')}; psrf_access_token_expiresAt=${expiresSoon}`)
  const account = getAccountByQQ('123457')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async (url: string | URL | Request) => {
    assert.equal(String(url), 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    refreshRequests += 1
    return refreshResponse('next-key')
  }) as typeof fetch

  try {
    const result = await refreshAccountQQAuthorizationIfNeeded(account, {
      refreshWindowMs: 7 * 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })

    assert.equal(result.attempted, true)
    assert.equal(result.refreshed, true)
    assert.equal(result.account.qqmusicKey, 'next-key')
    assert.match(result.account.qqCookie, /psrf_qqaccess_token=access-next-key/)
    assert.equal(refreshRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123457')
  }
})

test('refreshAccountQQAuthorizationIfNeeded refreshes stale sessions even when access token expires later', async () => {
  const expiresLater = Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000)
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123468')
  saveQQLoginCookie(`${modernCookie('123468')}; psrf_access_token_expiresAt=${expiresLater}`)
  db.prepare(`
    UPDATE accounts
    SET
      last_login_at = datetime('now', '-3 days'),
      updated_at = datetime('now', '-3 days')
    WHERE qq_uin = ?
  `).run('123468')
  const account = getAccountByQQ('123468')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async () => {
    refreshRequests += 1
    return refreshResponse('far-expiry-next-key')
  }) as typeof fetch

  try {
    const result = await refreshAccountQQAuthorizationIfNeeded(account, {
      refreshWindowMs: 7 * 24 * 60 * 60 * 1000,
      maxAgeMs: 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })

    assert.equal(result.attempted, true)
    assert.equal(result.refreshed, true)
    assert.equal(result.account.qqmusicKey, 'far-expiry-next-key')
    assert.equal(refreshRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123468')
  }
})

test('refreshAccountQQAuthorizationIfNeeded refreshes aged account cookies without token expiry', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123463')
  saveQQLoginCookie(modernCookie('123463'))
  db.prepare(`
    UPDATE accounts
    SET
      last_login_at = datetime('now', '-3 days'),
      updated_at = datetime('now', '-3 days')
    WHERE qq_uin = ?
  `).run('123463')
  const account = getAccountByQQ('123463')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async (url: string | URL | Request) => {
    assert.equal(String(url), 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    refreshRequests += 1
    return refreshResponse('aged-next-key')
  }) as typeof fetch

  try {
    const decision = getAccountQQAuthorizationRefreshDecision(account, {
      maxAgeMs: 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })
    assert.equal(decision.shouldRefresh, true)
    assert.equal(decision.reason, 'session-age')
    assert.equal(decision.ageBasis, 'last-login-at')

    const result = await refreshAccountQQAuthorizationIfNeeded(account, {
      maxAgeMs: 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })

    assert.equal(result.attempted, true)
    assert.equal(result.refreshed, true)
    assert.equal(result.account.qqmusicKey, 'aged-next-key')
    assert.equal(refreshRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123463')
  }
})

test('refreshAccountQQAuthorizationIfNeeded skips fresh account cookies without token expiry', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123464')
  saveQQLoginCookie('uin=o123464; qm_keyst=old-key; qqmusic_key=old-key')
  const account = getAccountByQQ('123464')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async () => {
    refreshRequests += 1
    return Response.json({ code: 0 })
  }) as typeof fetch

  try {
    const decision = getAccountQQAuthorizationRefreshDecision(account, {
      maxAgeMs: 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })
    assert.equal(decision.shouldRefresh, false)
    assert.equal(decision.reason, 'fresh-session')

    const result = await refreshAccountQQAuthorizationIfNeeded(account, {
      maxAgeMs: 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })

    assert.equal(result.attempted, false)
    assert.equal(result.account.qqmusicKey, 'old-key')
    assert.equal(refreshRequests, 0)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123464')
  }
})

test('getQQUserProfile accepts QQ homepage success code 1000', async () => {
  let profileRequests = 0
  globalThis.fetch = (async () => {
    profileRequests += 1
    return Response.json({
      code: 1000,
      subcode: 1000,
      data: {
        creator: {
          nick: 'Code 1000 User',
        },
      },
    })
  }) as typeof fetch

  const profile = await getQQUserProfile({
    uin: '123465',
    cookie: 'uin=o123465; qm_keyst=key',
  })

  assert.deepEqual(profile, {
    uin: '123465',
    nickname: 'Code 1000 User',
  })
  assert.equal(profileRequests, 1)
})

test('getQQUserProfile tolerates empty QQ homepage data', async () => {
  globalThis.fetch = (async () => Response.json({
    code: 1000,
    subcode: 1000,
    msg: '',
    data: {},
  })) as typeof fetch

  const profile = await getQQUserProfile({
    uin: '123469',
    cookie: 'uin=o123469; qm_keyst=key',
  })

  assert.deepEqual(profile, { uin: '123469', nickname: undefined })
})

test('requireActiveQQAccount does not call QQ homepage for active fresh accounts', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123466')
  saveQQLoginCookie('uin=o123466; qm_keyst=old-key; qqmusic_key=old-key')
  const account = getAccountByQQ('123466')
  assert.ok(account)

  let remoteRequests = 0
  globalThis.fetch = (async () => {
    remoteRequests += 1
    throw new Error('unexpected remote request')
  }) as typeof fetch

  try {
    const result = await requireActiveQQAccount(account)
    assert.equal(result?.qqUin, '123466')
    assert.equal(getAccountByQQ('123466')?.qqAuthState, 'active')
    assert.equal(remoteRequests, 0)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123466')
  }
})

test('requireActiveQQAccount preserves valid authorization on an unknown renewal code', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123470')
  saveQQLoginCookie(`${modernCookie('123470')}; psrf_access_token_expiresAt=${Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000)}`)
  db.prepare(`
    UPDATE accounts
    SET last_login_at = datetime('now', '-3 days'), updated_at = datetime('now', '-3 days')
    WHERE qq_uin = ?
  `).run('123470')
  const account = getAccountByQQ('123470')
  assert.ok(account)

  globalThis.fetch = (async () => Response.json({
    code: 0,
    QQRefreshKey: { code: 20279, data: {} },
  })) as typeof fetch

  try {
    assert.equal((await requireActiveQQAccount(account))?.qqAuthState, 'active')
    assert.equal(getAccountByQQ('123470')?.qqRenewalFailed, true)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123470')
  }
})

test('requireActiveQQAccount blocks frozen accounts until explicit login', async () => {
  const expiresLater = Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000)
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123467')
  saveQQLoginCookie(`${modernCookie('123467')}; psrf_access_token_expiresAt=${expiresLater}`)
  db.prepare(`
    UPDATE accounts
    SET
      qq_auth_state = 'expired',
      qq_auth_checked_at = CURRENT_TIMESTAMP,
      qq_auth_error = 'QQ user playlists request was rejected'
    WHERE qq_uin = ?
  `).run('123467')
  const account = getAccountByQQ('123467')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async () => {
    refreshRequests += 1
    return refreshResponse('recovered-key')
  }) as typeof fetch

  try {
    await assert.rejects(requireActiveQQAccount(account))
    assert.equal(refreshRequests, 0)
    await reactivateOnLogin(account.userId)
    assert.equal(getAccountByQQ('123467')?.qqAuthState, 'active')
    assert.equal(getAccountByQQ('123467')?.qqmusicKey, 'recovered-key')
    assert.equal(refreshRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123467')
  }
})

test('refreshAccountQQAuthorization refreshes the selected account without replacing another stored session', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin IN (?, ?)').run('123460', '123461')
  const currentCookie = modernCookie('123460', 'old-current')
  saveQQLoginCookie(currentCookie)
  const currentAccount = getAccountByQQ('123460')
  assert.ok(currentAccount)
  saveQQLoginCookie('uin=o123461; qm_keyst=stored-other; qqmusic_key=stored-other')
  assert.equal(getStoredQQLoginState()?.uin, '123461')

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init)
    assert.equal(request.headers.get('cookie'), currentCookie)
    return refreshResponse('next-current')
  }) as typeof fetch

  try {
    const result = await refreshAccountQQAuthorization(currentAccount)

    assert.equal(result.account.qqUin, '123460')
    assert.equal(result.account.qqmusicKey, 'next-current')
    assert.match(getAccountByQQ('123460')?.qqCookie ?? '', /qm_keyst=next-current/)
    assert.match(getAccountByQQ('123461')?.qqCookie ?? '', /qm_keyst=stored-other/)
    assert.equal(getStoredQQLoginState()?.uin, '123461')
    assert.match(getStoredQQLoginState()?.cookie ?? '', /qm_keyst=stored-other/)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin IN (?, ?)').run('123460', '123461')
  }
})

test('refreshAccountQQAuthorization rejects mismatched account cookies before saving', async () => {
  const account = {
    qqUin: '999999',
    qqCookie: modernCookie('123462'),
    qqAuthState: 'active',
  } as AccountRecord

  globalThis.fetch = (async () => refreshResponse('next-key')) as typeof fetch

  await assert.rejects(
    () => refreshAccountQQAuthorization(account),
    /different account/,
  )
  assert.equal(getAccountByQQ('123462'), undefined)
})

test('refreshAccountQQAuthorizationIfNeeded skips accounts outside refresh window', async () => {
  const expiresLater = Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000)
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123458')
  saveQQLoginCookie(`uin=o123458; qm_keyst=old-key; qqmusic_key=old-key; psrf_access_token_expiresAt=${expiresLater}`)
  const account = getAccountByQQ('123458')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async () => {
    refreshRequests += 1
    return Response.json({ code: 0 })
  }) as typeof fetch

  try {
    const result = await refreshAccountQQAuthorizationIfNeeded(account, {
      refreshWindowMs: 7 * 24 * 60 * 60 * 1000,
      minIntervalMs: 0,
    })

    assert.equal(result.attempted, false)
    assert.equal(result.account.qqmusicKey, 'old-key')
    assert.equal(refreshRequests, 0)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123458')
  }
})

test('requireActiveQQAccount force refreshes without calling QQ homepage', async () => {
  db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123459')
  saveQQLoginCookie(modernCookie('123459'))
  const account = getAccountByQQ('123459')
  assert.ok(account)

  let refreshRequests = 0
  globalThis.fetch = (async (url: string | URL | Request) => {
    const requestUrl = String(url)
    if (requestUrl === 'https://u.y.qq.com/cgi-bin/musicu.fcg') {
      refreshRequests += 1
      return refreshResponse('retry-key')
    }

    throw new Error(`unexpected QQ homepage request: ${requestUrl}`)
  }) as typeof fetch

  try {
    const result = await requireActiveQQAccount(account, { force: true })

    assert.equal(result?.qqmusicKey, 'retry-key')
    assert.equal(getAccountByQQ('123459')?.qqAuthState, 'active')
    assert.equal(refreshRequests, 1)
  } finally {
    db.prepare('DELETE FROM accounts WHERE qq_uin = ?').run('123459')
  }
})

test('qqMusicErrorResponse hides backend details for server errors', async () => {
  const originalLogging = process.env.X_MUSIC_REQUEST_LOGS
  const originalConsoleError = console.error
  const logs: string[] = []
  process.env.X_MUSIC_REQUEST_LOGS = 'true'
  console.error = (message?: unknown) => logs.push(String(message))
  try {
    const response = qqMusicErrorResponse(new QQMusicError('private upstream diagnostic', 502, {
      code: 1001,
      body: 'sensitive response body',
    }))
    const payload = await response.json()

    assert.equal(response.status, 502)
    assert.deepEqual(payload, {
      error: '系统出错，请稍后重试。',
      code: 'SYSTEM_ERROR',
      actionable: '系统暂时无法完成请求，后台已记录错误。',
    })
    assert.equal(logs.length, 1)
    assert.match(logs[0], /"event":"qq_music_error_response"/)
    assert.match(logs[0], /"error":"private upstream diagnostic"/)
    assert.doesNotMatch(logs[0], /sensitive response body/)
  } finally {
    console.error = originalConsoleError
    if (originalLogging === undefined) delete process.env.X_MUSIC_REQUEST_LOGS
    else process.env.X_MUSIC_REQUEST_LOGS = originalLogging
  }
})

test('expired timestamps block both protocols, account and health agree, only actual renewal reopens access', async () => {
  const { dispatchPlayerRequest } = await import('@/lib/protocols/registry')
  const { createLocalAccessToken } = await import('@/lib/core/tokens')
  const { GET: health } = await import('@/app/api/health/route')
  const { GET: summary } = await import('@/app/api/account/route')
  const past = Math.floor(Date.now()/1000) - 86400
  saveQQLoginCookie(modernCookie('123491') + '; psrf_access_token_expiresAt=' + past)
  const account = getAccountByQQ('123491')!
  const headers = { 'X-Emby-Token': createLocalAccessToken(account) }
  const ping = async () => (await (await dispatchPlayerRequest(new Request('http://local/rest/ping.view?' +
    new URLSearchParams({ u: account.username, p: account.embyPassword, f: 'json', c: 'test' })))).json())['subsonic-response']
  const endpoint = () => dispatchPlayerRequest(new Request('http://local/System/Endpoint', { headers }))
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    requests++
    assert.equal(JSON.parse(String(init?.body)).QQRefreshKey.param.forceRefreshToken, 1)
    return Response.json({ code: 0, QQRefreshKey: { code: 1000, data: {
      musicid: 0, access_token: 'rotated', needRefreshKeyIn: 0, keyExpiresIn: 0,
    } } })
  }
  assert.equal((await (await summary()).json()).qq.authorized, false)
  assert.equal((await (await health()).json()).account.qqAuthState, 'expired')
  assert.equal((await endpoint()).status, 428)
  assert.equal((await ping()).error.code, 50)
  assert.equal(requests, 0)
  await reactivateOnLogin(account.userId)
  assert.equal(getAccountByQQ('123491')?.qqAuthState, 'expired')
  assert.equal(requests, 1)
  globalThis.fetch = async () => refreshResponse('still-old', { expired_at: past })
  await reactivateOnLogin(account.userId)
  assert.equal(getAccountByQQ('123491')?.qqAuthState, 'expired')
  assert.equal(getAccountByQQ('123491')?.qqmusicKey, 'old-key')
  globalThis.fetch = async () => { requests++; return refreshResponse('renewed') }
  await Promise.all([reactivateOnLogin(account.userId), reactivateOnLogin(account.userId)])
  assert.equal(requests, 2)
  assert.equal((await (await summary()).json()).qq.authorized, true)
  assert.equal((await (await health()).json()).account.qqAuthState, 'active')
  assert.equal((await endpoint()).status, 200)
  assert.equal((await ping()).status, 'ok')
})

test('old renewal cannot overwrite a new QR login on the same account', async () => {
  saveQQLoginCookie(modernCookie('123492'))
  const account = getAccountByQQ('123492')!
  globalThis.fetch = async () => {
    saveQQLoginCookie(modernCookie('123492', 'rebound'))
    return refreshResponse('outdated')
  }
  await assert.rejects(refreshAccountQQAuthorization(account), /changed during refresh/)
  assert.equal(getAccountByQQ('123492')?.qqmusicKey, 'rebound')
})
