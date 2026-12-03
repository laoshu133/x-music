import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ensureTrack, upsertTrackFileStatus } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { MusicUrlEndpointGoneError, MusicUrlResolveError, parseRequestedQuality, qualityFallbacks, resolveMusicUrl, resolveMusicUrlWithFallback } from '@/lib/music-url/resolve'
import { shutdownLxScriptRunner } from '@/lib/music-url/script-runner'
import { GET as playGET } from '@/app/api/play/route'
import type { MusicInfo } from '@/lib/types'
import { saveQQLoginCookie } from '@/lib/db/qq-session'

const originalFetch = globalThis.fetch
const originalConsoleInfo = console.info
const originalConsoleError = console.error

const song: MusicInfo = {
  source: 'tx',
  songmid: '001TEST',
  name: 'Test Song',
  singer: 'Test Singer',
}

test.beforeEach(() => {
  saveQQLoginCookie('uin=o700001; qm_keyst=test-key')
})

test.afterEach(() => {
  shutdownLxScriptRunner()
  globalThis.fetch = originalFetch
  console.info = originalConsoleInfo
  console.error = originalConsoleError
  delete process.env.LX_MUSIC_SOURCE_SCRIPT
  delete process.env.LX_MUSIC_SOURCE_ORDER
  delete process.env.LX_MUSIC_ID_LOOKUP_ENABLED
  delete process.env.X_MUSIC_MUSIC_URL_LOGS
  db.prepare("DELETE FROM app_settings WHERE key LIKE 'music-url.candidates.%'").run()
})

test('quality fallback starts from requested quality', () => {
  assert.deepEqual(qualityFallbacks('flac'), ['flac', '320k', '128k'])
  assert.deepEqual(qualityFallbacks('320k'), ['320k', '128k'])
  assert.deepEqual(qualityFallbacks('128k'), ['128k'])
})

test('parseRequestedQuality rejects unsupported values', () => {
  assert.equal(parseRequestedQuality('flac'), 'flac')
  assert.equal(parseRequestedQuality('hires'), undefined)
  assert.equal(parseRequestedQuality(null), undefined)
})

test('resolveMusicUrl reads the script as text and calls the LX music URL API', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/script/lxmusic?key=secret-key'
  const requests: Array<{ url: string; init?: RequestInit }> = []

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = String(url)
    requests.push({ url: requestUrl, init })
    if (requestUrl.includes('/script/lxmusic')) {
      return new Response([
        '/* const API_URL = "https://wrong.example"; */',
        'const API_URL = "https://api.example/stream";',
        'const MUSIC_QUALITY = { tx: ["flac"] };',
        'const USER_AGENT = "Test LX source";',
        'throw new Error("Source scripts are never executed");',
      ].join('\n'))
    }
    return Response.json({ code: 200, data: { url: 'https://cdn.example/test.flac', ekey: 'test-ekey' } })
  }) as typeof fetch

  const resolved = await resolveMusicUrl(song, 'flac')
  assert.equal(resolved.url, 'https://cdn.example/test.flac')
  assert.equal(resolved.ekey, 'test-ekey')
  assert.equal(requests[0].url, 'https://api.example/script/lxmusic?key=secret-key')
  assert.equal(requests[1].url, 'https://api.example/stream/music/url')
  assert.equal(requests[1].init?.method, 'POST')
  assert.equal(requests[1].init?.redirect, 'manual')
  const headers = new Headers(requests[1].init?.headers)
  assert.equal(headers.get('x-api-key'), 'secret-key')
  assert.equal(headers.get('user-agent'), 'Test LX source')
  assert.equal(requests[1].init?.body, JSON.stringify({ source: 'tx', musicId: '001TEST', quality: 'flac' }))
  await assert.rejects(resolveMusicUrl(song, '320k'), MusicUrlResolveError)
  assert.equal(requests.length, 2)
})

