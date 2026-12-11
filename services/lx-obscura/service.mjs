import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const socketPath = '/run/lx/runner.sock'
const cdpOrigin = 'http://127.0.0.1:19222'
const bindingName = '__lxOutput'
const maxOutputBytes = 1_024_000
const maxInputBytes = 3_200_000

class ObscuraError extends Error {}

function reportFailure(stage, error) {
  const summary = error instanceof ObscuraError ? error.message : 'unexpected_error'
  console.error(`LX Obscura ${stage}: ${summary}`)
}

function openCdp(debuggerUrl, { onEvent, onFailure } = {}) {
  const connection = new WebSocket(debuggerUrl)
  const disconnected = new AbortController()
  const pending = new Map()
  let closing = false
  let nextId = 0

  function disconnect(error) {
    if (disconnected.signal.aborted) return
    disconnected.abort(error)
    for (const request of pending.values()) request.reject(error)
    if (!closing) onFailure?.(error)
  }

  connection.addEventListener('close', () => disconnect(new ObscuraError('cdp_closed')))
  connection.addEventListener('error', () => disconnect(new ObscuraError('cdp_socket_error')))
  connection.addEventListener('message', event => {
    try {
      // Binding payloads are JSON strings escaped a second time in the CDP message.
      const response = decodePacket(event.data, 2 * maxOutputBytes + 4096, 'invalid_cdp_message')
      if (response.method) {
        if (!closing && !disconnected.signal.aborted) onEvent?.(response)
        return
      }
      const request = pending.get(response.id)
      if (response.error) request?.reject(new ObscuraError('cdp_command_rejected'))
      else request?.resolve(response.result)
    } catch (error) {
      // Leave an open connection available to send Target.closeTarget.
      if (!closing) onFailure?.(error)
    }
  })

  return {
    async ready(timeoutMs) {
      if (disconnected.signal.aborted) throw disconnected.signal.reason
      if (connection.readyState === WebSocket.OPEN) return
      try {
        await once(connection, 'open', {
          signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(timeoutMs)]),
        })
      } catch {
        throw disconnected.signal.reason ?? new ObscuraError('cdp_connect_timeout')
      }
    },
    call(method, params = {}, { sessionId, timeoutMs = 5000 } = {}) {
      return new Promise((resolve, reject) => {
        if (connection.readyState !== WebSocket.OPEN || disconnected.signal.aborted) {
          reject(new ObscuraError('cdp_not_open'))
          return
        }
        const id = ++nextId
        const finish = (callback, value) => {
          clearTimeout(timer)
          pending.delete(id)
          callback(value)
        }
        const fail = error => finish(reject, error)
        const timer = setTimeout(() => fail(new ObscuraError('cdp_command_timeout')), timeoutMs)
        pending.set(id, { resolve: value => finish(resolve, value), reject: fail })
        try {
          connection.send(JSON.stringify({ id, method, params, sessionId }))
        } catch {
          fail(new ObscuraError('cdp_send_failed'))
        }
      })
    },
    close() {
      closing = true
      disconnect(new ObscuraError('cdp_closed'))
      connection.close()
    },
  }
}

async function pingCdp(debuggerUrl) {
  const cdp = openCdp(debuggerUrl)
  try {
    await cdp.ready(750)
    const version = await cdp.call('Browser.getVersion', {}, { timeoutMs: 750 })
    if (!version?.product) throw new ObscuraError('invalid_cdp_version')
  } finally {
    cdp.close()
  }
}

