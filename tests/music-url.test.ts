import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { ensureTrack, getPlayableTrackFile, upsertTrackFileStatus } from '@/lib/cache/store'
import { archiveTrack } from '@/lib/archive/track'
import { enqueueCleanupResourceCacheJob, processOneCleanupResourceCacheJob } from '@/lib/cache/cleanup-job'
import { db } from '@/lib/db'
import { MusicUrlEndpointGoneError, MusicUrlResolveError, parseRequestedQuality, qualityFallbacks, resolveMusicUrl, resolveMusicUrlWithFallback } from '@/lib/music-url/resolve'
import { resolveMusicUrlViaScript, shutdownLxScriptRunner } from '@/lib/music-url/script-runner'
import { GET as playGET } from '@/app/api/play/route'
import type { MusicInfo } from '@/lib/types'
import { saveQQLoginCookie } from '@/lib/db/qq-session'

const originalFetch = globalThis.fetch
const originalConsoleInfo = console.info
const originalConsoleError = console.error
const originalConsoleWarn = console.warn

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
  console.warn = originalConsoleWarn
  delete process.env.LX_MUSIC_SOURCE_SCRIPT
  delete process.env.LX_MUSIC_SOURCE_ORDER
  delete process.env.LX_SCRIPT_RUNNER_SOCKET
  delete process.env.LX_SCRIPT_RUNNER_ALLOWED_ROUTES
  delete process.env.LX_SCRIPT_RUNNER_IDLE_MS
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

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const empty = emptyPlatformSearch(new URL(String(url)).hostname)
    if (empty) return empty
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

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const empty = emptyPlatformSearch(new URL(String(url)).hostname)
    if (empty) return empty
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

function emptyPlatformSearch(host: string): Response | undefined {
  if (host === 'search.kuwo.cn') return Response.json({ TOTAL: '0' })
  if (host === 'songsearch.kugou.com') return Response.json({ error_code: 0, data: { lists: [] } })
  if (host === 'interface.music.163.com') return Response.json({ code: 200, data: { resources: [] } })
  if (host === 'jadeite.migu.cn') return Response.json({ code: '000000' })
}

test('resolveMusicUrl searches only after QQ fails and reuses the ranked results across qualities', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const lookupSong: MusicInfo = { ...song, albumName: 'Match Album', interval: '03:30' }
  const requests: string[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = new URL(String(url))
    if (requestUrl.hostname === 'search.kuwo.cn') {
      requests.push('search:kw')
      assert.equal(requestUrl.searchParams.get('all'), 'Test Song Test Singer')
      assert.equal(requestUrl.searchParams.get('rn'), '25')
      return Response.json({
        abslist: [
          { MUSICRID: 'MUSIC_live', SONGNAME: 'Test Song (Live)', ARTIST: 'Test Singer', DURATION: '210' },
          { MUSICRID: 'MUSIC_too-long', SONGNAME: 'Test Song', ARTIST: 'Test Singer', DURATION: '216' },
          {
            MUSICRID: 'MUSIC_123456', SONGNAME: 'Test Song', ARTIST: 'Test Singer', ALBUM: 'Match Album',
            DURATION: '209', N_MINFO: 'level:super,bitrate:320,format:mp3,size:5M;level:lossless,bitrate:2000,format:flac,size:32M',
          },
        ],
      })
    }
    if (requestUrl.hostname === 'songsearch.kugou.com') {
      requests.push('search:kg')
      return Response.json({ error_code: 0, data: { lists: [{
        Audioid: 654321, OriSongName: 'Test Song', Singers: [{ name: 'Test Singer' }], Duration: 210,
        HQFileSize: 10, HQFileHash: 'HQ_HASH', SQFileSize: 20, SQFileHash: 'SQ_HASH',
      }] } })
    }
    const empty = emptyPlatformSearch(requestUrl.hostname)
    if (empty) {
      requests.push('search:' + requestUrl.hostname)
      return empty
    }
    assert.equal(requestUrl.pathname, '/music/url')
    const { source, musicId, quality } = JSON.parse(String(init?.body))
    requests.push(`${source}:${musicId}:${quality}`)
    if (source === 'tx') return Response.json({ code: 500, message: '未获取到URL' })
    if (source === 'kg' && quality === '320k') return Response.json({ code: 500, message: '未获取到URL' })
    return Response.json({ url: 'https://cdn.example/' + musicId })
  }) as typeof fetch

  const first = await resolveMusicUrl(lookupSong, 'flac')
  const second = await resolveMusicUrl(lookupSong, '320k')
  assert.equal(first.upstreamMusicId, '654321')
  assert.equal(second.upstreamMusicId, '123456')
  assert.deepEqual(requests, [
    'tx:001TEST:flac', 'search:kw', 'search:kg', 'search:interface.music.163.com', 'search:jadeite.migu.cn',
    'kg:654321:flac', 'tx:001TEST:320k', 'kg:654321:320k', 'kw:123456:320k',
  ])
})