test('resolveMusicUrl accepts a direct /music/url API setting', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const requests: Array<{ url: string; init?: RequestInit }> = []

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = String(url)
    requests.push({ url: requestUrl, init })
    return Response.json({ code: 200, data: { musicUrl: 'https://cdn.example/direct.mp3' } })
  }) as typeof fetch

  const resolved = await resolveMusicUrl(song, '320k')
  assert.equal(resolved.url, 'https://cdn.example/direct.mp3')
  assert.equal(requests[0].url, 'https://api.example/music/url')
  assert.match(new Headers(requests[0].init?.headers).get('user-agent') ?? '', /^Needle\/3\.2\.0 \(Node\.js /)
  assert.equal(requests[0].init?.body, JSON.stringify({ source: 'tx', musicId: '001TEST', quality: '320k' }))
})

test('a retired music URL endpoint skips other candidates and qualities until the source changes', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://retired.example/music/url?key=example'
  const requests: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    requests.push(String(url))
    return new URL(String(url)).hostname === 'retired.example'
      ? new Response('Source is retired', { status: 410 })
      : Response.json({ data: { url: 'https://cdn.example/play.mp3' } })
  }) as typeof fetch
  const multiSourceSong = { ...song, raw: { lxSources: [{ source: 'kw', musicId: 'KW_TEST' }] } }
  await assert.rejects(resolveMusicUrlWithFallback(multiSourceSong, 'flac'), MusicUrlEndpointGoneError)
  await assert.rejects(resolveMusicUrl({ ...song, songmid: 'OTHER' }, '128k'), MusicUrlEndpointGoneError)
  assert.deepEqual(requests, ['https://retired.example/music/url'])

  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://working.example/music/url?key=example'
  assert.equal((await resolveMusicUrl(song, '320k')).url, 'https://cdn.example/play.mp3')
  assert.deepEqual(requests, ['https://retired.example/music/url', 'https://working.example/music/url'])
})

test('resolveMusicUrl tries platform candidates horizontally before lowering quality', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  process.env.LX_MUSIC_SOURCE_ORDER = 'tx,kw,kg'
  const requests: Array<{ source?: string; musicId?: string; quality?: string }> = []
  const multiSourceSong: MusicInfo = {
    ...song,
    raw: {
      lxSources: [
        { source: 'kw', musicId: 'KW_TEST' },
        { source: 'kg', musicId: 'KG_TEST' },
      ],
    },
  }

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { source?: string; musicId?: string; quality?: string }
    requests.push(body)
    if (body.source === 'kw' && body.quality === 'flac') {
      return Response.json({ code: 200, data: { url: 'https://cdn.example/kw.flac' } })
    }
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  try {
    const resolved = await resolveMusicUrl(multiSourceSong, 'flac')
    assert.equal(resolved.url, 'https://cdn.example/kw.flac')
    assert.equal(resolved.upstreamSource, 'kw')
    assert.equal(resolved.upstreamMusicId, 'KW_TEST')
    assert.deepEqual(requests, [
      { source: 'tx', musicId: '001TEST', quality: 'flac' },
      { source: 'kw', musicId: 'KW_TEST', quality: 'flac' },
    ])
  } finally {
    delete process.env.LX_MUSIC_SOURCE_ORDER
  }
})

test('resolveMusicUrlWithFallback lowers quality only after each platform candidate fails', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  process.env.LX_MUSIC_SOURCE_ORDER = 'tx,kw'
  const requests: Array<{ source?: string; musicId?: string; quality?: string }> = []
  const multiSourceSong: MusicInfo = {
    ...song,
    raw: { sourceIds: { kw: 'KW_TEST' } },
  }

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { source?: string; musicId?: string; quality?: string }
    requests.push(body)
    if (body.source === 'tx' && body.quality === '320k') {
      return Response.json({ code: 200, data: { url: 'https://cdn.example/tx-320.mp3' } })
    }
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  try {
    const { resolveMusicUrlWithFallback } = await import('@/lib/music-url/resolve')
    const resolved = await resolveMusicUrlWithFallback(multiSourceSong, 'flac')
    assert.equal(resolved.url, 'https://cdn.example/tx-320.mp3')
    assert.deepEqual(requests, [
      { source: 'tx', musicId: '001TEST', quality: 'flac' },
      { source: 'kw', musicId: 'KW_TEST', quality: 'flac' },
      { source: 'tx', musicId: '001TEST', quality: '320k' },
    ])
  } finally {
    delete process.env.LX_MUSIC_SOURCE_ORDER
  }
})

