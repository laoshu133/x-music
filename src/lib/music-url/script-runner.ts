import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import type { MusicUrlCandidate } from '@/lib/music-url/candidates'

const maxScriptBytes = 512_000
const maxHttpBytes = 512_000
const initTimeoutMs = 15_000
const resolveTimeoutMs = 20_000
const defaultIdleMs = 10 * 60 * 1000
const defaultMaxAgeMs = 30 * 60 * 1000
const needleUserAgent = 'Needle/3.2.0 (Node.js ' + process.version + '; ' + process.platform + ' ' + process.arch + ')'
const allowedForwardHeaders = new Set(['content-type', 'accept', 'user-agent'])
const safeResponseHeaders = ['content-type', 'cache-control', 'content-length', 'date', 'etag']
const relayMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

interface ScriptSourceCapability {
  type?: string
  actions: string[]
  qualitys: string[]
}

interface HttpRequestPacket {
  kind: 'http_request'
  id: number
  url: string
  method: string
  timeout?: number
  headers?: Record<string, string>
  bodyKind?: 'json' | 'form' | 'formData'
  data?: unknown
}

type RunnerOutputPacket =
  | HttpRequestPacket
  | { kind: 'inited'; sources?: Record<string, ScriptSourceCapability> }
  | { kind: 'init_error'; message?: string }
  | { kind: 'resolve_result'; reqId: number; ok: boolean; url?: string; error?: string }

interface PendingResolve {
  resolve: (url: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface RunnerTransport {
  input: Readable
  output: Writable
  close(): void
  onClose(callback: (reason: string) => void): void
}

export class LxScriptUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LxScriptUnavailableError'
  }
}

class LxScriptSessionError extends Error {}

class LxScriptRunnerSession {
  readonly scriptUrl: string
  readonly origin: string
  readonly allowedRoutes: ReadonlySet<string>
  readonly createdAt = Date.now()
  readonly expiresAt: number
  sources: Record<string, ScriptSourceCapability> = {}
  private closedError: Error | undefined

  private readonly transport: RunnerTransport
  private readonly pendingResolves = new Map<number, PendingResolve>()
  private resolveSeq = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly idleMs: number

  constructor(
    scriptUrl: string,
    sourceUrl: URL,
    transport: RunnerTransport,
    idleMs: number,
    maxAgeMs: number,
  ) {
    this.scriptUrl = scriptUrl
    this.origin = sourceUrl.origin
    this.allowedRoutes = new Set([
      `GET ${sourceUrl.pathname}`,
      'GET /script/lxmusic',
      'POST /lx/init',
      'POST /lx/url',
      ...additionalAllowedRoutes(sourceUrl),
    ])
    this.transport = transport
    this.idleMs = idleMs
    this.expiresAt = this.createdAt + maxAgeMs
  }

  get dead(): boolean {
    return this.closedError !== undefined
  }

  touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.dead || this.pendingResolves.size > 0) return
    this.idleTimer = setTimeout(() => {
      this.destroy('idle_timeout')
    }, this.idleMs)
    this.idleTimer.unref()
  }

  supports(source: string, quality: MusicQuality): boolean {
    const entry = this.sources[source]
    return Object.hasOwn(this.sources, source)
      && entry.actions.includes('musicUrl') && entry.qualitys.includes(quality)
  }

  send(packet: Record<string, unknown>): void {
    if (this.dead) return
    if (!this.transport.output.writable) {
      this.destroy('transport_not_writable', true)
      return
    }
    const line = JSON.stringify(packet) + '\n'
    this.transport.output.write(line, error => {
      if (error) this.destroy('transport_write_failed', true)
    })
  }

  resolveTrack(
    candidate: MusicUrlCandidate,
    musicInfo: MusicInfo,
    quality: MusicQuality,
  ): Promise<string> {
    if (this.closedError) return Promise.reject(this.closedError)
    const reqId = ++this.resolveSeq
    const songId = candidate.source === 'tx' ? readNumericSongId(musicInfo.raw) : undefined
    const matchedSong = candidate.platformSong
    const metadata = matchedSong ?? musicInfo
    const qualityHash = matchedSong?.qualityHashes?.[quality]

    return new Promise<string>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingResolves.delete(reqId)
        this.touch()
        rejectPromise(new Error('LX script runner resolve timed out'))
      }, resolveTimeoutMs)
      timer.unref()

      this.pendingResolves.set(reqId, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      })
      this.touch()

      this.send({
        kind: 'resolve',
        reqId,
        source: candidate.source,
        quality,
        musicInfo: {
          source: candidate.source,
          songmid: candidate.musicId,
          strMediaMid: candidate.musicId,
          songId,
          name: metadata.name,
          singer: metadata.singer,
          albumName: metadata.albumName,
          albumId: metadata.albumId,
          interval: metadata.interval,
          hash: matchedSong?.hash,
          albumAudioId: matchedSong?.albumAudioId,
          copyrightId: matchedSong?.copyrightId,
          types: [{ type: quality, hash: qualityHash }],
          _types: { [quality]: { hash: qualityHash } },
          typeUrl: {},
        },
      })
    })
  }

  handleResolveResult(packet: { reqId: number; ok: boolean; url?: string; error?: string }): void {
    const pending = this.pendingResolves.get(packet.reqId)
    if (!pending) return
    this.pendingResolves.delete(packet.reqId)
    clearTimeout(pending.timer)
    this.touch()
    if (packet.ok && packet.url) {
      pending.resolve(packet.url)
      return
    }
    const message = packet.error || 'LX script did not return a URL'
    if (isTrackUnavailableErrorMessage(message)) {
      pending.reject(new LxScriptUnavailableError(message))
      return
    }
    pending.reject(new Error(message))
  }

  destroy(reason: string, transportFailed = false): void {
    if (this.dead) return
    const message = `LX script runner closed: ${reason}`
    const error = transportFailed ? new LxScriptSessionError(message) : new Error(message)
    this.closedError = error
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    for (const [reqId, pending] of this.pendingResolves) {
      this.pendingResolves.delete(reqId)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.transport.close()
  }
}

let activeSession: LxScriptRunnerSession | undefined
let initInFlight: { scriptUrl: string; promise: Promise<LxScriptRunnerSession> } | undefined
let exitHookRegistered = false

export async function resolveMusicUrlViaScript(
  scriptUrl: string,
  candidate: MusicUrlCandidate,
  musicInfo: MusicInfo,
  quality: MusicQuality,
  options?: { preloadedScript?: string },
): Promise<{ url: string }> {
  let session = await getOrCreateSession(scriptUrl, options?.preloadedScript)
  if (!session.supports(candidate.source, quality)) {
    throw new LxScriptUnavailableError(`LX script does not support ${candidate.source} ${quality}`)
  }

  try {
    const url = await session.resolveTrack(candidate, musicInfo, quality)
    return { url }
  } catch (error) {
    if (!(error instanceof LxScriptSessionError)) throw error
    // Transport failures already closed this session. Concurrent callers share the replacement.
    if (activeSession === session) activeSession = undefined
    session = await getOrCreateSession(scriptUrl)
    if (!session.supports(candidate.source, quality)) {
      throw new LxScriptUnavailableError(`LX script does not support ${candidate.source} ${quality}`)
    }
    const url = await session.resolveTrack(candidate, musicInfo, quality)
    return { url }
  }
}

export function shutdownLxScriptRunner(): void {
  initInFlight = undefined
  if (activeSession) {
    activeSession.destroy('shutdown')
    activeSession = undefined
  }
}

async function getOrCreateSession(
  scriptUrl: string,
  preloadedScript?: string,
): Promise<LxScriptRunnerSession> {
  if (
    activeSession
    && activeSession.scriptUrl === scriptUrl
    && !activeSession.dead
    && Date.now() < activeSession.expiresAt
  ) {
    return activeSession
  }

  if (initInFlight?.scriptUrl === scriptUrl) {
    return initInFlight.promise
  }

  if (activeSession) {
    activeSession.destroy('replaced')
    activeSession = undefined
  }

  const promise = startSession(scriptUrl, preloadedScript)
  const entry = { scriptUrl, promise }
  initInFlight = entry

  try {
    const session = await promise
    if (initInFlight === entry) {
      activeSession = session
      initInFlight = undefined
    } else {
      session.destroy('superseded')
    }
    return session
  } catch (error) {
    if (initInFlight === entry) initInFlight = undefined
    throw error
  }
}