test('resolveMusicUrl ignores old provider search misses and deduplicates and caches platform search', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=secret-key'
  const lookupSong: MusicInfo = { ...song, songmid: 'MISS', interval: '04:00' }
  db.prepare('INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
    .run('music-url.candidates.tx.MISS', JSON.stringify({ version: 1, candidates: [], expiresAt: '2099-01-01T00:00:00Z' }))
  let searches = 0
  let resolveRequests = 0
  globalThis.fetch = (async (url: string | URL | Request) => {
    const requestUrl = new URL(String(url))
    const empty = emptyPlatformSearch(requestUrl.hostname)
    if (empty) {
      searches += 1
      return empty
    }
    assert.equal(requestUrl.pathname, '/music/url')
    resolveRequests += 1
    return Response.json({ code: 500, message: '未获取到URL' })
  }) as typeof fetch

  await Promise.all([
    assert.rejects(resolveMusicUrl(lookupSong, 'flac'), MusicUrlResolveError),
    assert.rejects(resolveMusicUrl(lookupSong, '320k'), MusicUrlResolveError),
  ])
  await assert.rejects(resolveMusicUrl(lookupSong, '128k'), MusicUrlResolveError)
  assert.equal(searches, 4)
  assert.equal(resolveRequests, 3)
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
    if (["process", "require", "__dirname", "Deno", "Bun"].some(name => typeof globalThis[name] !== "undefined")) {
      throw new Error("Unexpected host global");
    }
    let sessionToken = null;
    lx.on(lx.EVENT_NAMES.request, function ({ source, action, info }) {
      if (this !== lx || action !== "musicUrl") throw new Error("Invalid music URL callback");
      return new Promise((resolve, reject) => {
        lx.request("https://script-410.example/lx/url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: { sessionToken, source, songmid: info.musicInfo.songmid, quality: info.type },
        }, function (err, resp, body) {
          if (err || this !== lx || resp.statusCode !== 200 || resp.body !== body || !body?.url) {
            return reject(new Error(body?.message || "未获取到URL"));
          }
          resolve(body.url);
        });
      });
    });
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

test('configured Obscura executes script sources without probing the forbidden legacy endpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lx-'))
  const socketPath = join(directory, 'lx.sock')
  const script = 'const API_URL = "https://script-socket.example"; const API_KEY = "stub";'
  const paths: string[] = []
  const received: string[] = []
  const server = createServer(socket => {
    const input = createInterface({ input: socket })
    const send = (packet: unknown) => socket.write(JSON.stringify(packet) + '\n')
    input.on('line', line => {
      const packet = JSON.parse(line)
      received.push(packet.kind)
      if (packet.kind === 'init') {
        assert.equal(packet.script, script)
        send({ kind: 'inited', sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })
      }
      if (packet.kind === 'resolve') {
        send({ kind: 'http_request', id: packet.reqId, url: 'https://script-socket.example/lx/url',
          method: 'POST', headers: { 'user-agent': 'LX Desktop' } })
      }
      if (packet.kind === 'http_response') {
        assert.equal(packet.status, 200)
        send({ kind: 'resolve_result', reqId: packet.id, ok: true,
          url: `http://wx.music.tc.qq.com/${packet.id}.mp3?token=fixture` })
      }
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script-socket.example/script/lxmusic?key=stub'
    process.env.LX_SCRIPT_RUNNER_SOCKET = socketPath
    globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
      const path = new URL(String(url)).pathname
      paths.push(path)
      if (path === '/script/lxmusic') return new Response(script)
      if (path === '/music/url') return new Response('Forbidden', { status: 403 })
      assert.equal(path, '/lx/url')
      assert.equal(new Headers(options?.headers).get('user-agent'), 'LX Desktop')
      return Response.json({ ok: true })
    }) as typeof fetch

    const first = await resolveMusicUrl(song, '320k')
    const second = await resolveMusicUrl({ ...song, songmid: '002SOCKET' }, '320k')
    assert.equal(first.url, 'https://wx.music.tc.qq.com/1.mp3?token=fixture')
    assert.equal(second.url, 'https://wx.music.tc.qq.com/2.mp3?token=fixture')
    assert.deepEqual(received, ['init', 'resolve', 'http_response', 'resolve', 'http_response'])
    assert.deepEqual(paths, ['/script/lxmusic', '/lx/url', '/lx/url'])
  } finally {
    shutdownLxScriptRunner()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})

