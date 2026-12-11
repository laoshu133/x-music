import { Buffer } from 'buffer/'
import { unzlibSync, zlibSync } from 'fflate'
import forge from 'node-forge'

forge.options.usePureJavaScript = true

const events = Object.freeze({ request: 'request', inited: 'inited', updateAlert: 'updateAlert' })
const output = globalThis.__lxOutput
delete globalThis.__lxOutput
if (typeof output !== 'function') throw new Error('LX bridge output binding missing')
const pendingHttp = new Map()
let requestSequence = 0
let requestHandler
let requestHandlerReceiver
let initialized = false
let updated = false

function emit(packet) {
  output(JSON.stringify(packet))
}

function init(script) {
  const scriptMeta = Object.fromEntries(
    [...script.slice(0, 1000).matchAll(/@([a-z]+)\s+([^\r\n]+)/g)].map(match => [match[1], match[2].trim()]),
  )
  const lx = Object.freeze({
    EVENT_NAMES: events,
    env: 'desktop',
    version: '2.0.0',
    currentScriptInfo: Object.freeze({
      name: scriptMeta.name,
      description: scriptMeta.description,
      version: scriptMeta.version,
      author: scriptMeta.author,
      homepage: scriptMeta.homepage,
      rawScript: script,
    }),
    async on(event, handler) {
      if (event !== events.request || typeof handler !== 'function') throw new Error('Unsupported LX event')
      requestHandler = handler
    },
    async send(event, data) {
      if (event === events.updateAlert) {
        if (updated) throw new Error('Update alert already sent')
        updated = true
        return
      }
      if (event !== events.inited || initialized || !data?.sources) throw new Error('Invalid LX initialization')
      initialized = true
      requestHandlerReceiver = this
      const sources = Object.fromEntries(Object.entries(data.sources)
        .filter(([, value]) => value?.type === 'music')
        .map(([key, value]) => [key, {
          type: value.type,
          actions: Array.isArray(value.actions) ? value.actions.filter(item => typeof item === 'string') : [],
          qualitys: Array.isArray(value.qualitys) ? value.qualitys.filter(item => typeof item === 'string') : [],
        }]))
      emit({ kind: 'inited', sources })
    },
    request(url, { method = 'GET', timeout, headers, body, form, formData } = {}, callback) {
      if (typeof callback !== 'function') throw new Error('LX request callback is required')
      if (pendingHttp.size >= 64) throw new Error('LX HTTP request limit exceeded')
      const id = ++requestSequence
      const bodyKind = body !== undefined ? 'json' : form !== undefined ? 'form' : formData !== undefined ? 'formData' : undefined
      emit({ kind: 'http_request', id, url: String(url), method: String(method).toUpperCase(),
        timeout, headers, bodyKind, data: bodyKind === 'json' ? body : bodyKind === 'form' ? form : formData })
      pendingHttp.set(id, { callback, receiver: this })
      return () => { pendingHttp.delete(id) }
    },
    utils: Object.freeze({
      crypto: Object.freeze({
        aesEncrypt(data, mode, key, iv) {
          const algorithm = /^aes-(128|192|256)-(cbc|ecb|cfb|ofb|ctr)$/i.exec(mode)
          if (!algorithm || key.length !== Number(algorithm[1]) / 8) throw new Error('Unsupported LX cipher')
          const cipher = forge.cipher.createCipher(`AES-${algorithm[2].toUpperCase()}`, asBytes(key))
          cipher.start({ iv: iv == null ? null : asBytes(iv) })
          cipher.update(forge.util.createBuffer(asBytes(data)))
          if (!cipher.finish()) throw new Error('LX encryption failed')
          return Buffer.from(cipher.output.getBytes(), 'binary')
        },
        rsaEncrypt(data, key) {
          const publicKey = forge.pki.publicKeyFromPem(key)
          const keyBytes = Math.ceil(publicKey.n.bitLength() / 8)
          const bytes = Buffer.from(data)
          if (bytes.length > keyBytes) throw new Error('LX RSA input exceeds the public key size')
          const leftPadded = Buffer.alloc(keyBytes)
          bytes.copy(leftPadded, keyBytes - bytes.length)
          return Buffer.from(publicKey.encrypt(asBytes(leftPadded), 'RAW'), 'binary')
        },
        randomBytes(size) {
          return crypto.getRandomValues(new Uint8Array(size))
        },
        md5(data) {
          return forge.md.md5.create().update(asBytes(data)).digest().toHex()
        },
      }),
      buffer: Object.freeze({
        from: (...args) => Buffer.from(...args),
        bufToString: (buf, format) => Buffer.from(buf, 'binary').toString(format),
      }),
      zlib: Object.freeze({
        inflate: async data => unzlibSync(new Uint8Array(data)),
        deflate: async data => zlibSync(new Uint8Array(data)),
      }),
    }),
  })
  Object.defineProperty(globalThis, 'lx', { value: lx })
}

function asBytes(value) {
  return Buffer.from(value).toString('binary')
}

function handleHttpResponse(packet) {
  const request = pendingHttp.get(packet.id)
  pendingHttp.delete(packet.id)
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
}

async function resolveTrack({ reqId, source, quality, musicInfo }) {
  if (typeof requestHandler !== 'function') {
    emit({ kind: 'resolve_result', reqId, ok: false, error: 'request_handler_not_registered' })
    return
  }
  try {
    const url = await requestHandler.call(requestHandlerReceiver, {
      source, action: 'musicUrl', info: { type: quality, musicInfo },
    })
    if (typeof url === 'string' && url.length <= 2048 && /^https?:\/\//i.test(url)) {
      emit({ kind: 'resolve_result', reqId, ok: true, url })
      return
    }
    emit({ kind: 'resolve_result', reqId, ok: false, error: 'Script did not return a URL' })
  } catch (error) {
    const message = String(error?.message ?? error)
    const unavailable = /无版权|未获取到\s*URL|no copyright|copyright unavailable|does not support/i.test(message)
    emit({ kind: 'resolve_result', reqId, ok: false, error: unavailable ? 'Script did not return a URL' : 'LX source rejected request' })
  }
}

Object.defineProperty(globalThis, '__lxInput', { value: packet => {
  if (packet.kind === 'init') init(packet.script)
  if (packet.kind === 'http_response') handleHttpResponse(packet)
  if (packet.kind === 'resolve') void resolveTrack(packet)
} })