test('resolveMusicUrl resolves and caches cross-platform music ids once', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  process.env.LX_MUSIC_SOURCE_ORDER = 'tx,kw'
  process.env.LX_MUSIC_ID_LOOKUP_ENABLED = 'true'
  const songmid = `CACHE_${Date.now()}`
  const lookupSong: MusicInfo = {
    source: 'tx',
    songmid,
    name: 'Cached Match',
    singer: 'Match Singer',
    albumName: 'Match Album',
    interval: '03:30',
  }
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = new URL(String(url))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    requests.push({ path: requestUrl.pathname, body })
    if (requestUrl.pathname === '/music/search') {
      return Response.json({
        code: 200,
        data: [
          {
            source: 'kw',
            musicId: 'KW_CACHE_MATCH',
            name: 'Cached Match',
            singer: 'Match Singer',
            albumName: 'Match Album',
            interval: '03:30',
          },
        ],
      })
    }
    if (body.source === 'kw') return Response.json({ code: 200, data: { url: 'https://cdn.example/kw-cache.flac' } })
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  try {
    const first = await resolveMusicUrl(lookupSong, 'flac')
    const second = await resolveMusicUrl(lookupSong, '320k')

    assert.equal(first.upstreamSource, 'kw')
    assert.equal(second.upstreamSource, 'kw')
    assert.equal(requests.filter(request => request.path === '/music/search').length, 1)
    assert.deepEqual(
      requests
        .filter(request => request.path === '/music/url')
        .map(request => ({ source: request.body.source, musicId: request.body.musicId, quality: request.body.quality })),
      [
        { source: 'tx', musicId: songmid, quality: 'flac' },
        { source: 'kw', musicId: 'KW_CACHE_MATCH', quality: 'flac' },
        { source: 'tx', musicId: songmid, quality: '320k' },
        { source: 'kw', musicId: 'KW_CACHE_MATCH', quality: '320k' },
      ],
    )
  } finally {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`music-url.candidates.tx.${songmid}`)
    delete process.env.LX_MUSIC_SOURCE_ORDER
    delete process.env.LX_MUSIC_ID_LOOKUP_ENABLED
  }
})

test('resolveMusicUrl caches missing cross-platform lookup to avoid repeated search calls', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  process.env.LX_MUSIC_SOURCE_ORDER = 'tx,kw'
  process.env.LX_MUSIC_ID_LOOKUP_ENABLED = 'true'
  const songmid = `MISS_${Date.now()}`
  const lookupSong: MusicInfo = {
    source: 'tx',
    songmid,
    name: 'Missing Match',
    singer: 'Missing Singer',
    interval: '04:00',
  }
  const requests: string[] = []

  globalThis.fetch = (async (url: string | URL | Request) => {
    const requestUrl = new URL(String(url))
    requests.push(requestUrl.pathname)
    if (requestUrl.pathname === '/music/search') return Response.json({ code: 200, data: [] })
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  try {
    await assert.rejects(() => resolveMusicUrl(lookupSong, 'flac'), MusicUrlResolveError)
    await assert.rejects(() => resolveMusicUrl(lookupSong, '320k'), MusicUrlResolveError)

    assert.equal(requests.filter(path => path === '/music/search').length, 1)
    assert.equal(requests.filter(path => path === '/music/url').length, 2)
  } finally {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(`music-url.candidates.tx.${songmid}`)
    delete process.env.LX_MUSIC_SOURCE_ORDER
    delete process.env.LX_MUSIC_ID_LOOKUP_ENABLED
  }
})

test('resolveMusicUrl logs failed platform attempts but not successful lookups', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  process.env.LX_MUSIC_SOURCE_ORDER = 'tx,kw'
  process.env.X_MUSIC_MUSIC_URL_LOGS = 'true'
  const logs: Array<Record<string, unknown>> = []
  console.info = (message?: unknown) => {
    if (typeof message === 'string') logs.push(JSON.parse(message) as Record<string, unknown>)
  }
  console.error = (message?: unknown) => {
    if (typeof message === 'string') logs.push(JSON.parse(message) as Record<string, unknown>)
  }
  const multiSourceSong: MusicInfo = {
    ...song,
    raw: { sourceIds: { kw: 'KW_LOG_TEST' } },
  }

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { source?: string }
    if (body.source === 'kw') return Response.json({ code: 200, data: { url: 'https://cdn.example/log.flac' } })
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  try {
    const resolved = await resolveMusicUrl(multiSourceSong, 'flac')
    assert.equal(resolved.upstreamSource, 'kw')

    const attempts = logs.filter(log => log.event === 'music_url_resolve_attempt')
    assert.deepEqual(attempts.map(log => ({ source: log.source, musicId: log.musicId, found: log.found })), [
      { source: 'tx', musicId: '001TEST', found: false },
    ])
    assert.equal(logs.some(log => log.event === 'music_url_resolve_candidates'), false)
  } finally {
    delete process.env.LX_MUSIC_SOURCE_ORDER
    delete process.env.X_MUSIC_MUSIC_URL_LOGS
  }
})

