import fs from 'node:fs'
import path from 'node:path'
import { appConfig } from '@/lib/config'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicQuality } from '@/lib/types'

export interface WebdavSyncedMedia {
  relativePath: string
  uploadedPaths: string[]
}

export interface WebdavPlaybackCandidate {
  quality: MusicQuality
  relativePath: string
}

export async function existingWebdavSyncedMedia(input: {
  relativePath: string
  account?: AccountRecord
}): Promise<WebdavSyncedMedia | undefined> {
  const dsn = input.account?.webdavDsn
  if (!dsn) return undefined

  const relativePath = input.relativePath.replaceAll('\\', '/').replace(/^\/+/, '')
  const normalizedPath = path.posix.normalize(relativePath)
  if (!normalizedPath || normalizedPath === '.' || normalizedPath.startsWith('../') || path.posix.isAbsolute(normalizedPath)) {
    return undefined
  }

  const config = parseWebdavDsn(dsn)
  if (!(await remoteFileExists(config, normalizedPath, 30000))) return undefined
  return {
    relativePath: normalizedPath,
    uploadedPaths: [],
  }
}

export class WebdavWriteUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebdavWriteUnavailableError'
  }
}

interface WebdavConfig {
  baseUrl: URL
  authHeader?: string
}

export async function syncMediaFilesToWebdav(input: {
  finalPath: string
  lyricsPath?: string
  coverPath?: string
  account?: AccountRecord
}): Promise<WebdavSyncedMedia | undefined> {
  const dsn = input.account?.webdavDsn
  if (!dsn) return undefined

  const relativeFinalPath = relativeMusicPath(input.finalPath)
  const files = [
    input.finalPath,
    input.lyricsPath,
    input.coverPath,
  ].filter((filePath): filePath is string => Boolean(filePath && fs.existsSync(filePath)))

  const config = parseWebdavDsn(dsn)
  const uploadedPaths: string[] = []
  const createdDirectories = new Set<string>()

  if (await remoteFileExists(config, relativeFinalPath, 30000)) {
    return {
      relativePath: toPosixPath(relativeFinalPath),
      uploadedPaths,
    }
  }

  for (const filePath of files) {
    const relativePath = relativeMusicPath(filePath)
    await ensureRemoteDirectories(config, path.dirname(relativePath), createdDirectories, 30000)
    await putFile(config, relativePath, filePath, 30000)
    uploadedPaths.push(relativePath)
  }

  return {
    relativePath: toPosixPath(relativeFinalPath),
    uploadedPaths,
  }
}

export async function streamWebdavMedia(input: {
  candidate: WebdavPlaybackCandidate
  request: Request
  account?: AccountRecord
}): Promise<Response | undefined> {
  const dsn = input.account?.webdavDsn
  if (!dsn) return undefined

  const config = parseWebdavDsn(dsn)
  const headers = new Headers({
    accept: '*/*',
    'user-agent': 'Mozilla/5.0 XMusic/1.0',
  })
  const range = input.request.headers.get('range')
  if (range) headers.set('range', range)

  const response = await webdavFetch(config, input.candidate.relativePath, {
    method: input.request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
  }, 30000)
  if (response.status === 404) return undefined
  if (!response.ok && response.status !== 206) {
    throw new Error(`WebDAV GET ${input.candidate.relativePath} failed with ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`)
  }
  return new Response(response.body, {
    status: response.status,
    headers: webdavPlaybackHeaders(response.headers, input.candidate.relativePath),
  })
}

async function remoteFileExists(config: WebdavConfig, relativePath: string, timeoutMs: number): Promise<boolean> {
  const head = await webdavFetch(config, relativePath, {
    method: 'HEAD',
  }, timeoutMs)
  if (head.ok) return true
  if (head.status === 404) return false
  if (head.status !== 405 && head.status !== 501) {
    throw new Error(`WebDAV HEAD ${relativePath} failed with ${head.status}: ${(await head.text().catch(() => '')).slice(0, 300)}`)
  }

  const propfind = await webdavFetch(config, relativePath, {
    method: 'PROPFIND',
    headers: {
      depth: '0',
    },
  }, timeoutMs)
  if (propfind.ok || propfind.status === 207) return true
  if (propfind.status === 404) return false
  throw new Error(`WebDAV PROPFIND ${relativePath} failed with ${propfind.status}: ${(await propfind.text().catch(() => '')).slice(0, 300)}`)
}