async function startSession(
  scriptUrl: string,
  preloadedScript?: string,
): Promise<LxScriptRunnerSession> {
  const sourceUrl = parseHttpUrl(scriptUrl)
  if (!sourceUrl) throw new Error('LX_MUSIC_SOURCE_SCRIPT is not a valid HTTP(S) URL')

  let script = preloadedScript
  if (!script) {
    const scriptResponse = await fetch(sourceUrl, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    if (!scriptResponse.ok) {
      throw new Error(`LX script download failed with HTTP ${scriptResponse.status}`)
    }
    const scriptBuffer = await readBoundedBody(scriptResponse, maxScriptBytes)
    script = scriptBuffer.toString('utf8')
  }

  const idleMs = positiveEnvInt('LX_SCRIPT_RUNNER_IDLE_MS', defaultIdleMs)
  const maxAgeMs = positiveEnvInt('LX_SCRIPT_RUNNER_MAX_AGE_MS', defaultMaxAgeMs)

  registerExitHook()

  const transport = createRunnerTransport()
  const session = new LxScriptRunnerSession(scriptUrl, sourceUrl, transport, idleMs, maxAgeMs)

  return new Promise<LxScriptRunnerSession>((resolveSession, rejectSession) => {
    let settled = false
    const initTimer = setTimeout(() => {
      if (settled) return
      settled = true
      session.destroy('init_timeout')
      rejectSession(new Error('LX script runner initialization timed out'))
    }, initTimeoutMs)
    initTimer.unref()

    const failInit = (message: string) => {
      if (settled) return
      settled = true
      clearTimeout(initTimer)
      session.destroy(message)
      rejectSession(new Error(message))
    }

    const handleClose = (reason: string) => {
      if (!settled) {
        failInit(`LX script runner exited before init (${reason})`)
      } else {
        session.destroy(reason, true)
        if (activeSession === session) activeSession = undefined
      }
    }
    transport.onClose(handleClose)

    const rl = createInterface({ input: transport.input })
    rl.on('error', () => handleClose('transport_read_failed'))
    rl.on('line', line => {
      let packet: RunnerOutputPacket
      try {
        packet = JSON.parse(line) as RunnerOutputPacket
      } catch {
        return
      }

      if (packet?.kind === 'http_request') {
        void proxyScriptHttpRequest(session, packet)
        return
      }

      if (packet?.kind === 'inited') {
        if (settled) return
        settled = true
        clearTimeout(initTimer)
        session.sources = packet.sources ?? {}
        session.touch()
        resolveSession(session)
        return
      }

      if (packet?.kind === 'init_error') {
        failInit(`LX script init error: ${packet.message || 'unknown'}`)
        return
      }

      if (packet?.kind === 'resolve_result') {
        session.handleResolveResult(packet)
      }
    })

    session.send({ kind: 'init', script })
  })
}

function createRunnerTransport(): RunnerTransport {
  const socketPath = process.env.LX_SCRIPT_RUNNER_SOCKET?.trim()
  if (socketPath) {
    const socket = createConnection(socketPath)
    return {
      input: socket,
      output: socket,
      close: () => socket.destroy(),
      onClose(callback) {
        socket.on('error', () => callback('obscura_socket_error'))
        socket.once('close', () => callback('obscura_socket_closed'))
      },
    }
  }

  const child = spawn(process.execPath, ['--permission', '--max-old-space-size=96', resolveRunnerScriptPath()], {
    env: {} as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return {
    input: child.stdout,
    output: child.stdin,
    close() {
      child.stdin.destroy()
      child.kill('SIGKILL')
    },
    onClose(callback) {
      child.on('error', () => callback('subprocess_error'))
      child.stdin.on('error', () => callback('subprocess_stdin_error'))
      child.once('exit', (code, signal) => callback(`child_exit_${code ?? signal ?? 'unknown'}`))
    },
  }
}

async function proxyScriptHttpRequest(
  session: LxScriptRunnerSession,
  packet: HttpRequestPacket,
): Promise<void> {
  const target = parseHttpUrl(packet.url)
  const method = String(packet.method || 'GET').toUpperCase()
  const routeKey = target ? `${method} ${target.pathname}` : ''

  if (!target || target.origin !== session.origin || !session.allowedRoutes.has(routeKey)) {
    console.warn(JSON.stringify({
      event: 'lx_script_request_blocked',
      reason: 'blocked_by_allowlist',
      method: relayMethods.has(method) ? method : 'OTHER',
      detail: !target ? 'invalid_url' : target.origin !== session.origin ? 'origin_mismatch' : 'route_not_allowed',
    }))
    session.send({ kind: 'http_response', id: packet.id, failed: true, error: 'blocked_by_allowlist' })
    return
  }

  try {
    const headers = new Headers({ 'user-agent': needleUserAgent, accept: '*/*' })
    if (packet.headers) {
      for (const [name, value] of new Headers(packet.headers)) {
        if (allowedForwardHeaders.has(name)) headers.set(name, value)
      }
    }

    const body = encodeBody(method, packet)
    if (body && Buffer.byteLength(body) > maxHttpBytes) {
      throw new Error('request_body_too_large')
    }

    const timeoutMs = typeof packet.timeout === 'number' && packet.timeout > 0
      ? Math.min(packet.timeout, 15_000)
      : 10_000

    const response = await fetch(target, {
      method,
      headers,
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })

    const raw = await readBoundedBody(response, maxHttpBytes)
    const responseHeaders: Record<string, string> = {}
    for (const key of safeResponseHeaders) {
      const value = response.headers.get(key)
      if (value) responseHeaders[key] = value
    }

    session.send({
      kind: 'http_response',
      id: packet.id,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      raw: raw.toString('base64'),
    })
  } catch (error) {
    session.send({
      kind: 'http_response',
      id: packet.id,
      failed: true,
      error: error instanceof Error ? error.message.slice(0, 120) : 'transport_error',
    })
  }
}

function additionalAllowedRoutes(sourceUrl: URL): string[] {
  const configured = process.env.LX_SCRIPT_RUNNER_ALLOWED_ROUTES?.trim()
  if (!configured) return []
  const routes: string[] = []
  for (const entry of configured.split(/[,\n]/)) {
    const match = /^([A-Z]+)\s+(\/[^\s?#\\]*)$/i.exec(entry.trim())
    if (!match) continue
    const [, configuredMethod, path] = match
    const method = configuredMethod.toUpperCase()
    if (!relayMethods.has(method) || path.startsWith('//')) continue
    const target = URL.parse(path, sourceUrl.origin)
    if (target?.origin === sourceUrl.origin && target.pathname === path) routes.push(`${method} ${path}`)
  }
  return routes
}

function encodeBody(method: string, packet: HttpRequestPacket): string | undefined {
  if (method === 'GET' || method === 'HEAD') return undefined
  if (packet.bodyKind === 'form' && packet.data && typeof packet.data === 'object') {
    return new URLSearchParams(packet.data as Record<string, string>).toString()
  }
  if (typeof packet.data === 'string') return packet.data
  if (packet.data !== undefined) return JSON.stringify(packet.data)
  return undefined
}

function resolveRunnerScriptPath(): string {
  const cwdCandidate = resolve(process.cwd(), 'scripts', 'lx-source-runner.mjs')
  if (existsSync(cwdCandidate)) return cwdCandidate
  return fileURLToPath(new URL('../../../scripts/lx-source-runner.mjs', import.meta.url))
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return url
    }
  } catch {
    return undefined
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > limit) {
      await reader.cancel().catch(() => undefined)
      throw new Error('response_body_too_large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function readNumericSongId(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  for (const key of ['songId', 'songid', 'song_id', 'id']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
    if (typeof value === 'string' && /^[1-9]\d{0,11}$/.test(value)) return Number(value)
  }
  return undefined
}

function isTrackUnavailableErrorMessage(value: string): boolean {
  const normalized = value.toLowerCase()
  return value.includes('ERR无版权')
    || value.includes('无版权')
    || value.includes('未获取到URL')
    || value.includes('未获取到 URL')
    || normalized.includes('no copyright')
    || normalized.includes('copyright unavailable')
    || normalized.includes('did not return a url')
    || normalized.includes('does not support')
}

function positiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function registerExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    shutdownLxScriptRunner()
  })
}
