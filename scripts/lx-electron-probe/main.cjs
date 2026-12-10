const { app, BrowserWindow, ipcMain } = require('electron')
const { createInterface } = require('node:readline')
const { createCipheriv, createHash, publicEncrypt, randomBytes, constants } = require('node:crypto')
const { inflateSync, deflateSync } = require('node:zlib')
const { join } = require('node:path')

const maxBytes = 512_000
const input = createInterface({ input: process.stdin })
const write = packet => process.stdout.write(JSON.stringify(packet) + '\n')
const deadline = setTimeout(() => app.exit(1), 180_000)
let window
let script

const cryptoOps = {
  randomBytes(size) {
    if (!Number.isInteger(size) || size < 0 || size > 4096) throw new Error('Invalid random byte count')
    return randomBytes(size)
  },
  md5: data => createHash('md5').update(data).digest('hex'),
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
  inflate: data => inflateSync(data, { maxOutputLength: maxBytes }),
  deflate: data => deflateSync(data),
}

function isRenderer(event) {
  return event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame
}

ipcMain.on('probe-utility', (event, operation, args) => {
  try {
    if (!isRenderer(event) || !Object.hasOwn(cryptoOps, operation)
        || !Array.isArray(args) || args.some(arg => typeof arg === 'string' ? Buffer.byteLength(arg) > maxBytes : arg?.length > maxBytes)) {
      throw new Error('Invalid utility call')
    }
    event.returnValue = { result: cryptoOps[operation](...args) }
  } catch {
    event.returnValue = { error: true }
  }
})

ipcMain.on('probe-output', (event, packet) => {
  if (isRenderer(event)) write(packet)
})

ipcMain.on('probe-bridge-ready', event => {
  if (!isRenderer(event) || script === undefined) return
  const source = script
  script = undefined
  void window.webContents.executeJavaScript(source).catch(() => {
    write({ kind: 'lx_event', name: 'script_error', details: { reason: 'script_execution_failed' } })
    app.exit(1)
  })
})

async function start(packet) {
  script = packet.script
  await app.whenReady()
  window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  const contents = window.webContents
  contents.session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (_, callback) => callback({ cancel: true }))
  contents.session.setPermissionRequestHandler((_, __, callback) => callback(false))
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  for (const eventName of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(eventName, event => event.preventDefault())
  }
  contents.once('render-process-gone', () => app.exit(1))
  await window.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(
    '<!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>User api</title>',
  ))
  if (packet.trace) {
    const runtime = await contents.executeJavaScript('({ document: typeof document, crypto: typeof crypto, TextEncoder: typeof TextEncoder, Buffer: typeof Buffer, process: typeof process, require: typeof require })')
    write({ kind: 'lx_event', name: 'electron_runtime', details: { version: process.versions.electron, ...runtime } })
  }
  contents.send('probe-start', packet)
}

input.once('line', line => {
  void start(JSON.parse(line)).catch(() => app.exit(1))
  input.on('line', response => window?.webContents.send('probe-http-response', JSON.parse(response)))
})
input.once('close', () => {
  clearTimeout(deadline)
  app.exit(0)
})