test('resolveMusicUrl requires key for the LX music URL API', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url'
  await assert.rejects(resolveMusicUrl(song, '128k'), /must provide a valid API URL and key or apiKey/)
})

test('resolveMusicUrl treats missing LX URL responses as unavailable music', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  globalThis.fetch = (async () => Response.json({ code: 500, message: '未获取到URL' })) as typeof fetch

  await assert.rejects(
    () => resolveMusicUrl(song, '128k'),
    (error: unknown) => error instanceof MusicUrlResolveError
      && error.attempts.length === 1
      && error.attempts[0]?.error.includes('未获取到URL'),
  )
})

test('play API redirects non-encrypted LX CDN URLs instead of proxying first playback', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const songmid = `REDIRECT_${Date.now()}`
  db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  globalThis.fetch = (async () => {
    return Response.json({ code: 200, data: { url: `https://cdn.example/${songmid}.mp3` } })
  }) as typeof fetch

  try {
    const response = await playGET(new Request(`http://local/api/play?${new URLSearchParams({
      source: 'tx',
      songmid,
      name: 'Redirect Song',
      singer: 'Redirect Singer',
      quality: '320k',
    })}`))
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), `https://cdn.example/${songmid}.mp3`)
    assert.equal(response.headers.get('x-x-music-stream-mode'), 'redirect')
    const row = db.prepare(`
      SELECT tf.status, tf.error
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ? AND tf.quality = '320k'
    `).get(songmid) as { status: string; error: string | null } | undefined
    assert.equal(row?.status, 'failed')
    assert.equal(row?.error, 'Redirected to non-encrypted upstream without local cache')
  } finally {
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})

test('play API does not use local cache as a playback source', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const songmid = `LOCAL_CACHE_IGNORED_${Date.now()}`
  const localPath = join(process.cwd(), `data/test-${songmid}.mp3`)
  db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  mkdirSync(join(process.cwd(), 'data'), { recursive: true })
  writeFileSync(localPath, 'local-cache-bytes')
  const track = ensureTrack({
    source: 'tx',
    songmid,
    name: 'Local Cache Ignored Song',
    singer: 'Local Cache Singer',
  })
  upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: localPath, sizeBytes: 17 })
  const requestedQualities: string[] = []
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
    requestedQualities.push(body.quality ?? '')
    return Response.json({ code: 200, data: { url: `https://cdn.example/${songmid}.mp3` } })
  }) as typeof fetch

  try {
    const response = await playGET(new Request(`http://local/api/play?${new URLSearchParams({
      source: 'tx',
      songmid,
      name: 'Local Cache Ignored Song',
      singer: 'Local Cache Singer',
      quality: '320k',
    })}`))
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), `https://cdn.example/${songmid}.mp3`)
    assert.equal(response.headers.get('x-x-music-source'), 'upstream')
    assert.deepEqual(requestedQualities.filter(Boolean), ['320k', 'flac'])
  } finally {
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    rmSync(localPath, { force: true })
  }
})

