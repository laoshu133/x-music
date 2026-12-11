import assert from 'node:assert/strict'
import { constants, generateKeyPairSync, publicEncrypt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const bridge = await readFile(new URL('./bridge.js', import.meta.url), 'utf8')

function openBridge() {
  const packets = []
  const context = { __lxOutput: text => packets.push(JSON.parse(text)), setTimeout, clearTimeout, navigator }
  context.window = context
  runInNewContext(bridge, context)
  context.__lxInput({ kind: 'init', script: '' })
  return { context, lx: context.lx, packets }
}

test('raw RSA encryption uses the modulus size and validates oversized input', () => {
  const { lx } = openBridge()
  for (const modulusLength of [1024, 2048]) {
    const { publicKey } = generateKeyPairSync('rsa', {
      modulusLength,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const plaintext = Buffer.from('LX fixture')
    const padded = Buffer.alloc(modulusLength / 8)
    plaintext.copy(padded, padded.length - plaintext.length)
    const expected = publicEncrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, padded)
    assert.deepEqual(Buffer.from(lx.utils.crypto.rsaEncrypt(plaintext, publicKey)), expected)
    assert.throws(() => lx.utils.crypto.rsaEncrypt(Buffer.alloc(padded.length + 1), publicKey),
      /LX RSA input exceeds the public key size/)
  }
})

test('a resolve packet before handler registration returns a clear error', () => {
  const { context, packets } = openBridge()
  context.__lxInput({ kind: 'resolve', reqId: 1, source: 'tx', quality: '320k', musicInfo: {} })
  assert.deepEqual(packets, [{ kind: 'resolve_result', reqId: 1, ok: false, error: 'request_handler_not_registered' }])
})

test('the relay body type follows the supplied request options', () => {
  const { lx, packets } = openBridge()
  const requests = [
    [{}, undefined, undefined],
    [{ body: null, form: { unused: true } }, 'json', null],
    [{ form: { term: 'a' } }, 'form', { term: 'a' }],
    [{ formData: { file: 'b' } }, 'formData', { file: 'b' }],
  ]
  for (const [options] of requests) lx.request('https://fixture.invalid', options, () => {})
  assert.deepEqual(packets.map(packet => [packet.bodyKind, packet.data]),
    requests.map(([, kind, value]) => [kind, value]))
})
