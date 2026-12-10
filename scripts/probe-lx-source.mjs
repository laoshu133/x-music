import { spawn } from 'node:child_process'
import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { createContext, runInContext } from 'node:vm'
import { deflate, inflate } from 'node:zlib'

const maxBytes = 512_000
const defaultImage = 'node:24-alpine'
const allowedRequests = new Set(['GET /script/lxmusic', 'POST /lx/init', 'POST /lx/url'])
const needleUserAgent = 'Needle/3.2.0 (Node.js ' + process.version + '; ' + process.platform + ' ' + process.arch + ')'
const userAgentChecks = new Map([['init', '/lx/init'], ['url', '/lx/url']])
const knownPayloadFields = new Set(['code', 'data', 'msg', 'message', 'success', 'error', 'url', 'key', 'sign',
  'token', 'session', 'sessionId', 'timestamp', 'version', 'source', 'musicId', 'quality',
  'expires', 'expiresAt', 'expireAt', 'expiresIn', 'ttl', 'ekey'])
const safeResponseHeaders = ['content-type', 'cache-control', 'content-length', 'date', 'etag']
const electronFixture = `
  if (!(document instanceof Document) || !Object.isFrozen(lx) || !Object.isFrozen(lx.EVENT_NAMES)
      || [typeof process, typeof require, typeof Buffer].some(value => value !== 'undefined')
      || typeof crypto.getRandomValues !== 'function' || typeof TextEncoder !== 'function') {
    throw new Error('Renderer fixture failed')
  }
  lx.on('request', async ({ info }) => {
    const data = lx.utils.buffer.from(info.musicInfo.songmid)
    const compressed = await lx.utils.zlib.deflate(data)
    if (lx.utils.buffer.bufToString(await lx.utils.zlib.inflate(compressed), 'utf8') !== info.musicInfo.songmid) {
      throw new Error('Buffer fixture failed')
    }
    return new Promise((resolve, reject) => {
      lx.request('https://fixture.invalid/lx/url', { method: 'POST', body: { id: info.musicInfo.songmid } }, (error, response, body) => {
        if (error || response.statusCode !== 200 || lx.utils.crypto.randomBytes(4).length !== 4
            || lx.utils.crypto.md5('test') !== '098f6bcd4621d373cade4e832627b4f6') {
          return reject(new Error('Bridge fixture failed'))
        }
        resolve(body.url)
      })
    })
  })
  lx.send('inited', { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })
`

const writeJson = (stream, value) => stream.write(JSON.stringify(value) + '\n')
const log = (event, details = {}) => writeJson(process.stdout, { ts: new Date().toISOString(), event, ...details })

if (process.argv[2] === '--runner') {
  runSource()
} else {
  try {
    await probe()
  } catch {
    log('probe_failed', { reason: 'local_setup_or_transport_error' })
    process.exitCode = 1
  }
}