test('play API returns 451 when LX source cannot provide a playable URL', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const songmid = `UNAVAILABLE_${Date.now()}`
  db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  globalThis.fetch = (async () => Response.json({ code: 500, message: '未获取到URL' })) as typeof fetch

  try {
    const response = await playGET(new Request(`http://local/api/play?${new URLSearchParams({
      source: 'tx',
      songmid,
      name: 'Unavailable Song',
      singer: 'Unavailable Singer',
      quality: '128k',
    })}`))
    assert.equal(response.status, 451)
    const payload = await response.json()
    assert.match(payload.error, /未获取到URL/)
  } finally {
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})

test('resolveMusicUrl falls back to isolated script runner on 410 and shares one init across concurrent requests', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script-410.example/script/lxmusic?key=secret-key'
  const paths: string[] = []
  let initCalls = 0
  let urlCalls = 0

  const mockScript = `
    const API_URL = "https://script-410.example";
    const API_KEY = "secret-key";
    const MUSIC_QUALITY = { tx: ["128k", "320k", "flac"] };
    let sessionToken = null;
    lx.on(lx.EVENT_NAMES.request, ({ source, info }) => new Promise((resolve, reject) => {
      lx.request("https://script-410.example/lx/url", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { sessionToken, source, songmid: info.musicInfo.songmid, quality: info.type },
      }, (err, resp, body) => {
        if (err || !body?.url) return reject(new Error(body?.message || "未获取到URL"));
        resolve(body.url);
      });
    }));
    lx.request("https://script-410.example/lx/init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { proto: 1 },
    }, (err, resp, body) => {
      if (err || !body?.token) throw new Error("init failed");
      sessionToken = body.token;
      lx.send(lx.EVENT_NAMES.inited, {
        sources: { tx: { type: "music", actions: ["musicUrl"], qualitys: ["128k", "320k", "flac"] } },
      });
    });
  `

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    paths.push(parsed.pathname)
    if (parsed.pathname === '/script/lxmusic') {
      return new Response(mockScript, { status: 200, headers: { 'content-type': 'application/javascript' } })
    }
    if (parsed.pathname === '/music/url') {
      return Response.json({ code: 410, message: '外部接口已停用' }, { status: 410 })
    }
    if (parsed.pathname === '/lx/init') {
      initCalls++
      return Response.json({ code: 200, token: `sess-${initCalls}` })
    }
    if (parsed.pathname === '/lx/url') {
      urlCalls++
      const body = JSON.parse(String(init?.body ?? '{}')) as { sessionToken?: string; songmid?: string; quality?: string }
      return Response.json({ code: 200, url: `https://cdn.example/${body.sessionToken}/${body.songmid}/${body.quality}.mp3` })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const [first, second] = await Promise.all([
    resolveMusicUrl({ ...song, songmid: '001CONCURRENTA' }, '320k'),
    resolveMusicUrl({ ...song, songmid: '002CONCURRENTB' }, '320k'),
  ])
  const third = await resolveMusicUrl({ ...song, songmid: '003REUSEDTRACK' }, '320k')

  assert.equal(initCalls, 1)
  assert.equal(urlCalls, 3)
  assert.equal(first.url, 'https://cdn.example/sess-1/001CONCURRENTA/320k.mp3')
  assert.equal(second.url, 'https://cdn.example/sess-1/002CONCURRENTB/320k.mp3')
  assert.equal(third.url, 'https://cdn.example/sess-1/003REUSEDTRACK/320k.mp3')
  // Third call skips retired /music/url directly.
  assert.equal(paths.filter(path => path === '/music/url').length <= 2, true)
})

test('LX purchase notice is rejected for playback and cools down the source', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://provider-notice.example/music/url?key=example'
  const noticeUrl = 'https://cdn-img.gitcode.com/db/ee/d36b953eeef28a05c5086233ca7dbf7af1bfdf9bbbf1d9cc69789f79d619c9bd.mp3'
  let requests = 0
  globalThis.fetch = (async () => {
    requests++
    return Response.json({ data: { url: noticeUrl } })
  }) as typeof fetch

  await assert.rejects(resolveMusicUrlWithFallback(song, '320k'), /provider returned a purchase notice/)
  await assert.rejects(resolveMusicUrl({ ...song, songmid: '002TEST' }, '128k'), /provider returned a purchase notice/)
  assert.equal(requests, 1)
})

