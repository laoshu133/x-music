import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { serveSession } from '../services/lx-obscura/service.mjs'

async function withSession(context, handle, run, options) {
  const commands = []
  const ended = Promise.withResolvers()
  class CdpSocket extends EventTarget {
    static OPEN = 1
    readyState = 0

    constructor() {
      super()
      queueMicrotask(() => {
        this.readyState = CdpSocket.OPEN
        this.dispatchEvent(new Event('open'))
      })
    }

    send(data) {
      const command = JSON.parse(data)
      commands.push(command.method)
      const reply = result => this.message({ id: command.id, result })
      if (handle(command, reply, this)) return
      switch (command.method) {
        case 'Target.createTarget': reply({ targetId: 'one' }); break
        case 'Target.attachToTarget': reply({ sessionId: 'session' }); break
        default: reply({})
      }
    }

    message(value) {
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
    }

    binding(value) {
      this.message({ method: 'Runtime.bindingCalled', sessionId: 'session',
        params: { name: '__lxOutput', payload: JSON.stringify(value) } })
    }

    close() {
      commands.push('ws.close')
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
  }

  context.mock.method(console, 'error', () => {})
  const oldWebSocket = globalThis.WebSocket
  globalThis.WebSocket = CdpSocket
  const directory = await mkdtemp(join(tmpdir(), 'lx-cdp-'))
  const path = join(directory, 'service.sock')
  const server = createServer(socket => {
    serveSession(socket, { debuggerUrl: 'ws://fake', bridge: 'BRIDGE', ...options }).then(ended.resolve, ended.reject)
  })
  let client
  try {
    server.listen(path)
    await once(server, 'listening')
    client = createConnection(path)
    const input = createInterface({ input: client })
    const packets = input[Symbol.asyncIterator]()
    await once(client, 'connect')
    const send = data => client.write(JSON.stringify(data) + '\n')
    await run({ client, send, packets, commands, ended: ended.promise })
  } finally {
    client?.destroy()
    await new Promise(resolve => server.close(resolve))
    if (client) await ended.promise
    await rm(directory, { recursive: true, force: true })
    globalThis.WebSocket = oldWebSocket
  }
}

test('binding events are forwarded without CDP polling and the target closes before the WebSocket', async context => {
  let cdp
  await withSession(context, (command, _reply, socket) => {
    if (command.params.expression === 'SOURCE') {
      cdp = socket
      socket.binding({ kind: 'inited' })
    }
  }, async ({ client, send, packets, commands, ended }) => {
    send({ kind: 'init', script: 'SOURCE' })
    assert.deepEqual(JSON.parse((await packets.next()).value), { kind: 'inited' })
    const count = commands.length
    cdp.binding({ kind: 'resolve_result', reqId: 1, ok: true, url: 'https://fixture.invalid/one.mp3' })
    assert.equal(JSON.parse((await packets.next()).value).reqId, 1)
    assert.equal(commands.length, count)
    assert.ok(commands.includes('Runtime.addBinding'))
    client.destroy()
    await ended
    assert.deepEqual(commands.slice(-2), ['Target.closeTarget', 'ws.close'])
  })
})

test('target created during a UDS disconnect still receives a close command', async context => {
  const created = Promise.withResolvers()
  const clientClosed = Promise.withResolvers()
  await withSession(context, (command, reply) => {
    if (command.method !== 'Target.createTarget') return
    created.resolve()
    void clientClosed.promise.then(() => reply({ targetId: 'late' }))
    return true
  }, async ({ client, send, commands, ended }) => {
    send({ kind: 'init', script: 'SOURCE' })
    await created.promise
    client.destroy()
    await once(client, 'close')
    clientClosed.resolve()
    await ended
    assert.deepEqual(commands.slice(-2), ['Target.closeTarget', 'ws.close'])
  })
})

test('a malformed CDP message is logged without its content and the target still closes', async context => {
  await withSession(context, (command, reply, socket) => {
    if (command.method !== 'Target.attachToTarget') return
    socket.dispatchEvent(new MessageEvent('message', { data: 'secret-cookie-not-json' }))
    reply({ sessionId: 'session' })
    return true
  }, async ({ send, ended, commands }) => {
    send({ kind: 'init', script: 'SOURCE' })
    await ended
    assert.deepEqual(commands.slice(-2), ['Target.closeTarget', 'ws.close'])
    assert.deepEqual(console.error.mock.calls.map(call => call.arguments), [
      ['LX Obscura attach_target: invalid_cdp_message'],
    ])
  })
})

test('healthcheck queries CDP without creating a target', async context => {
  await withSession(context, (command, reply) => {
    if (command.method === 'Browser.getVersion') {
      reply({ product: 'Obscura' })
      return true
    }
  }, async ({ send, packets, commands, ended }) => {
    send({ kind: 'ping' })
    assert.deepEqual(JSON.parse((await packets.next()).value), { kind: 'pong' })
    await ended
    assert.deepEqual(commands, ['Browser.getVersion', 'ws.close'])
  })
})

test('idle cleanup closes the WebSocket when Target.closeTarget does not respond', async context => {
  await withSession(context, (command, _reply, socket) => {
    if (command.params.expression === 'SOURCE') socket.binding({ kind: 'inited' })
    if (command.method === 'Target.closeTarget') return true
  }, async ({ send, packets, commands, ended }) => {
    send({ kind: 'init', script: 'SOURCE' })
    assert.equal(JSON.parse((await packets.next()).value).kind, 'inited')
    assert.equal((await packets.next()).done, true)
    await ended
    assert.deepEqual(commands.slice(-2), ['Target.closeTarget', 'ws.close'])
    assert.deepEqual(console.error.mock.calls.map(call => call.arguments), [
      ['LX Obscura close_target: cdp_command_timeout'],
    ])
  }, { idleMs: 100 })
})