async function probe() {
  const { values: options } = parseArgs({ options: {
    'songmid': { type: 'string', multiple: true },
    'song-id': { type: 'string' },
    'quality': { type: 'string', default: '320k' },
    'repeat': { type: 'string' },
    'idle-ms': { type: 'string', default: '0' },
    'between-ms': { type: 'string', default: '0' },
    'image': { type: 'string', default: defaultImage },
    'electron-bin': { type: 'string' },
    'electron-fixture': { type: 'boolean' },
    'media-host': { type: 'string', multiple: true },
    'allow-http-media': { type: 'boolean' },
    'verify-tracks': { type: 'boolean' },
    'compare-ua': { type: 'string' },
    'trace': { type: 'boolean', default: false },
    'server-init': { type: 'boolean' },
    'help': { type: 'boolean' },
  } })
  if (options.help) {
    process.stdout.write(
      'node --env-file=.env scripts/probe-lx-source.mjs --songmid MID [--songmid MID] [--song-id ID] [--quality 320k] [--repeat COUNT] [--idle-ms MS] [--between-ms MS] [--media-host HOST] [--image IMAGE] [--compare-ua init|url] [--trace]\n'
      + 'Add --verify-tracks with at least two distinct MIDs and an expected music CDN in --media-host.\n'
      + 'Use --electron-bin PATH for a native Chromium renderer with the same HTTP relay.\n'
      + 'Use --electron-bin PATH --electron-fixture for the offline bridge check.\n'
      + 'Repeat --media-host for multiple expected CDNs. Use --allow-http-media to check these hosts over HTTP.\n'
      + 'node --env-file=.env scripts/probe-lx-source.mjs --server-init\n',
    )
    return
  }
  const fixture = options['electron-fixture']
  if (fixture && (!options['electron-bin'] || options['server-init'] || options['compare-ua'] || options['media-host'])) {
    log('probe_failed', { reason: 'invalid_fixture_options' })
    process.exitCode = 1
    return
  }
  const source = fixture ? new URL('https://fixture.invalid/script/lxmusic') : httpsUrl(process.env.LX_MUSIC_SOURCE_SCRIPT)
  if (!source) {
    log('probe_failed', { reason: 'missing_or_invalid_LX_MUSIC_SOURCE_SCRIPT' })
    process.exitCode = 1
    return
  }
  if (options['server-init']) {
    await checkServerInit(source)
    return
  }

  const songmids = options.songmid ?? (fixture ? ['FIXTURETRACK01', 'FIXTURETRACK02'] : [])
  const repeat = options.repeat === undefined ? songmids.length : Number(options.repeat)
  const idleMs = Number(options['idle-ms'])
  const betweenMs = Number(options['between-ms'])
  const trace = Boolean(options.trace)
  const compareUa = userAgentChecks.get(options['compare-ua'])
  const verifyTracks = options['verify-tracks']
  const mediaHosts = options['media-host'] ?? []
  if (!Number.isInteger(repeat) || repeat < songmids.length || repeat > 6
      || !Number.isInteger(idleMs) || idleMs < 0 || idleMs > 120_000
      || !Number.isInteger(betweenMs) || betweenMs < 0 || betweenMs > 120_000
      || !songmids.length || songmids.some(songmid => !/^[a-z0-9]{14}$/i.test(songmid))
      || (options['song-id'] && songmids.length !== 1)
      || (options['song-id'] && !/^[1-9]\d{0,11}$/.test(options['song-id']))
      || (options['compare-ua'] && !compareUa)
      || (verifyTracks && (new Set(songmids).size < 2 || !mediaHosts.length))
      || (options['allow-http-media'] && !mediaHosts.length)
      || !['128k', '320k', 'flac', 'flac24bit'].includes(options.quality)) {
    log('probe_failed', { reason: 'invalid_sample', hint: 'Run with --help for arguments.' })
    process.exitCode = 1
    return
  }

  const script = fixture ? Buffer.from(electronFixture) : await downloadSource(source)
  log('script_fingerprint', {
    bytes: script.length,
    fingerprint: createHash('sha256').update(script).digest('hex').slice(0, 16),
  })
  const { isKnownProviderNotice } = await import('../src/lib/music-url/provider-notice.ts')
  const timeoutSec = Math.min(180, Math.ceil((idleMs + betweenMs * Math.max(0, repeat - 1)) / 1000) + 30)
  const electronProfile = options['electron-bin'] ? await mkdtemp(join(tmpdir(), 'xmusic-electron-')) : undefined
  const runner = electronProfile ? spawn(resolve(options['electron-bin']), [
    fileURLToPath(new URL('./lx-electron-probe/main.cjs', import.meta.url)),
    '--user-data-dir=' + electronProfile,
  ], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }) : spawn('docker', [
    'run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--user', '65534:65534', '--pids-limit', '32', '--memory', '256m',
    '--mount', 'type=bind,src=' + fileURLToPath(import.meta.url) + ',dst=/probe.mjs,readonly',
    '--entrypoint', 'timeout', '--', options.image, `${timeoutSec}s`, 'node', '/probe.mjs', '--runner',
  ], { stdio: ['pipe', 'pipe', 'ignore'] })
  const exit = new Promise(resolve => {
    runner.once('error', () => resolve(1))
    runner.once('close', resolve)
  })
  const stop = setTimeout(() => runner.kill('SIGKILL'), timeoutSec * 1000)
  stop.unref()
  runner.stdin.on('error', () => {})
  writeJson(runner.stdin, {
    script: script.toString('utf8'),
    quality: options.quality,
    repeat,
    idleMs,
    betweenMs,
    trace,
    samples: songmids.map(songmid => ({
      source: 'tx', songmid, strMediaMid: songmid,
      songId: options['song-id'] ? Number(options['song-id']) : undefined,
      types: [{ type: options.quality }], _types: { [options.quality]: {} }, typeUrl: {},
    })),
  })

  let requests = 0
  let completed = 0
  let succeeded = 0
  let phase = 'bootstrap'
  const utilSummary = new Map()
  const mediaOwners = new Map()
  const contentOwners = new Map()

  try {
    for await (const line of createInterface({ input: runner.stdout })) {
      const packet = JSON.parse(line)
      if (packet.kind === 'request') {
        requests++
        if (fixture) {
          const id = packet.data?.id
          if (packet.url === 'https://fixture.invalid/lx/url' && packet.method === 'POST' && songmids.includes(id)) {
            const raw = Buffer.from(JSON.stringify({ url: 'https://fixture.invalid/' + id + '.mp3' })).toString('base64')
            writeJson(runner.stdin, { id: packet.id, status: 200, statusText: 'OK', raw, headers: {} })
          } else {
            writeJson(runner.stdin, { id: packet.id, failed: true })
          }
        } else {
          await forwardRequest(packet, source.origin, compareUa, requests, phase, runner.stdin)
        }
      } else if (packet.kind === 'init') {
        phase = 'ready'
        log('source_ready', {
          supported: packet.supported === true,
          quality: options.quality,
          sources: packet.sources,
        })
      } else if (packet.kind === 'lx_event') {
        if (trace || packet.name === 'updateAlert' || packet.name === 'script_error') {
          log('lx_event', { name: packet.name, details: packet.details })
        }
      } else if (packet.kind === 'lx_timer') {
        if (trace) log('lx_timer', { api: packet.api, delayMs: packet.delayMs })
      } else if (packet.kind === 'lx_util') {
        utilSummary.set(packet.op, (utilSummary.get(packet.op) ?? 0) + 1)
        if (trace) log('lx_util', { op: packet.op, meta: packet.meta })
      } else if (packet.kind === 'resolve_start') {
        phase = 'resolve'
        log('resolve_start', { attempt: packet.attempt })
      } else if (packet.kind === 'result') {
        const httpMedia = typeof packet.url === 'string' ? URL.parse(packet.url) : null
        const allowedHttp = options['allow-http-media'] && httpMedia?.protocol === 'http:'
          && !httpMedia.username && !httpMedia.password && !httpMedia.port && mediaHosts.includes(httpMedia.hostname)
        const media = httpsUrl(packet.url) ?? (allowedHttp ? httpMedia : undefined)
        const notice = media && isKnownProviderNotice(media)
        log('music_url', {
          attempt: packet.attempt,
          ok: Boolean(media && !notice),
          cdnHost: media?.hostname ?? httpMedia?.hostname,
          scheme: media?.protocol,
          reason: notice ? 'provider_purchase_notice' : media ? undefined
            : (packet.error ?? (httpMedia?.protocol === 'http:' ? 'http_media_url' : 'source_rejected_request')),
        })
        let passed = Boolean(media && !notice)
        if (media && !notice && mediaHosts.length) {
          if (mediaHosts.includes(media.hostname)) {
            const initial = await checkMedia(media, 0)
            const later = await checkMedia(media, 65_536)
            passed = Boolean(initial && later)
            if (verifyTracks && initial && later) {
              const songmid = songmids[(packet.attempt - 1) % songmids.length]
              const mediaKey = media.origin + media.pathname
              const contentKey = initial + ':' + later
              const urlOwner = mediaOwners.get(mediaKey)
              const contentOwner = contentOwners.get(contentKey)
              if ((urlOwner && urlOwner !== songmid) || (contentOwner && contentOwner !== songmid)) {
                passed = false
                log('media_rejected', { attempt: packet.attempt, reason: 'same_media_for_different_tracks' })
              }
              if (!urlOwner) mediaOwners.set(mediaKey, songmid)
              if (!contentOwner) contentOwners.set(contentKey, songmid)
            }
          } else {
            passed = false
            log('media_skipped', { reason: 'host_mismatch' })
          }
        }
        if (passed) succeeded++
        if (++completed >= repeat) {
          if (trace && utilSummary.size > 0) {
            log('lx_util_summary', Object.fromEntries(utilSummary))
          }
          runner.stdin.end()
        }
      }
    }
    const status = await exit
    if (succeeded !== repeat || status !== 0) {
      log('probe_failed', { reason: status === 0 ? 'music_url_unavailable' : 'isolated_runner_failed', status })
      process.exitCode = 1
    }
  } finally {
    clearTimeout(stop)
    runner.stdin.end()
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL')
    await exit
    if (electronProfile) await rm(electronProfile, { recursive: true, force: true })
  }
}