test('LX purchase notice is rejected for playback and cools down the source', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://provider-notice.example/music/url?key=example'
  const noticeUrl = 'https://cdn-img.gitcode.com/db/ee/d36b953eeef28a05c5086233ca7dbf7af1bfdf9bbbf1d9cc69789f79d619c9bd.mp3'
  let requests = 0
  globalThis.fetch = (async (url: string | URL | Request) => {
    const empty = emptyPlatformSearch(new URL(String(url)).hostname)
    if (empty) return empty
    requests++
    return Response.json({ data: { url: noticeUrl } })
  }) as typeof fetch

  await assert.rejects(resolveMusicUrlWithFallback(song, '320k'), /provider returned a purchase notice/)
  await assert.rejects(resolveMusicUrl({ ...song, songmid: '002TEST' }, '128k'), /provider returned a purchase notice/)
  assert.equal(requests, 1)
})

test('playback and archive can use a matching alternative after QQ returns a purchase notice', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://alternate-after-notice.example/music/url?key=example'
  const notice = 'https://cdn-img.gitcode.com/db/ee/d36b953eeef28a05c5086233ca7dbf7af1bfdf9bbbf1d9cc69789f79d619c9bd.mp3'
  const audio = 'https://cdn.example/123456.mp3'
  const input: MusicInfo = { ...song, songmid: 'ALTERNATE_NOTICE', types: [{ type: '320k' }] }
  const attempts: string[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = new URL(String(url))
    if (requestUrl.hostname === 'search.kuwo.cn') {
      return Response.json({ abslist: [{
        MUSICRID: 'MUSIC_123456', SONGNAME: input.name, ARTIST: input.singer,
        N_MINFO: 'level:super,bitrate:320,format:mp3,size:5M',
      }] })
    }
    const empty = emptyPlatformSearch(requestUrl.hostname)
    if (empty) return empty
    if (requestUrl.href === audio) {
      return new Response('mock track data', { headers: { 'content-type': 'audio/mpeg' } })
    }
    assert.equal(requestUrl.pathname, '/music/url')
    const { source, musicId } = JSON.parse(String(init?.body))
    attempts.push(`${source}:${musicId}`)
    return Response.json({ url: source === 'tx' ? notice : audio })
  }) as typeof fetch

  const response = await playGET(new Request(`http://local/api/play?${new URLSearchParams({
    source: input.source, songmid: input.songmid, name: input.name, singer: input.singer, quality: '320k',
  })}`, { headers: { range: 'bytes=65536-' } }))
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), audio)
  await archiveTrack({ source: 'tx', songmid: input.songmid, musicInfo: input, preferredQuality: '320k', reason: 'manual' })
  const file = getPlayableTrackFile('tx', input.songmid, '320k')
  assert.ok(file?.rawPath)
  assert.equal(readFileSync(file.rawPath, 'utf8'), 'mock track data')
  assert.deepEqual(attempts, ['tx:ALTERNATE_NOTICE', 'kw:123456', 'kw:123456'])
})