function relativeMusicPath(filePath: string): string {
  const relativePath = path.relative(appConfig.musicDir, filePath)
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error(`WebDAV sync path is outside MUSIC_DATA_DIR/music: ${filePath}`)
  }
  return relativePath
}

export function relativeWebdavMusicPath(filePath: string): string | undefined {
  const relativePath = path.relative(appConfig.musicDir, filePath)
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return undefined
  return toPosixPath(relativePath)
}

function parseWebdavDsn(dsn: string): WebdavConfig {
  const baseUrl = new URL(dsn)
  const username = decodeURIComponent(baseUrl.username)
  const password = decodeURIComponent(baseUrl.password)
  baseUrl.username = ''
  baseUrl.password = ''
  return {
    baseUrl,
    authHeader: username ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : undefined,
  }
}

async function ensureRemoteDirectories(config: WebdavConfig, relativeDir: string, createdDirectories: Set<string>, timeoutMs: number): Promise<void> {
  if (!relativeDir || relativeDir === '.') return

  const parts = toPosixPath(relativeDir).split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current = current ? `${current}/${part}` : part
    if (createdDirectories.has(current)) continue
    const response = await webdavFetch(config, current, {
      method: 'MKCOL',
    }, timeoutMs)
    if (!response.ok && response.status !== 405 && response.status !== 409) {
      throw new Error(`WebDAV MKCOL ${current} failed with ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`)
    }
    createdDirectories.add(current)
  }
}

async function putFile(config: WebdavConfig, relativePath: string, filePath: string, timeoutMs: number): Promise<void> {
  const stat = await fs.promises.stat(filePath)
  const response = await webdavFetch(config, relativePath, {
    method: 'PUT',
    headers: {
      'content-length': String(stat.size),
      'content-type': contentTypeFromPath(filePath),
    },
    body: fs.createReadStream(filePath) as unknown as BodyInit,
    duplex: 'half',
  } as RequestInit, timeoutMs)
  if (!response.ok) {
    if (response.status === 405) {
      throw new WebdavWriteUnavailableError(
        `WebDAV PUT ${relativePath} was rejected with 405. Configure a writable WebDAV endpoint; read-only sources can still be used for playback.`,
      )
    }
    throw new Error(`WebDAV PUT ${relativePath} failed with ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`)
  }
}

async function webdavFetch(config: WebdavConfig, relativePath: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const url = webdavUrl(config.baseUrl, relativePath)
  const headers = new Headers(init.headers)
  if (config.authHeader && !headers.has('authorization')) headers.set('authorization', config.authHeader)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  return fetch(url, {
    ...init,
    headers,
    cache: 'no-store',
    redirect: 'error',
    signal: controller.signal,
  }).finally(() => clearTimeout(timeout))
}

function webdavUrl(baseUrl: URL, relativePath: string): URL {
  if (relativePath.split('/').some(part => part === '..' || part === '.')) throw new Error('Invalid WebDAV path')
  const url = new URL(baseUrl.href)
  const basePath = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname
  const encodedRelativePath = toPosixPath(relativePath)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
  url.pathname = encodedRelativePath ? `${basePath}/${encodedRelativePath}` : basePath || '/'
  return url
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/')
}

function contentTypeFromPath(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase()
  if (extension === '.lrc' || extension === '.txt') return 'text/plain; charset=utf-8'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  if (extension === '.png') return 'image/png'
  if (extension === '.flac') return 'audio/flac'
  if (extension === '.mp3') return 'audio/mpeg'
  if (extension === '.m4a') return 'audio/mp4'
  return 'application/octet-stream'
}

function webdavPlaybackHeaders(upstreamHeaders: Headers, relativePath: string): Headers {
  const headers = new Headers()
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstreamHeaders.get(name)
    if (value) headers.set(name, value)
  }
  if (!headers.has('content-type')) headers.set('content-type', contentTypeFromPath(relativePath))
  if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes')
  headers.set('cache-control', 'no-store')
  headers.set('x-x-music-stream-mode', 'webdav')
  return headers
}
