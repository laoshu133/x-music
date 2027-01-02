import { SaxesParser } from 'saxes'
import type { RemoteFile } from './webdav'

// Treat partial, malformed and foreign listings as unknown, never as empty.
export async function directoryFiles(response: Response, base: URL, path: string) {
  if (response.status !== 207 || !response.body) {
    await response.body?.cancel()
    return
  }
  const files = new Map<string, RemoteFile>()
  const parser = new SaxesParser({ xmlns: true })
  const prefix = decodeURIComponent(base.pathname)
  let self = false
  let missingProps = false
  let bytes = 0
  let href = '', size = '', etag = '', text = '', success = false
  parser.on('doctype', () => { throw Error('Unsupported WebDAV XML') })
  parser.on('opentag', tag => {
    text = ''
    if (tag.uri === 'DAV:' && tag.local === 'response') {
      href = size = etag = ''
      missingProps = success = false
    }
  })
  parser.on('text', value => { text += value })
  parser.on('closetag', tag => {
    if (tag.uri !== 'DAV:') return
    if (tag.local === 'href') href = text.trim()
    if (tag.local === 'getcontentlength') size = text.trim()
    if (tag.local === 'getetag') etag = text.trim()
    if (tag.local === 'status') {
      if (/^HTTP\/\S+ 404\b/.test(text.trim())) { missingProps = true; return }
      if (!/^HTTP\/\S+ 200\b/.test(text.trim())) throw Error('Partial WebDAV listing')
      success = true
    }
    if (tag.local !== 'response') return
    if ((!success && !missingProps) || !href) throw Error('Incomplete WebDAV listing')
    const url = new URL(href, base)
    if (url.origin !== base.origin) throw Error('Invalid WebDAV origin')
    const decoded = decodeURIComponent(url.pathname)
    if (decoded === prefix || decoded + '/' === prefix) { self = true; return }
    // A collection may have no byte length or ETag. Files still need complete properties.
    if (!success || missingProps) throw Error('Partial WebDAV listing')
    if (!decoded.startsWith(prefix)) throw Error('Invalid WebDAV path')
    if (decoded.endsWith('/')) return
    const name = decoded.slice(prefix.length)
    if (name.includes('/') || !/^\d+$/.test(size)) throw Error('Invalid WebDAV entry')
    const key = path + '/' + name
    files.set(key, { path: key, size: Number(size), etag: /^"[^"\r\n]+"$/.test(etag) ? etag : undefined })
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 2 * 1024 * 1024) return
    parser.write(decoder.decode(chunk, {stream: true}))
  }
  parser.write(decoder.decode()).close()
  return self ? files : undefined
}
