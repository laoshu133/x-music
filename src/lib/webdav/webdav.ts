import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { dirname, extname } from 'node:path/posix'

export interface RemoteFile {
  path: string
  size: number
  etag?: string
}

export function contentType(file: string) {
  const mime: Record<string, string> = {
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.lrc': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
  }
  return mime[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

export class Webdav {
  private base: URL
  private auth?: string

  constructor(dsn: string) {
    const url = new URL(dsn)
    if (!/^https?:$/.test(url.protocol)) throw new Error('Invalid WebDAV scheme')
    if (url.username) {
      const credentials = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)
      this.auth = 'Basic ' + Buffer.from(credentials).toString('base64')
    }
    url.username = url.password = url.hash = ''
    this.base = url
  }

  private url(path: string) {
    const parts = path.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')))
      throw new Error('Invalid WebDAV path')
    const url = new URL(this.base)
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + parts.map(encodeURIComponent).join('/')
    return url
  }

  private async request(path: string, method: string, init: RequestInit & { duplex?: 'half' } = {}) {
    const headers = new Headers(init.headers)
    if (this.auth) headers.set('authorization', this.auth)
    headers.set('accept-encoding', 'identity')
    const timeout = AbortSignal.timeout(init.signal ? 3600_000 : 120_000)
    const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout
    return fetch(this.url(path), { ...init, method, headers, signal, redirect: 'error', cache: 'no-store' })
  }

  async read(path: string, request?: Request) {
    const range = request?.headers.get('range')
    const method = request?.method === 'HEAD' ? 'HEAD' : 'GET'
    const response = await this.request(path, method, {
      headers: range ? { range } : {},
      signal: request?.signal,
    })
    if (![200, 206, 416].includes(response.status)) {
      await response.body?.cancel()
      if (response.status === 404) return
      throw new Error('WebDAV read failed: ' + response.status)
    }
    const headers = new Headers({
      'content-type': contentType(path),
      'cache-control': 'no-store',
      'x-x-music-stream-mode': 'webdav',
    })
    for (const key of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    if (method === 'HEAD' || response.status === 416) await response.body?.cancel()
    return new Response(method === 'HEAD' || response.status === 416 ? null : response.body, {
      status: response.status,
      headers,
    })
  }

  async inspect(path: string): Promise<RemoteFile | undefined> {
    const response = await this.request(path, 'HEAD')
    await response.body?.cancel()
    if (response.status === 404) return
    if (response.status !== 200) throw new Error('WebDAV HEAD failed: ' + response.status)
    const etag = response.headers.get('etag') ?? ''
    return {
      path,
      size: Number(response.headers.get('content-length') ?? -1),
      etag: /^"[^"\r\n]+"$/.test(etag) ? etag : undefined,
    }
  }

  private async write(path: string, method: string, init?: RequestInit & { duplex?: 'half' }) {
    const response = await this.request(path, method, init)
    await response.body?.cancel()
    if (method === 'MKCOL' && response.status === 405) return
    if (![200, 201, 204].includes(response.status)) throw new Error('WebDAV ' + method + ' failed: ' + response.status)
  }

  async remove(file: RemoteFile) {
    if (!file.etag) throw new Error('Missing WebDAV deletion precondition')
    await this.write(file.path, 'DELETE', { headers: { 'if-match': file.etag } })
  }

  private async verify(path: string, size: number, expected: string) {
    const file = await this.inspect(path)
    if (file?.size !== size) throw new Error('WebDAV size mismatch')
    const response = await this.read(path)
    if (response?.status !== 200 || !response.body) throw new Error('WebDAV verification failed')
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > size) throw new Error('WebDAV size mismatch')
      hash.update(chunk)
    }
    if (bytes !== size || hash.digest('hex') !== expected) throw new Error('WebDAV content mismatch')
    return file
  }

  async publish(local: string, path: string, previous?: RemoteFile) {
    if (previous && (previous.path !== path || !previous.etag)) throw new Error('Unsafe WebDAV replacement')
    const dir = dirname(path)
    let prefix = ''
    for (const part of dir.split('/')) {
      prefix = prefix ? prefix + '/' + part : part
      await this.write(prefix, 'MKCOL')
    }
    const temp = dir + '/.xmusic-' + randomUUID() + '.part'
    const { size } = await stat(local)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(local)) hash.update(chunk)
    const digest = hash.digest('hex')
    let uploaded = false
    let backup: RemoteFile | undefined
    let staged: RemoteFile | undefined
    try {
      await this.write(temp, 'PUT', {
        headers: { 'if-none-match': '*', 'content-type': contentType(path), 'content-length': String(size) },
        body: createReadStream(local) as unknown as BodyInit,
        duplex: 'half',
      })
      uploaded = true
      staged = await this.verify(temp, size, digest)
      const destination = this.url(path).href
      const headers = new Headers({ destination, overwrite: previous ? 'T' : 'F' })
      if (staged.etag) headers.set('if-match', staged.etag)
      if (previous) {
        const current = await this.inspect(path)
        if (current?.etag !== previous.etag || current?.size !== previous.size)
          throw new Error('WebDAV destination changed')
        // Keep the old bytes recoverable until the destination has passed its
        // independent readback. A server lacking COPY must fail closed.
        const backupPath = temp + '.previous'
        await this.write(path, 'COPY', {
          headers: { destination: this.url(backupPath).href, overwrite: 'F', 'if-match': previous.etag! },
        })
        backup = await this.inspect(backupPath)
        if (!backup?.etag || backup.size !== previous.size) throw new Error('WebDAV backup failed')
        headers.set('if', '<' + destination + '> ([' + previous.etag + '])')
      }
      await this.write(temp, 'MOVE', { headers })
      uploaded = false
      const published = await this.verify(path, size, digest)
      if (backup) await this.remove(backup)
      return published
    } finally {
      if (uploaded) {
        const file = staged ?? (await this.inspect(temp).catch(() => undefined))
        if (file?.etag) await this.remove(file).catch(() => undefined)
        // A failed MOVE can also mean the server committed but the connection
        // dropped. Keep the backup unless the old destination is still intact.
        if (backup && previous && (await this.inspect(path).catch(() => undefined))?.etag === previous.etag) {
          await this.remove(backup).catch(() => undefined)
        }
      }
    }
  }
}