export async function serveSession(socket, { debuggerUrl, bridge, idleMs = 35 * 60_000 }) {
  const input = createInterface({ input: socket })
  let stage = 'read_initial_packet'
  let initialized = false
  let cdp
  let targetId
  let sessionId
  let transportError
  socket.once('close', () => input.close())
  socket.on('error', () => {
    transportError ??= new ObscuraError('uds_socket_error')
  })
  input.on('error', () => {
    transportError ??= new ObscuraError('uds_socket_error')
  })
  socket.setTimeout(5000, () => socket.destroy())

  try {
    const packets = input[Symbol.asyncIterator]()
    const first = await packets.next()
    if (first.done) return
    const init = decodePacket(first.value, maxInputBytes, 'invalid_initial_packet')
    if (init.kind === 'ping') {
      stage = 'healthcheck'
      await pingCdp(debuggerUrl)
      socket.end('{"kind":"pong"}\n')
      return
    }
    if (init.kind !== 'init' || typeof init.script !== 'string' || Buffer.byteLength(init.script) > 512_000) {
      throw new ObscuraError('invalid_initial_packet')
    }
    socket.setTimeout(idleMs)
    stage = 'connect_cdp'
    cdp = openCdp(debuggerUrl, {
      onFailure(error) {
        if (socket.destroyed) return
        transportError ??= error
        socket.destroy()
      },
      onEvent(event) {
        if (event.method !== 'Runtime.bindingCalled' || event.sessionId !== sessionId
          || event.params?.name !== bindingName || !socket.writable) return
        const data = event.params.payload
        const packet = decodePacket(data, maxOutputBytes, 'invalid_binding_payload')
        if (!['http_request', 'inited', 'resolve_result'].includes(packet.kind)) {
          throw new ObscuraError('invalid_binding_packet')
        }
        if (socket.writableLength + Buffer.byteLength(data) + 1 > 2 * maxOutputBytes) {
          throw new ObscuraError('uds_output_limit')
        }
        socket.write(data + '\n')
        if (packet.kind === 'inited') initialized = true
      },
    })

    await cdp.ready(5000)
    if (socket.destroyed) return
    stage = 'create_target'
    const created = await cdp.call('Target.createTarget', { url: 'about:blank' })
    targetId = created?.targetId
    if (typeof targetId !== 'string') throw new ObscuraError('invalid_target_id')
    if (socket.destroyed) return

    stage = 'attach_target'
    const attachment = await cdp.call('Target.attachToTarget', { targetId, flatten: true })
    sessionId = attachment?.sessionId
    if (typeof sessionId !== 'string') throw new ObscuraError('invalid_cdp_session_id')
    if (socket.destroyed) return

    async function evaluate(expression) {
      const result = await cdp.call('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false,
      }, { sessionId })
      if (result?.exceptionDetails) throw new ObscuraError('script_evaluation_failed')
    }
    const deliver = packet => evaluate(`globalThis.__lxInput(${JSON.stringify(packet)})`)

    stage = 'install_bridge'
    await cdp.call('Page.navigate', { url: 'data:text/html,<title>LX source</title>' }, { sessionId })
    if (socket.destroyed) return
    await cdp.call('Runtime.addBinding', { name: bindingName }, { sessionId })
    if (socket.destroyed) return
    await evaluate(bridge)
    if (socket.destroyed) return
    stage = 'initialize_source'
    await deliver(init)
    if (socket.destroyed) return
    await evaluate(init.script)

    stage = 'read_session_packets'
    for await (const line of packets) {
      if (socket.destroyed) break
      const packet = decodePacket(line, maxInputBytes, 'invalid_session_packet')
      if (packet.kind !== 'resolve' && packet.kind !== 'http_response') {
        throw new ObscuraError('invalid_session_packet')
      }
      try {
        await deliver(packet)
      } catch (error) {
        // An exception in a provider callback must not close a warm session.
        if (!initialized || !(error instanceof ObscuraError) || error.message !== 'script_evaluation_failed') throw error
        reportFailure('source_callback', error)
      }
    }
  } catch (error) {
    transportError ??= error
    if (!initialized && !socket.destroyed && stage !== 'healthcheck') {
      socket.end('{"kind":"init_error","message":"Obscura could not initialize the LX source"}\n')
    }
  } finally {
    if (transportError) reportFailure(stage, transportError)
    input.close()
    if (!socket.writableEnded) socket.destroy()
    if (typeof targetId === 'string') {
      try {
        await cdp.call('Target.closeTarget', { targetId }, { timeoutMs: 500 })
      } catch (error) {
        reportFailure('close_target', error)
      }
    }
    cdp?.close()
  }
}

function decodePacket(data, maxBytes, reason) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > maxBytes) throw new ObscuraError(reason)
  try {
    const packet = JSON.parse(data)
    if (packet && typeof packet === 'object' && !Array.isArray(packet)) return packet
  } catch {}
  throw new ObscuraError(reason)
}

async function healthcheck() {
  const socket = createConnection(socketPath)
  socket.on('error', () => socket.destroy())
  socket.setTimeout(2000, () => socket.destroy())
  let input
  try {
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(2000) })
    } catch {
      throw new ObscuraError('uds_connect_failed')
    }
    input = createInterface({ input: socket })
    socket.write('{"kind":"ping"}\n')
    for await (const line of input) {
      return decodePacket(line, 256, 'invalid_healthcheck_reply').kind === 'pong'
    }
    return false
  } finally {
    input?.close()
    socket.destroy()
  }
}

async function start() {
  const bridge = await readFile(new URL('./bridge.js', import.meta.url), 'utf8')
  const browser = spawn('/opt/obscura/obscura', [
    'serve', '--host', '127.0.0.1', '--port', '19222', '--max-connections', '8', '--storage-dir', '/tmp/obscura', '--quiet',
  ], { env: {}, stdio: 'ignore' })
  const fail = error => {
    reportFailure('browser_process', error)
    process.exit(1)
  }
  browser.on('error', () => fail(new ObscuraError('browser_spawn_failed')))
  browser.on('exit', () => fail(new ObscuraError('browser_exited')))
  process.on('exit', () => browser.kill('SIGKILL'))

  let debuggerUrl
  for (let attempt = 0; attempt < 50 && !debuggerUrl; attempt++) {
    try {
      const response = await fetch(`${cdpOrigin}/json/version`, { signal: AbortSignal.timeout(500) })
      if (response.ok) {
        const discovered = new URL((await response.json()).webSocketDebuggerUrl)
        if (discovered.protocol === 'ws:' && discovered.host === '127.0.0.1:19222') debuggerUrl = discovered.href
      }
    } catch {}
    if (!debuggerUrl) await sleep(100)
  }
  if (!debuggerUrl) throw new ObscuraError('cdp_start_timeout')

  await rm(socketPath, { force: true })
  const server = createServer(socket => {
    void serveSession(socket, { debuggerUrl, bridge }).catch(error => {
      reportFailure('session', error)
      socket.destroy()
    })
  })
  server.maxConnections = 8
  server.listen(socketPath)
  await once(server, 'listening')
  await chmod(socketPath, 0o660)
  console.info('LX Obscura ready')
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--healthcheck') {
      if (!(await healthcheck())) throw new ObscuraError('cdp_pong_missing')
    } else {
      await start()
    }
  } catch (error) {
    reportFailure(process.argv[2] === '--healthcheck' ? 'healthcheck' : 'startup', error)
    process.exitCode = 1
    if (process.argv[2] !== '--healthcheck') process.exit(1)
  }
}
