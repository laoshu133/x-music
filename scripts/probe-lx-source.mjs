import { spawn } from 'node:child_process'
import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { createContext, runInContext } from 'node:vm'
import { deflate, inflate } from 'node:zlib'

const maxBytes = 512_000
const defaultImage = 'node:24-alpine'
const allowedRequests = new Set(['GET /script/lxmusic', 'POST /lx/init', 'POST /lx/url'])
const needleUserAgent = 'Needle/3.2.0 (Node.js ' + process.version + '; ' + process.platform + ' ' + process.arch + ')'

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
    'songmid': { type: 'string' },
    'song-id': { type: 'string' },
    'quality': { type: 'string', default: '320k' },
    'image': { type: 'string', default: defaultImage },
    'media-host': { type: 'string' },
    'help': { type: 'boolean' },
  } })
  if (options.help) {
    process.stdout.write('node --env-file=.env scripts/probe-lx-source.mjs --songmid MID [--song-id ID] [--quality 320k] [--media-host HOST] [--image IMAGE]\n')
    return
  }
  if (!/^[a-z0-9]{14}$/i.test(options.songmid ?? '')
      || (options['song-id'] && !/^[1-9]\d{0,11}$/.test(options['song-id']))
      || !['128k', '320k', 'flac', 'flac24bit'].includes(options.quality)) {
    log('probe_failed', { reason: 'invalid_sample', hint: 'Run with --help for arguments.' })
    process.exitCode = 1
    return
  }
  const source = httpsUrl(process.env.LX_MUSIC_SOURCE_SCRIPT)
  if (!source) {
    log('probe_failed', { reason: 'missing_or_invalid_LX_MUSIC_SOURCE_SCRIPT' })
    process.exitCode = 1
    return
  }

  const download = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(6_000) })
  log('script_download', { origin: source.origin, status: download.status })
  if (!download.ok) throw new Error('Source download failed')
  const script = await readBoundedBody(download)
  const container = spawn('docker', [
    'run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--user', '65534:65534', '--pids-limit', '32', '--memory', '256m',
    '--mount', 'type=bind,src=' + fileURLToPath(import.meta.url) + ',dst=/probe.mjs,readonly',
    '--entrypoint', 'timeout', '--', options.image, '30s', 'node', '/probe.mjs', '--runner',
  ], { stdio: ['pipe', 'pipe', 'ignore'] })
  const exit = new Promise(resolve => {
    container.once('error', () => resolve(1))
    container.once('close', resolve)
  })
  container.stdin.on('error', () => {})
  writeJson(container.stdin, {
    script: script.toString('utf8'),
    quality: options.quality,
    musicInfo: {
      source: 'tx', songmid: options.songmid, strMediaMid: options.songmid,
      songId: options['song-id'] ? Number(options['song-id']) : undefined,
      types: [{ type: options.quality }], _types: { [options.quality]: {} }, typeUrl: {},
    },
  })

  let requests = 0
  let passed = false
  for await (const line of createInterface({ input: container.stdout })) {
    const packet = JSON.parse(line)
    if (packet.kind === 'request') {
      requests++
      await forwardRequest(packet, source.origin, requests, container.stdin)
    } else if (packet.kind === 'init') {
      log('source_ready', { supported: packet.supported === true, quality: options.quality })
    } else if (packet.kind === 'result') {
      const media = httpsUrl(packet.url)
      log('music_url', { ok: Boolean(media), cdnHost: media?.hostname, reason: media ? undefined : 'source_rejected_request' })
      passed = Boolean(media)
      if (media && options['media-host']) {
        passed = media.hostname === options['media-host'] && await checkMedia(media)
        if (media.hostname !== options['media-host']) log('media_skipped', { reason: 'host_mismatch' })
      }
      container.stdin.end()
    }
  }
  const status = await exit
  if (!passed || status !== 0) {
    log('probe_failed', { reason: status === 0 ? 'music_url_unavailable' : 'isolated_runner_failed', status })
    process.exitCode = 1
  }
}