test('the relay logs denied routes without secrets and track failures preserve the session', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script-retry.example/script/lxmusic?key=secret-key'
  process.env.LX_SCRIPT_RUNNER_ALLOWED_ROUTES = 'POST /lx/extra, GET /lx/unsafe?key=bad, POST //evil.example/lx/url'
  let initCalls = 0
  let blockedOriginHit = false
  const warnings: string[] = []
  console.warn = message => { warnings.push(String(message)) }

  const mockScript = `
    const API_URL = "https://script-retry.example";
    const API_KEY = "secret-key";
    let sessionToken = null;
    lx.on(lx.EVENT_NAMES.request, ({ info }) => new Promise((resolve, reject) => {
      lx.request("https://evil.example/lx/url?token=fixture-token", { method: "POST", body: {} }, (blockedErr) => {
        if (!blockedErr) return reject(new Error("allowlist failed"));
        lx.request("https://script-retry.example/lx/extra", {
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
    if (parsed.pathname === '/lx/extra') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { sessionToken?: string; songmid?: string }
      if (body.songmid === '004RETRYTRACK1') {
        return Response.json({ message: 'session_expired' }, { status: 401 })
      }
      return Response.json({ url: `https://cdn.example/${body.sessionToken}/ok.mp3` })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const [failed, resolved] = await Promise.allSettled([
    resolveMusicUrl({ ...song, songmid: '004RETRYTRACK1', name: '' }, '320k'),
    resolveMusicUrl({ ...song, songmid: '004HEALTHYTRACK' }, '320k'),
  ])
  assert.equal(failed.status, 'rejected')
  assert.equal(resolved.status, 'fulfilled')
  assert.equal(resolved.value.url, 'https://cdn.example/tok-1/ok.mp3')
  assert.equal(blockedOriginHit, false)
  assert.equal(initCalls, 1)
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every(warning => warning.includes('origin_mismatch') && !/evil\.example|fixture-token/.test(warning)))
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
    if (parsed.pathname === '/music/url') return new Response('missing', { status: 404 })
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

async function withRunnerSocket(
  onConnection: (socket: Socket, connection: number) => void,
  run: () => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'lx-'))
  const socketPath = join(directory, 'lx.sock')
  let connections = 0
  const server = createServer(socket => onConnection(socket, ++connections))
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    process.env.LX_SCRIPT_RUNNER_SOCKET = socketPath
    await run()
  } finally {
    shutdownLxScriptRunner()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}

const resolveSocketTrack = (mid: string) => resolveMusicUrlViaScript(
  'https://fixture.invalid/script/lxmusic', { source: 'tx', musicId: mid, matchedBy: 'source-id' },
  { ...song, songmid: mid }, '320k', { preloadedScript: 'fixture' },
)

const runnerCapabilities = { kind: 'inited', sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('an isolated track timeout leaves an in-flight sibling and the warm session intact', async context => {
  const first = deferred<void>()
  const second = deferred<() => void>()
  let initializations = 0
  process.env.LX_SCRIPT_RUNNER_IDLE_MS = '500'
  await withRunnerSocket(socket => {
    createInterface({ input: socket }).on('line', line => {
      const packet = JSON.parse(line)
      const send = (value: object) => socket.write(JSON.stringify(value) + '\n')
      if (packet.kind === 'init') {
        initializations++
        send(runnerCapabilities)
        return
      }
      const reply = () => send({ kind: 'resolve_result', reqId: packet.reqId, ok: true,
        url: `https://cdn.example/${packet.musicInfo.songmid}.mp3` })
      if (packet.musicInfo.songmid === 'slow') first.resolve()
      else if (packet.musicInfo.songmid === 'healthy') second.resolve(reply)
      else reply()
    })
  }, async () => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const timedOut = assert.rejects(resolveSocketTrack('slow'), /resolve timed out/)
    await first.promise
    context.mock.timers.tick(5000)
    const healthy = resolveSocketTrack('healthy')
    const reply = await second.promise
    context.mock.timers.tick(15_000)
    await timedOut
    reply()
    assert.equal((await healthy).url, 'https://cdn.example/healthy.mp3')
    assert.equal((await resolveSocketTrack('next')).url, 'https://cdn.example/next.mp3')
    assert.equal(initializations, 1)
  })
})

