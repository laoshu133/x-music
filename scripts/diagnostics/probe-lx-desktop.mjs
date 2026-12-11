import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isKnownProviderNotice } from '../../src/lib/music-url/provider-notice.ts'

const { values: options } = parseArgs({ options: {
  'wdio-prefix': { type: 'string' },
  'app': { type: 'string', default: '/Applications/lx-music-desktop.app' },
  'profile': { type: 'string', default: join(homedir(), 'Library/Application Support/lx-music-desktop') },
  'songmid': { type: 'string', multiple: true },
  'kuwo-id': { type: 'string', multiple: true },
  'configured-source': { type: 'boolean' },
  'help': { type: 'boolean' },
} })

if (options.help) {
  console.log('node [--env-file=.env] scripts/diagnostics/probe-lx-desktop.mjs --wdio-prefix DIR [--app PATH] [--profile PATH] [--configured-source] [--songmid QQ_MID ...] [--kuwo-id ID ...]')
} else {
  try {
    await probe()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'LX Desktop probe failed')
    process.exitCode = 1
  }
}

async function probe() {
  const songmids = options.songmid ?? []
  const kuwoIds = options['kuwo-id'] ?? []
  if (songmids.some(mid => !/^[a-z\d]{14}$/i.test(mid))) throw new Error('Invalid QQ song MID')
  if (kuwoIds.some(id => !/^\d{1,16}$/.test(id))) throw new Error('Invalid Kuwo track ID')
  const tracks = [
    ...songmids.map(id => ({ source: 'tx', id })),
    ...kuwoIds.map(id => ({ source: 'kw', id })),
  ]
  const script = options['configured-source'] ? await downloadConfiguredSource() : undefined
  process.env.WDIO_LOG_LEVEL ??= 'error'
  const wdioModule = options['wdio-prefix']
    ? pathToFileURL(resolve(options['wdio-prefix'], 'node_modules/@wdio/electron-service/dist/esm/index.js')).href
    : '@wdio/electron-service'
  const { startWdioSession, cleanupWdioSession } = await import(wdioModule)
  const app = await realpath(options.app)
  const version = readPlist(join(app, 'Contents/Frameworks/Electron Framework.framework/Resources/Info.plist'), 'CFBundleVersion')
  const executable = readPlist(join(app, 'Contents/Info.plist'), 'CFBundleExecutable')
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'xmusic-lx-desktop-')))
  let browser
  let appPid
  try {
    let apiId = script ? undefined : await seedProfile(profile, join(options.profile, 'LxDatas'))
    browser = await startWdioSession([{
      browserName: 'electron',
      browserVersion: version,
      'wdio:chromedriverOptions': { allowedIps: ['127.0.0.1', '::1'] },
      'wdio:electronServiceOptions': {
        appBinaryPath: join(app, 'Contents/MacOS', executable),
        appArgs: ['--user-data-dir=' + profile],
      },
    }])
    const instance = await browser.electron.execute((electron) => ({
      profile: electron.app.getPath('userData'),
      pid: process.pid,
    }))
    if (await realpath(instance.profile) !== profile) throw new Error('LX Desktop opened a different profile')
    appPid = instance.pid
    if (script) {
      const imported = await browser.execute(async text => {
        const result = await globalThis.require('electron').ipcRenderer.invoke('winMain_import_user_api', text)
        return result.apiInfo
      }, script)
      apiId = imported.id
      console.log(JSON.stringify({
        event: 'desktop_source_import',
        version: imported.version,
        bytes: Buffer.byteLength(script),
        fingerprint: createHash('sha256').update(script).digest('hex').slice(0, 16),
      }))
    }
    await browser.execute(async id => {
      await globalThis.require('electron').ipcRenderer.invoke('winMain_set_user_api', id)
    }, apiId)

    let runtime
    await browser.waitUntil(async () => {
      runtime = await browser.electron.execute(async (electron) => {
        const source = electron.BrowserWindow.getAllWindows().find(window =>
          window.webContents.getURL().startsWith('data:'))
        if (!source) return null
        return await source.webContents.executeJavaScript(`({
          nativeDocument: document instanceof Document,
          request: typeof globalThis.lx?.request,
          process: typeof globalThis.process,
          require: typeof globalThis.require,
          __dirname: typeof globalThis.__dirname,
          Deno: typeof globalThis.Deno,
          Bun: typeof globalThis.Bun,
        })`)
      })
      return runtime?.request === 'function'
    }, { timeout: 15000, timeoutMsg: 'LX Desktop did not initialize the source renderer' })
    console.log(JSON.stringify({ event: 'desktop_source_renderer', electron: version, ...runtime }))

    if (!tracks.length) return
    await browser.waitUntil(async () => await browser.execute(async id => {
      const result = await globalThis.require('electron').ipcRenderer.invoke('winMain_get_user_api_status')
      return result?.status === true && result.apiInfo?.id === id
    }, apiId), { timeout: 15000, timeoutMsg: 'LX Desktop did not initialize the selected source' })

    const mediaByTrack = new Map()
    for (const [index, track] of tracks.entries()) {
      const result = await resolveSample(browser, track, index)
      if (!result) {
        console.log(JSON.stringify({ event: 'desktop_media', ...track, ok: false, reason: 'source_returned_no_url' }))
        process.exitCode = 1
        continue
      }
      const url = new URL(result.url)
      const notice = isKnownProviderNotice(url)
      const media = url.origin + url.pathname
      const trackKey = track.source + ':' + track.id
      const duplicate = mediaByTrack.has(media) && mediaByTrack.get(media) !== trackKey
      mediaByTrack.set(media, trackKey)
      const ok = !notice && !duplicate && result.duration > 30
      console.log(JSON.stringify({
        event: 'desktop_media', ...track, quality: '320k', host: url.hostname,
        duration: result.duration, purchaseNotice: notice, duplicate, ok,
      }))
      if (!ok) process.exitCode = 1
    }
  } finally {
    // Only stop the verified temporary instance. LX Desktop normally keeps running in its tray.
    if (appPid) {
      try { process.kill(appPid, 'SIGTERM') } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    try {
      if (browser) await cleanupWdioSession(browser)
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  }
}

async function seedProfile(profile, sourceDir) {
  const config = JSON.parse(await readFile(join(sourceDir, 'config_v2.json'), 'utf8'))
  const catalogue = JSON.parse(await readFile(join(sourceDir, 'user_api.json'), 'utf8'))
  const apiId = config.setting['common.apiSource']
  const source = catalogue.userApis.find(api => api.id === apiId)
  if (!source) throw new Error('Select the custom source in LX Desktop before running the probe')
  const dest = join(profile, 'LxDatas')
  await mkdir(dest)
  await writeFile(join(dest, 'config_v2.json'), JSON.stringify({
    version: config.version,
    setting: { 'common.apiSource': apiId, 'player.startupAutoPlay': false },
  }), { mode: 0o600 })
  await writeFile(join(dest, 'user_api.json'), JSON.stringify({ userApis: [source] }), { mode: 0o600 })
  return apiId
}

async function downloadConfiguredSource() {
  const setting = process.env.LX_MUSIC_SOURCE_SCRIPT
  const parsed = URL.parse(setting ?? '')
  if (parsed?.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Set LX_MUSIC_SOURCE_SCRIPT to an HTTPS script URL')
  }
  try {
    const response = await fetch(parsed, { redirect: 'error', signal: AbortSignal.timeout(8000) })
    if (!response.ok || !response.body) throw new Error()
    const maxBytes = 512_000
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > maxBytes) throw new Error()
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  } catch {
    throw new Error('Could not download the configured LX source script')
  }
}

async function resolveSample(browser, track, index) {
  return await browser.execute(async ({ source, id }, sequence) => {
    const ipc = globalThis.require('electron').ipcRenderer
    const type = '320k'
    const result = await ipc.invoke('winMain_request_user_api', {
      requestKey: 'xmusic-desktop-probe-' + sequence,
      data: {
        source,
        action: 'musicUrl',
        info: {
          type,
          musicInfo: { source, songmid: id, strMediaMid: id, types: [{ type }], _types: { [type]: {} }, typeUrl: {} },
        },
      },
    }).catch(() => null)
    const url = result?.data?.url
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null
    const audio = new Audio()
    audio.preload = 'metadata'
    const duration = await new Promise(resolveDuration => {
      const timer = setTimeout(() => resolveDuration(null), 6000)
      function finish(value) {
        clearTimeout(timer)
        resolveDuration(value)
      }
      audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null)
      audio.onerror = () => finish(null)
      audio.src = url
    })
    audio.removeAttribute('src')
    audio.load()
    return { url, duration }
  }, track, index)
}

function readPlist(path, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print ' + key, path], { encoding: 'utf8' }).trim()
}
