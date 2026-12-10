import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { createContext, runInContext } from 'node:vm'
import { deflate, inflate } from 'node:zlib'

const writePacket = packet => {
  process.stdout.write(JSON.stringify(packet) + '\n')
}

let requestSequence = 0
let isInitedApi = false
let isShowedUpdateAlert = false
let requestHandler
let requestHandlerReceiver
const pendingHttp = new Map()
const events = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }
const eventNames = Object.values(events)

const input = createInterface({ input: process.stdin })

const reportInitError = message => {
  if (isInitedApi) return
  isInitedApi = true
  writePacket({ kind: 'init_error', message: String(message ?? 'init_failed').slice(0, 240) })
}

process.on('uncaughtException', error => {
  reportInitError(error instanceof Error ? error.message : String(error))
})

process.on('unhandledRejection', reason => {
  reportInitError(reason instanceof Error ? reason.message : String(reason))
})

function initScript(script) {
  const scriptMeta = Object.fromEntries(
    [...script.slice(0, 1000).matchAll(/@([a-z]+)\s+([^\r\n]+)/g)].map(match => [match[1], match[2].trim()]),
  )

  const context = createContext({
    Buffer,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: undefined,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    navigator: { userAgent: 'LX Desktop' },
  })
  context.window = context
  context.self = context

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
        return Promise.resolve()
      }
      return Promise.reject(new Error('The event is not supported: ' + name))
    },
    async send(name, data) {
      if (!eventNames.includes(name)) throw new Error('The event is not supported: ' + name)
      if (name === events.updateAlert) {
        if (isShowedUpdateAlert) throw new Error('The update alert can only be called once.')
        isShowedUpdateAlert = true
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
      writePacket({ kind: 'inited', sources })
    },
    request(url, { method = 'GET', timeout, headers, body, form, formData } = {}, callback) {
      const id = ++requestSequence
      pendingHttp.set(id, { callback, receiver: this })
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
      writePacket({
        kind: 'http_request',
        id,
        url: String(url),
        method: String(method).toUpperCase(),
        timeout: typeof timeout === 'number' ? timeout : undefined,
        headers,
        bodyKind,
        data,
      })
      return () => pendingHttp.delete(id)
    },
    utils: {
      crypto: {
        aesEncrypt(data, mode, key, iv) {
          const cipher = createCipheriv(mode, key, iv)
          return Buffer.concat([cipher.update(data), cipher.final()])
        },
        rsaEncrypt(data, key) {
          return publicEncrypt(
            { key, padding: constants.RSA_NO_PADDING },
            Buffer.concat([Buffer.alloc(128 - data.length), data]),
          )
        },
        randomBytes,
        md5: data => createHash('md5').update(data).digest('hex'),
      },
      buffer: {
        from: (...args) => Buffer.from(...args),
        bufToString: (buf, format) => Buffer.from(buf, 'binary').toString(format),
      },
      zlib: {
        inflate: promisify(inflate),
        deflate: promisify(deflate),
      },
    },
  }

  try {
    runInContext(script, context, { timeout: 5_000 })
  } catch (error) {
    reportInitError(error instanceof Error ? error.message : String(error))
  }
}

async function handleResolve(packet) {
  if (typeof requestHandler !== 'function') {
    writePacket({ kind: 'resolve_result', reqId: packet.reqId, ok: false, error: 'request_handler_not_registered' })
    return
  }
  try {
    const result = await requestHandler.call(requestHandlerReceiver, {
      source: packet.source,
      action: 'musicUrl',
      info: {
        type: packet.quality,
        musicInfo: packet.musicInfo,
      },
    })
    if (typeof result === 'string' && result.length <= 2048 && /^https?:\/\//i.test(result)) {
      writePacket({ kind: 'resolve_result', reqId: packet.reqId, ok: true, url: result })
      return
    }
    writePacket({ kind: 'resolve_result', reqId: packet.reqId, ok: false, error: 'script did not return a URL' })
  } catch (error) {
    writePacket({
      kind: 'resolve_result',
      reqId: packet.reqId,
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240),
    })
  }
}

input.on('line', line => {
  if (!line.trim()) return
  let packet
  try {
    packet = JSON.parse(line)
  } catch {
    return
  }

  if (packet.kind === 'init') {
    initScript(String(packet.script ?? ''))
    return
  }

  if (packet.kind === 'http_response') {
    const request = pendingHttp.get(packet.id)
    pendingHttp.delete(packet.id)
    if (!request) return
    const { callback, receiver } = request
    if (packet.failed) {
      callback.call(receiver, new Error(packet.error || 'Transport unavailable'), null, null)
      return
    }
    const raw = Buffer.from(packet.raw || '', 'base64')
    let body = raw.toString('utf8')
    try {
      body = JSON.parse(body)
    } catch {}
    callback.call(
      receiver,
      null,
      {
        statusCode: packet.status,
        statusMessage: packet.statusText,
        headers: packet.headers ?? {},
        bytes: raw.length,
        raw,
        body,
      },
      body,
    )
    return
  }

  if (packet.kind === 'resolve') {
    void handleResolve(packet)
  }
})

input.once('close', () => {
  process.exit(0)
})