test('transport loss rebuilds once and concurrent retrying tracks share the replacement', async () => {
  const started = [] as string[]
  const retried = [] as string[]
  let scriptDownloads = 0
  globalThis.fetch = (async () => {
    scriptDownloads++
    return new Response('fixture')
  }) as typeof fetch
  await withRunnerSocket((socket, connection) => {
    createInterface({ input: socket }).on('line', line => {
      const packet = JSON.parse(line)
      const send = (value: object) => socket.write(JSON.stringify(value) + '\n')
      if (packet.kind === 'init') {
        send(runnerCapabilities)
        return
      }
      const mid = packet.musicInfo.songmid
      if (connection === 1) {
        started.push(mid)
        if (started.length === 2) socket.destroy()
      } else {
        retried.push(mid)
        send({ kind: 'resolve_result', reqId: packet.reqId, ok: true, url: `https://cdn.example/${mid}.mp3` })
      }
    })
  }, async () => {
    const resolved = await Promise.all([resolveSocketTrack('one'), resolveSocketTrack('two')])
    assert.deepEqual(resolved.map(result => result.url), ['https://cdn.example/one.mp3', 'https://cdn.example/two.mp3'])
    assert.deepEqual(started.sort(), ['one', 'two'])
    assert.deepEqual(retried.sort(), ['one', 'two'])
    assert.equal(scriptDownloads, 1)
  })
})

test('the resource cache worker deletes expired and unusable candidate records only', async () => {
  const prefix = 'music-url.candidates.gc.'
  const unrelated = 'test.music-url.candidates.gc'
  const now = Date.now()
  const rows = [
    [`${prefix}expired`, JSON.stringify({ version: 2, expiresAt: now - 1 })],
    [`${prefix}fresh`, JSON.stringify({ version: 2, expiresAt: now + 60_000 })],
    [`${prefix}invalid`, '{'],
    [`${prefix}legacy`, JSON.stringify({ version: 1 })],
    [unrelated, '{'],
  ]
  const insert = db.prepare('INSERT INTO app_settings (key, value_json) VALUES (?, ?)')
  for (const row of rows) insert.run(...row)
  try {
    enqueueCleanupResourceCacheJob()
    assert.equal(await processOneCleanupResourceCacheJob(), true)
    assert.deepEqual(db.prepare('SELECT key FROM app_settings WHERE key GLOB ? OR key = ? ORDER BY key')
      .all(`${prefix}*`, unrelated), [{ key: `${prefix}fresh` }, { key: unrelated }])
  } finally {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(unrelated)
  }
})

test('explicit API sources keep direct authentication with Obscura configured', async () => {
  process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://direct.example/music/url?key=fixture'
  process.env.LX_SCRIPT_RUNNER_SOCKET = '/nonexistent/unused.sock'
  const paths: string[] = []
  globalThis.fetch = async url => {
    const parsed = new URL(String(url))
    if (parsed.hostname !== 'direct.example') return emptyPlatformSearch(parsed.hostname) ?? new Response(null, { status: 404 })
    paths.push(parsed.pathname)
    return new Response('Forbidden', { status: 403 })
  }
  await assert.rejects(resolveMusicUrl(song, '320k'), (error: unknown) =>
    error instanceof MusicUrlResolveError && error.attempts[0].error.includes('403'))
  assert.deepEqual(paths, ['/music/url'])
})