async function downloadSource(source) {
  const download = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(6_000) })
  log('script_download', {
    origin: source.origin,
    status: download.status,
    contentType: download.headers.get('content-type')?.split(';', 1)[0],
  })
  if (!download.ok) throw new Error('Source download failed')
  return await readBoundedBody(download)
}

async function checkServerInit(source) {
  const key = source.searchParams.get('key') ?? source.searchParams.get('apiKey')
  if (source.pathname !== '/script/lxmusic' || !key) {
    log('probe_failed', { reason: 'script_url_with_key_required' })
    process.exitCode = 1
    return
  }
  const started = performance.now()
  const response = await fetch(new URL('/lx/init', source.origin), {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(6_000),
  })
  const raw = await readBoundedBody(response)
  const payload = parseJson(raw)
  log('server_init', {
    method: 'POST', path: '/lx/init', status: response.status, durationMs: Math.round(performance.now() - started),
    responseHeaders: [...response.headers.keys()].sort(),
    responseShape: payload === undefined ? 'non-json' : payloadShape(payload),
    reason: response.status === 426 && payload?.message === '音源脚本协议版本过低，请更新脚本'
      ? 'script_protocol_version_rejected' : undefined,
  })
  if (!response.ok) process.exitCode = 1
}

async function forwardRequest(packet, origin, compareUa, requests, phase, stream) {
  const target = httpsUrl(packet.url)
  const method = packet.method
  if (!target || target.origin !== origin || requests > 12 || !allowedRequests.has(method + ' ' + target.pathname)) {
    log('request_blocked', {
      id: packet.id,
      phase,
      method,
      path: target?.pathname,
      sameOrigin: target ? target.origin === origin : false,
      reason: 'outside_probe_routes',
    })
    writeJson(stream, { id: packet.id, failed: true })
    return
  }

  const started = performance.now()
  const queryKeys = [...new Set([...target.searchParams.keys()])].sort()
  try {
    const headers = new Headers({ 'user-agent': needleUserAgent, accept: '*/*' })
    const scriptHeaderNames = []
    const forwardedHeaders = []
    for (const [name, value] of new Headers(packet.headers)) {
      scriptHeaderNames.push(name)
      if (!['content-type', 'accept', 'user-agent'].includes(name)) continue
      forwardedHeaders.push(name)
      headers.set(name, value)
    }
    const uaCompared = target.pathname === compareUa
    if (uaCompared) headers.delete('user-agent')
    const body = encodeRequestBody(method, packet)
    if (body && Buffer.byteLength(body) > maxBytes) throw new Error('Request exceeds the probe limit')
    const timeoutMs = typeof packet.timeout === 'number' && packet.timeout > 0
      ? Math.min(packet.timeout, 60_000) : 6_000
    const response = await fetch(target, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await readBoundedBody(response)
    const responseHeaderNames = [...response.headers.keys()].sort()
    const responseHeadersObj = {}
    for (const key of safeResponseHeaders) {
      const value = response.headers.get(key)
      if (value) responseHeadersObj[key] = value
    }
    log('upstream_request', {
      id: packet.id,
      phase,
      method,
      path: target.pathname,
      queryKeys: queryKeys.length ? queryKeys : undefined,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      customUserAgent: !uaCompared && forwardedHeaders.includes('user-agent'),
      scriptHeaders: scriptHeaderNames.sort(),
      forwardedHeaders: forwardedHeaders.sort(),
      uaMode: uaCompared ? 'node_default' : undefined,
      requestBytes: body ? Buffer.byteLength(body) : 0,
      responseBytes: raw.length,
      responseHeaders: responseHeaderNames,
      hasSetCookie: response.headers.has('set-cookie'),
      cacheControl: response.headers.get('cache-control') ?? undefined,
      contentType: response.headers.get('content-type')?.split(';', 1)[0],
      requestShape: payloadShape(packet.data),
      responseShape: target.pathname.startsWith('/lx/') ? jsonShape(raw) : undefined,
    })
    writeJson(stream, {
      id: packet.id,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeadersObj,
      raw: raw.toString('base64'),
    })
  } catch {
    log('upstream_request', {
      id: packet.id,
      phase,
      method,
      path: target.pathname,
      queryKeys: queryKeys.length ? queryKeys : undefined,
      outcome: 'transport_error',
    })
    writeJson(stream, { id: packet.id, failed: true })
  }
}

function encodeRequestBody(method, packet) {
  if (method === 'GET' || method === 'HEAD') return undefined
  if (packet.bodyKind === 'form' && packet.data && typeof packet.data === 'object') {
    return new URLSearchParams(packet.data).toString()
  }
  if (typeof packet.data === 'string') return packet.data
  if (packet.data !== undefined) return JSON.stringify(packet.data)
  return undefined
}

function jsonShape(raw) {
  const payload = parseJson(raw)
  return payload === undefined ? 'non-json' : payloadShape(payload)
}

function parseJson(raw) {
  try { return JSON.parse(raw) } catch { return undefined }
}

function payloadShape(value, depth = 0) {
  if (value === undefined) return undefined
  if (typeof value === 'string') return { type: 'string', length: value.length }
  if (value === null) return 'null'
  if (Array.isArray(value)) return { type: 'array', length: value.length }
  if (typeof value !== 'object' || depth >= 2) return typeof value
  return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, field], index) =>
    [knownPayloadFields.has(key) ? key : 'field' + (index + 1), payloadShape(field, depth + 1)]))
}

function httpsUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url
  } catch {
    return undefined
  }
}

async function readBoundedBody(response) {
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength
    if (bytes > maxBytes) throw new Error('Response exceeds the probe limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function checkMedia(media, offset) {
  try {
    const response = await fetch(media, {
      headers: { range: 'bytes=' + offset + '-' + (offset + 4095), 'user-agent': 'Mozilla/5.0' },
      redirect: 'error', signal: AbortSignal.timeout(6_000),
    })
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]
    const contentRangeMatches = response.headers.get('content-range')?.startsWith('bytes ' + offset + '-') ?? false
    const audio = contentType?.startsWith('audio/') ?? false
    const reader = response.body?.getReader()
    const hash = createHash('sha256')
    let bytes = 0
    try {
      while (reader && bytes < 4096) {
        const { done, value } = await reader.read()
        if (done) break
        const sample = value.subarray(0, 4096 - bytes)
        hash.update(sample)
        bytes += sample.byteLength
      }
    } finally {
      await reader?.cancel().catch(() => {})
    }
    log('media_range', { offset, status: response.status, contentRangeMatches, audio, bytes })
    if (response.status === 206 && contentRangeMatches && audio && bytes === 4096) return hash.digest('hex')
  } catch {
    log('media_range', { offset, outcome: 'transport_error' })
    return false
  }
}

