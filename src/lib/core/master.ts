import { Readable } from 'node:stream'
import { isEncryptedQQAudioFileName } from '@/lib/cache/decrypt'
import { createQmc2Decryptor, detectDecryptedAudioExtension } from '@/lib/cache/um-crypto'
import type { ResolvedMusicUrl } from '@/lib/types'
import { contentType } from '@/lib/webdav/webdav'

function signature(bytes: Buffer) {
  const magic = bytes.toString('ascii', 0, 4)
  if (magic === 'fLaC') return '.flac'
  if (magic === 'OggS') return '.ogg'
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return '.m4a'
  if (magic.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)) return '.mp3'
}

// Read only enough to identify the decoded container. The same reader continues
// into either the player or the archive job, with backpressure and cancellation.
export async function openMaster(source: ResolvedMusicUrl, signal?: AbortSignal) {
  const encrypted = isEncryptedQQAudioFileName(source.url)
  const decoder = encrypted && source.ekey ? await createQmc2Decryptor(source.ekey) : undefined
  const response = await fetch(source.url, {
    headers: { 'user-agent': 'Mozilla/5.0 XMusic/1.0', 'accept-encoding': 'identity' },
    cache: 'no-store',
    signal,
  })
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw new Error('Audio download failed: ' + response.status)
  }
  const reader = response.body.getReader()
  let offset = 0
  const next = async () => {
    const { value, done } = await reader.read()
    if (done) return
    decoder?.decrypt(value, offset)
    offset += value.length
    return value
  }
  try {
    let prefix = Buffer.alloc(0)
    let ext: string | undefined
    while (!ext && prefix.length < 8192) {
      const bytes = await next()
      if (!bytes) break
      prefix = Buffer.concat([prefix, bytes])
      if (prefix.length >= 8) ext = signature(prefix)
    }
    if (!ext && encrypted) ext = await detectDecryptedAudioExtension(prefix)
    if (!ext || !contentType('audio' + ext).startsWith('audio/')) throw new Error('Unrecognized audio format')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix)
      },
      async pull(controller) {
        const bytes = await next()
        if (bytes) controller.enqueue(bytes)
        else controller.close()
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
    const size = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length'))
    const headers = new Headers({ 'content-type': contentType('audio' + ext), 'cache-control': 'no-store' })
    if (size > 0) headers.set('content-length', String(size))
    return { ext, response: new Response(body, { headers }) }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
}

export async function decodedRange(response: Response, request: Request) {
  const headers = response.headers
  const size = Number(headers.get('content-length'))
  const range = request.headers.get('range')
  headers.set('accept-ranges', size ? 'bytes' : 'none')
  let start = 0
  let end = size - 1
  const partial = Boolean(range && size)
  if (range && size) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    else start = size
    if (start > end) {
      await response.body?.cancel()
      return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + size } })
    }
    headers.set('content-range', 'bytes ' + start + '-' + end + '/' + size)
    headers.set('content-length', String(end - start + 1))
  }
  if (request.method === 'HEAD') {
    await response.body?.cancel()
    return new Response(null, { headers, status: partial ? 206 : 200 })
  }
  if (!partial || !response.body) return response
  async function* slice(body: ReadableStream<Uint8Array>) {
    let offset = 0
    for await (const bytes of body) {
      if (offset + bytes.length > start) yield bytes.subarray(Math.max(0, start - offset), end - offset + 1)
      offset += bytes.length
      if (offset > end) break
    }
  }
  return new Response(Readable.toWeb(Readable.from(slice(response.body))) as BodyInit, { headers, status: 206 })
}