async function forwardRequest(packet, origin, requests, stream) {
  const target = httpsUrl(packet.url)
  const method = packet.method
  if (!target || target.origin !== origin || requests > 6 || !allowedRequests.has(method + ' ' + target.pathname)) {
    log('request_blocked', { reason: 'outside_probe_routes' })
    writeJson(stream, { id: packet.id, failed: true })
    return
  }

  const started = performance.now()
  try {
    const headers = new Headers({ 'user-agent': needleUserAgent, accept: '*/*' })
    const scriptHeaders = []
    for (const [name, value] of new Headers(packet.headers)) {
      if (!['content-type', 'accept', 'user-agent'].includes(name)) continue
      scriptHeaders.push(name)
      headers.set(name, value)
    }
    const body = method === 'POST' ? JSON.stringify(packet.data) : undefined
    if (body && Buffer.byteLength(body) > maxBytes) throw new Error('Request exceeds the probe limit')
    const response = await fetch(target, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(6_000) })
    const raw = await readBoundedBody(response)
    log('upstream_request', {
      method, path: target.pathname, status: response.status, durationMs: Math.round(performance.now() - started),
      customUserAgent: scriptHeaders.includes('user-agent'), scriptHeaders,
    })
    writeJson(stream, {
      id: packet.id, status: response.status, statusText: response.statusText,
      headers: { 'content-type': response.headers.get('content-type') ?? '' }, raw: raw.toString('base64'),
    })
  } catch {
    log('upstream_request', { method, path: target.pathname, outcome: 'transport_error' })
    writeJson(stream, { id: packet.id, failed: true })
  }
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

async function checkMedia(media) {
  try {
    const response = await fetch(media, {
      headers: { range: 'bytes=0-4095', 'user-agent': 'Mozilla/5.0' },
      redirect: 'error', signal: AbortSignal.timeout(6_000),
    })
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]
    const reader = response.body?.getReader()
    const firstChunk = await reader?.read()
    await reader?.cancel().catch(() => {})
    const audio = contentType?.startsWith('audio/') ?? false
    log('media_range', { status: response.status, audio, bytes: Math.min(firstChunk?.value?.byteLength ?? 0, 4096) })
    return response.status === 206 && audio && Boolean(firstChunk?.value?.byteLength)
  } catch {
    log('media_range', { outcome: 'transport_error' })
    return false
  }
}

// The runner has no network. It exposes the LX preload callbacks and passes requests to the host over stdin/stdout.
function runSource() {
  let sequence = 0
  const pending = new Map()
  const input = createInterface({ input: process.stdin })
  input.once('line', first => {
    const { script, quality, musicInfo } = JSON.parse(first)
    let requestHandler
    const events = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }
    const context = createContext({
      Buffer, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
      window: undefined, console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      navigator: { userAgent: 'LX Desktop local probe' },
    })
    context.window = context
    context.self = context
    const finish = url => writeJson(process.stdout, { kind: 'result', url })
    context.lx = {
      EVENT_NAMES: events, env: 'desktop', version: '2.0.0',
      currentScriptInfo: { ...Object.fromEntries([...script.slice(0, 1000).matchAll(/@([a-z]+)\s+([^\r\n]+)/g)].map(match =>
        [match[1], match[2].trim()])), rawScript: script },
      on(name, handler) {
        if (name === events.request) requestHandler = handler
        return Promise.resolve()
      },
      async send(name, data) {
        if (name !== events.inited) return
        const source = data?.sources?.tx
        const supported = source?.actions?.includes('musicUrl') && source.qualitys?.includes(quality)
        writeJson(process.stdout, { kind: 'init', supported })
        queueMicrotask(async () => {
          try {
            finish(supported && requestHandler ? await requestHandler({ source: 'tx', action: 'musicUrl', info: { type: quality, musicInfo } }) : undefined)
          } catch {
            finish()
          }
        })
      },
      request(url, { method = 'GET', headers, body }, callback) {
        const id = ++sequence
        pending.set(id, callback)
        writeJson(process.stdout, { kind: 'request', id, url: String(url), method: method.toUpperCase(), headers, data: body })
        return () => pending.delete(id)
      },
      utils: {
        crypto: {
          aesEncrypt(data, mode, key, iv) {
            const cipher = createCipheriv(mode, key, iv)
            return Buffer.concat([cipher.update(data), cipher.final()])
          },
          rsaEncrypt(data, key) {
            return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(128 - data.length), data]))
          },
          randomBytes,
          md5: data => createHash('md5').update(data).digest('hex'),
        },
        buffer: { from: (...args) => Buffer.from(...args), bufToString: (buf, format) => Buffer.from(buf, 'binary').toString(format) },
        zlib: { inflate: promisify(inflate), deflate: promisify(deflate) },
      },
    }
    try {
      runInContext(script, context, { timeout: 2500 })
    } catch {
      finish()
    }

    input.on('line', line => {
      const packet = JSON.parse(line)
      const callback = pending.get(packet.id)
      pending.delete(packet.id)
      if (!callback) return
      if (packet.failed) {
        callback(new Error('Transport unavailable'), null, null)
        return
      }
      const raw = Buffer.from(packet.raw, 'base64')
      let body = raw.toString('utf8')
      try { body = JSON.parse(body) } catch {}
      callback(null, { statusCode: packet.status, statusMessage: packet.statusText, headers: packet.headers, bytes: raw.length, raw, body }, body)
    })
    input.once('close', () => process.exit(0))
  })
}