// The runner has no network. It mirrors LX Desktop's userApi preload callbacks and passes requests to the host over stdin/stdout.
function runSource() {
  let sequence = 0
  let isInitedApi = false
  let isShowedUpdateAlert = false
  const pending = new Map()
  const input = createInterface({ input: process.stdin })
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  input.once('line', first => {
    const { script, quality, samples, repeat, idleMs, betweenMs, trace } = JSON.parse(first)
    let requestHandler
    let requestHandlerReceiver
    const events = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }
    const eventNames = Object.values(events)
    const emitEvent = (name, details) => writeJson(process.stdout, { kind: 'lx_event', name, details })
    const emitUtil = (op, meta) => writeJson(process.stdout, { kind: 'lx_util', op, meta })

    const trackedSetTimeout = (fn, delay = 0, ...args) => {
      if (trace) writeJson(process.stdout, { kind: 'lx_timer', api: 'setTimeout', delayMs: Number(delay) || 0 })
      return setTimeout(fn, delay, ...args)
    }
    const trackedSetInterval = (fn, delay = 0, ...args) => {
      if (trace) writeJson(process.stdout, { kind: 'lx_timer', api: 'setInterval', delayMs: Number(delay) || 0 })
      return setInterval(fn, delay, ...args)
    }

    const context = createContext({
      Buffer, URL, URLSearchParams,
      setTimeout: trackedSetTimeout, clearTimeout,
      setInterval: trackedSetInterval, clearInterval,
      window: undefined,
      console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      navigator: { userAgent: 'LX Desktop local probe' },
    })
    context.window = context
    context.self = context

    const finish = (attempt, url, error) => writeJson(process.stdout, { kind: 'result', attempt, url, error })
    const scriptMeta = Object.fromEntries(
      [...script.slice(0, 1000).matchAll(/@([a-z]+)\s+([^\r\n]+)/g)].map(match => [match[1], match[2].trim()]),
    )

    context.lx = {
      EVENT_NAMES: events,
      env: 'desktop',
      version: '2.0.0',
      currentScriptInfo: {
        name: scriptMeta.name,
        description: scriptMeta.description,
        version: scriptMeta.version,
        author: scriptMeta.author,
        homepage: scriptMeta.homepage,
        rawScript: script,
      },
      on(name, handler) {
        if (!eventNames.includes(name)) return Promise.reject(new Error('The event is not supported: ' + name))
        if (name === events.request) {
          requestHandler = handler
          emitEvent('on:request', { registered: typeof handler === 'function' })
          return Promise.resolve()
        }
        return Promise.reject(new Error('The event is not supported: ' + name))
      },
      async send(name, data) {
        if (!eventNames.includes(name)) throw new Error('The event is not supported: ' + name)
        if (name === events.updateAlert) {
          if (isShowedUpdateAlert) throw new Error('The update alert can only be called once.')
          isShowedUpdateAlert = true
          emitEvent('updateAlert', {
            hasLog: typeof data?.log === 'string' && data.log.length > 0,
            hasUpdateUrl: typeof data?.updateUrl === 'string' && data.updateUrl.length > 0,
          })
          return
        }
        if (name !== events.inited) throw new Error('Unknown event name: ' + name)
        if (isInitedApi) throw new Error('Script is inited')
        if (!data?.sources || typeof data.sources !== 'object') {
          throw new Error('Missing required parameter init info')
        }
        isInitedApi = true
        requestHandlerReceiver = this

        const sources = Object.create(null)
        for (const [key, value] of Object.entries(data.sources)) {
          if (value?.type === 'music') {
            sources[key] = {
              type: value.type,
              actions: Array.isArray(value.actions) ? value.actions : [],
              qualitys: Array.isArray(value.qualitys) ? value.qualitys : [],
            }
          }
        }
        const txSource = sources.tx
        const supported = Boolean(txSource?.actions?.includes('musicUrl') && txSource.qualitys?.includes(quality))
        writeJson(process.stdout, { kind: 'init', supported, sources })

        ;(async () => {
          if (idleMs > 0) await sleep(idleMs)
          for (let attempt = 1; attempt <= repeat; attempt++) {
            if (attempt > 1 && betweenMs > 0) await sleep(betweenMs)
            writeJson(process.stdout, { kind: 'resolve_start', attempt })
            try {
              const musicInfo = samples[(attempt - 1) % samples.length]
              const result = supported && requestHandler
                ? await requestHandler.call(requestHandlerReceiver, { source: 'tx', action: 'musicUrl', info: { type: quality, musicInfo } })
                : undefined
              const url = typeof result === 'string' && result.length <= 2048 && /^https?:\/\//i.test(result)
                ? result
                : undefined
              finish(attempt, url)
            } catch (err) {
              finish(attempt, undefined, err instanceof Error ? err.message.slice(0, 120) : 'request_failed')
            }
          }
        })()
      },
      request(url, { method = 'GET', timeout, headers, body, form, formData } = {}, callback) {
        const id = ++sequence
        pending.set(id, { callback, receiver: this })
        let data = body
        let bodyKind = 'json'
        if (body !== undefined) {
          data = body
        } else if (form !== undefined) {
          data = form
          bodyKind = 'form'
        } else if (formData !== undefined) {
          data = formData
          bodyKind = 'formData'
        }
        writeJson(process.stdout, {
          kind: 'request',
          id,
          url: String(url),
          method: String(method).toUpperCase(),
          timeout: typeof timeout === 'number' ? timeout : undefined,
          headers,
          bodyKind,
          data,
        })
        return () => pending.delete(id)
      },
      utils: {
        crypto: {
          aesEncrypt(data, mode, key, iv) {
            const cipher = createCipheriv(mode, key, iv)
            const out = Buffer.concat([cipher.update(data), cipher.final()])
            emitUtil('crypto.aesEncrypt', { mode: String(mode), inBytes: Buffer.byteLength(data), outBytes: out.length })
            return out
          },
          rsaEncrypt(data, key) {
            const out = publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(128 - data.length), data]))
            emitUtil('crypto.rsaEncrypt', { inBytes: data.length, outBytes: out.length })
            return out
          },
          randomBytes(size) {
            emitUtil('crypto.randomBytes', { size })
            return randomBytes(size)
          },
          md5(data) {
            emitUtil('crypto.md5', { inBytes: Buffer.byteLength(data) })
            return createHash('md5').update(data).digest('hex')
          },
        },
        buffer: {
          from(...args) {
            const buf = Buffer.from(...args)
            emitUtil('buffer.from', { outBytes: buf.length })
            return buf
          },
          bufToString(buf, format) {
            const out = Buffer.from(buf, 'binary').toString(format)
            emitUtil('buffer.bufToString', { format: String(format), outLength: out.length })
            return out
          },
        },
        zlib: {
          inflate: async buf => {
            const out = await promisify(inflate)(buf)
            emitUtil('zlib.inflate', { inBytes: buf.length, outBytes: out.length })
            return out
          },
          deflate: async data => {
            const out = await promisify(deflate)(data)
            emitUtil('zlib.deflate', { inBytes: Buffer.byteLength(data), outBytes: out.length })
            return out
          },
        },
      },
    }

    try {
      runInContext(script, context, { timeout: 2500 })
    } catch (err) {
      emitEvent('script_error', { message: err instanceof Error ? err.message.slice(0, 120) : 'vm_error' })
      finish(1, undefined, 'script_execution_failed')
    }

    input.on('line', line => {
      const packet = JSON.parse(line)
      const request = pending.get(packet.id)
      pending.delete(packet.id)
      if (!request) return
      const { callback, receiver } = request
      if (packet.failed) {
        callback.call(receiver, new Error('Transport unavailable'), null, null)
        return
      }
      const raw = Buffer.from(packet.raw, 'base64')
      let body = raw.toString('utf8')
      try { body = JSON.parse(body) } catch {}
      callback.call(receiver, null, {
        statusCode: packet.status,
        statusMessage: packet.statusText,
        headers: packet.headers,
        bytes: raw.length,
        raw,
        body,
      }, body)
    })
    input.once('close', () => process.exit(0))
  })
}
