const { contextBridge, ipcRenderer } = require('electron')

const output = packet => ipcRenderer.send('probe-output', packet)
const pending = new Map()
let requestId = 0

function utility(name, ...args) {
  const reply = ipcRenderer.sendSync('probe-utility', name, args)
  if (reply.error) throw new Error('LX utility call failed')
  return reply.result
}

ipcRenderer.on('probe-http-response', (_, packet) => {
  const pendingRequest = pending.get(packet.id)
  pending.delete(packet.id)
  if (!pendingRequest) return
  const { callback, receiver } = pendingRequest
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

ipcRenderer.once('probe-start', (_, { script, quality, samples, repeat, idleMs, betweenMs }) => {
  const events = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }
  const scriptMeta = Object.fromEntries(
    [...script.slice(0, 1000).matchAll(/@([a-z]+)\s+([^\r\n]+)/g)].map(match => [match[1], match[2].trim()]),
  )
  let requestHandler
  let initialized = false
  let updated = false
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  async function resolveSamples(receiver, supported) {
    if (idleMs) await sleep(idleMs)
    for (let attempt = 1; attempt <= repeat; attempt++) {
      if (attempt > 1 && betweenMs) await sleep(betweenMs)
      output({ kind: 'resolve_start', attempt })
      try {
        const musicInfo = samples[(attempt - 1) % samples.length]
        const result = supported && requestHandler
          ? await requestHandler.call(receiver, { source: 'tx', action: 'musicUrl', info: { type: quality, musicInfo } })
          : undefined
        const url = typeof result === 'string' && result.length <= 2048 && /^https?:\/\//i.test(result)
          ? result
          : undefined
        if (url) {
          output({ kind: 'result', attempt, url })
        } else {
          output({ kind: 'result', attempt, error: typeof result === 'string' && result.length > 2048
            ? 'source_url_too_long'
            : 'source_returned_no_url' })
          output({ kind: 'lx_event', name: 'invalid_result', details: {
            type: typeof result, length: typeof result === 'string' ? result.length : undefined,
          } })
        }
      } catch (error) {
        const message = String(error?.message ?? error)
        const diagnostic = [
          [/^Cannot read properties of (?:undefined|null)/, 'missing_property'],
          [/^Cannot assign to read only property/, 'read_only_property'],
          [/\bis not a function\b/, 'not_a_function'],
          [/\bis not defined\b/, 'missing_global'],
          [/\bcould not be cloned\b/i, 'clone_error'],
          [/^LX utility call failed/, 'utility_error'],
          [/^Transport unavailable/, 'transport_error'],
        ].find(([pattern]) => pattern.test(message))?.[1]
        output({ kind: 'result', attempt, error: diagnostic ?? 'source_rejected_request' })
      }
    }
  }

  contextBridge.exposeInMainWorld('lx', {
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
    async on(event, handler) {
      if (event !== events.request || typeof handler !== 'function') throw new Error('Unsupported LX event')
      requestHandler = handler
    },
    async send(event, data) {
      if (event === events.updateAlert) {
        if (updated) throw new Error('Update alert already sent')
        updated = true
        output({ kind: 'lx_event', name: 'updateAlert', details: { hasLog: Boolean(data?.log) } })
        return
      }
      if (event !== events.inited || initialized || !data?.sources) throw new Error('Invalid LX initialization')
      initialized = true
      const sources = Object.fromEntries(Object.entries(data.sources).filter(([, value]) => value?.type === 'music')
        .map(([key, value]) => [key, {
          type: 'music',
          actions: Array.isArray(value.actions) ? value.actions : [],
          qualitys: Array.isArray(value.qualitys) ? value.qualitys : [],
        }]))
      const supported = Boolean(sources.tx?.actions.includes('musicUrl') && sources.tx.qualitys.includes(quality))
      output({ kind: 'init', supported, sources })
      void resolveSamples(this, supported)
    },
    request(url, { method = 'GET', timeout, headers, body, form, formData } = {}, callback) {
      if (typeof callback !== 'function') throw new Error('LX request callback is required')
      const id = ++requestId
      pending.set(id, { callback, receiver: this })
      const bodyKind = body !== undefined ? 'json' : form !== undefined ? 'form' : 'formData'
      output({ kind: 'request', id, url: String(url), method: String(method).toUpperCase(),
        timeout, headers, bodyKind, data: body ?? form ?? formData })
      return () => { pending.delete(id) }
    },
    utils: {
      crypto: {
        aesEncrypt: (...args) => utility('aesEncrypt', ...args),
        rsaEncrypt: (...args) => utility('rsaEncrypt', ...args),
        randomBytes: size => utility('randomBytes', size),
        md5: data => utility('md5', data),
      },
      buffer: {
        from: (...args) => Buffer.from(...args),
        bufToString: (buf, format) => Buffer.from(buf, 'binary').toString(format),
      },
      zlib: {
        inflate: async data => utility('inflate', data),
        deflate: async data => utility('deflate', data),
      },
    },
  })
  ipcRenderer.send('probe-bridge-ready')
})
