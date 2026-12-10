import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const socketPath = '/run/lx/runner.sock'
const cdpOrigin = 'http://127.0.0.1:19222'
const bridge = await readFile(new URL('./bridge.js', import.meta.url), 'utf8')
const browser = spawn('/opt/obscura/obscura', [
  'serve', '--host', '127.0.0.1', '--port', '19222', '--max-connections', '8', '--storage-dir', '/tmp/obscura', '--quiet',
], { env: {}, stdio: 'ignore' })
browser.on('error', () => process.exit(1))
browser.on('exit', () => process.exit(1))
process.on('exit', () => browser.kill('SIGKILL'))

let debuggerUrl
for (let attempt = 0; attempt < 50; attempt++) {
  const response = await fetch(`${cdpOrigin}/json/version`, { signal: AbortSignal.timeout(500) }).catch(() => null)
  if (response?.ok) {
    debuggerUrl = (await response.json()).webSocketDebuggerUrl
    break
  }
  await sleep(100)
}
if (!debuggerUrl) throw new Error('Obscura CDP did not start')

await rm(socketPath, { force: true })
const server = createServer(socket => {
  void serveSession(socket).catch(() => socket.destroy())
})
server.maxConnections = 8
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(socketPath, resolve)
})
await chmod(socketPath, 0o660)
console.info('LX Obscura ready')

async function serveSession(socket) {
  const input = createInterface({ input: socket })
  const abort = new AbortController()
  socket.on('error', () => socket.destroy())
  socket.once('close', () => abort.abort())
  socket.setTimeout(35 * 60_000, () => socket.destroy())
  const packets = input[Symbol.asyncIterator]()
  const first = await packets.next()
  if (first.done) return

  const init = decodePacket(first.value)
  if (init.kind !== 'init' || typeof init.script !== 'string' || Buffer.byteLength(init.script) > 512_000) {
    throw new Error('Invalid LX initialization packet')
  }

  const connection = new WebSocket(debuggerUrl)
  const pending = new Map()
  let nextId = 0
  let sessionId
  connection.addEventListener('close', () => socket.destroy(), { once: true })
  connection.addEventListener('message', event => {
    const response = JSON.parse(event.data)
    const request = pending.get(response.id)
    if (!request) return
    pending.delete(response.id)
    if (response.error) request.reject(new Error('Obscura rejected CDP command'))
    else request.resolve(response.result)
  })
  abort.signal.addEventListener('abort', () => {
    connection.close()
    for (const request of pending.values()) request.reject(new Error('LX connection closed'))
    pending.clear()
  }, { once: true })

  function call(method, params = {}, targetSessionId) {
    return new Promise((resolve, reject) => {
      if (abort.signal.aborted) throw new Error('LX connection closed')
      connection.send(JSON.stringify({ id: ++nextId, method, params, sessionId: targetSessionId }))
      pending.set(nextId, { resolve, reject })
    })
  }

  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: false,
    }, sessionId)
    if (result.exceptionDetails) throw new Error('LX script evaluation failed')
    return result.result?.value
  }

  const deliver = packet => evaluate(`globalThis.__lxInput(${JSON.stringify(packet)})`)
  const resolving = new Set()
  let initialized = false
  try {
    await once(connection, 'open', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) })
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' })
    const attachment = await call('Target.attachToTarget', { targetId, flatten: true })
    sessionId = attachment.sessionId
    await call('Page.navigate', { url: 'data:text/html,<title>LX source</title>' }, sessionId)
    await evaluate(bridge)
    await deliver(init)
    await evaluate(init.script)

    async function readPackets() {
      for await (const line of packets) {
        const packet = decodePacket(line)
        if (packet.kind === 'resolve') resolving.add(packet.reqId)
        if (packet.kind === 'resolve' || packet.kind === 'http_response') await deliver(packet)
      }
    }

    void readPackets().then(() => socket.destroy(), () => socket.destroy())
    while (!abort.signal.aborted) {
      const messages = await evaluate('globalThis.__lxDrain()')
      for (const packet of messages) {
        if (packet.kind === 'inited') initialized = true
        if (packet.kind === 'resolve_result') resolving.delete(packet.reqId)
        const data = JSON.stringify(packet)
        if (Buffer.byteLength(data) > 1_024_000) throw new Error('LX output packet too large')
        if (!socket.write(`${data}\n`)) await once(socket, 'drain', { signal: abort.signal })
      }
      await sleep(initialized && resolving.size === 0 ? 100 : 8, undefined, { signal: abort.signal })
    }
  } catch {
    if (!initialized && !socket.destroyed) {
      socket.end(`${JSON.stringify({ kind: 'init_error', message: 'Obscura could not initialize the LX source' })}\n`)
    } else {
      socket.destroy()
    }
  }
}

function decodePacket(line) {
  if (Buffer.byteLength(line) > 3_200_000) throw new Error('LX input packet too large')
  return JSON.parse(line)
}