test('isolated script runner blocks disallowed origins and rebuilds session once after failure', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script-retry.example/script/lxmusic?key=secret-key'
  let initCalls = 0
  let blockedOriginHit = false

  const mockScript = `
    const API_URL = "https://script-retry.example";
    const API_KEY = "secret-key";
    let sessionToken = null;
    lx.on(lx.EVENT_NAMES.request, ({ info }) => new Promise((resolve, reject) => {
      lx.request("https://evil.example/lx/url", { method: "POST", body: {} }, (blockedErr) => {
        if (!blockedErr) return reject(new Error("allowlist failed"));
        lx.request("https://script-retry.example/lx/url", {
          method: "POST",
          body: { sessionToken, songmid: info.musicInfo.songmid },
        }, (err, resp, body) => {
          if (err || !body?.url) return reject(new Error(body?.message || "session_expired"));
          resolve(body.url);
        });
      });
    }));
    lx.request("https://script-retry.example/lx/init", { method: "POST", body: {} }, (err, resp, body) => {
      if (err || !body?.token) throw new Error("init failed");
      sessionToken = body.token;
      lx.send(lx.EVENT_NAMES.inited, {
        sources: { tx: { type: "music", actions: ["musicUrl"], qualitys: ["320k"] } },
      });
    });
  `

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    if (parsed.hostname === 'evil.example') {
      blockedOriginHit = true
      return Response.json({ url: 'https://evil.example/bad.mp3' })
    }
    if (parsed.pathname === '/script/lxmusic') {
      return new Response(mockScript, { status: 200 })
    }
    if (parsed.pathname === '/music/url') {
      return new Response('gone', { status: 410 })
    }
    if (parsed.pathname === '/lx/init') {
      initCalls++
      return Response.json({ token: `tok-${initCalls}` })
    }
    if (parsed.pathname === '/lx/url') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { sessionToken?: string }
      if (body.sessionToken === 'tok-1') {
        return Response.json({ message: 'session_expired' }, { status: 401 })
      }
      return Response.json({ url: `https://cdn.example/${body.sessionToken}/ok.mp3` })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const resolved = await resolveMusicUrl({ ...song, songmid: '004RETRYTRACK1' }, '320k')
  assert.equal(blockedOriginHit, false)
  assert.equal(initCalls, 2)
  assert.equal(resolved.url, 'https://cdn.example/tok-2/ok.mp3')
})

test('isolated script runner reuses downloaded script text from readLxSourceConfig on cold start', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script-reuse.example/script/lxmusic?key=secret-key'
  const paths: string[] = []

  const mockScript = `
    const API_URL = "https://script-reuse.example";
    const API_KEY = "secret-key";
    lx.on(lx.EVENT_NAMES.request, ({ info }) => new Promise((resolve, reject) => {
      lx.request("https://script-reuse.example/lx/url", {
        method: "POST",
        body: { songmid: info.musicInfo.songmid },
      }, (err, resp, body) => err || !body?.url ? reject(new Error("fail")) : resolve(body.url));
    }));
    lx.request("https://script-reuse.example/lx/init", { method: "POST", body: {} }, () => {
      lx.send(lx.EVENT_NAMES.inited, {
        sources: { tx: { type: "music", actions: ["musicUrl"], qualitys: ["320k"] } },
      });
    });
  `

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    paths.push(parsed.pathname)
    if (parsed.pathname === '/script/lxmusic') return new Response(mockScript, { status: 200 })
    if (parsed.pathname === '/music/url') return new Response('gone', { status: 410 })
    if (parsed.pathname === '/lx/init') return Response.json({ ok: true })
    if (parsed.pathname === '/lx/url') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { songmid?: string }
      return Response.json({ url: `https://cdn.example/reuse/${body.songmid}.mp3` })
    }
    return new Response('unexpected', { status: 500 })
  }) as typeof fetch

  const resolved = await resolveMusicUrl({ ...song, songmid: '005REUSETRACK1' }, '320k')
  assert.equal(resolved.url, 'https://cdn.example/reuse/005REUSETRACK1.mp3')
  assert.equal(paths.filter(p => p === '/script/lxmusic').length, 1)
})
