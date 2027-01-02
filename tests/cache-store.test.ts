import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { cachedResourceResponse, cleanupResourceCache, getCachedTextResource } from '@/lib/cache/resources'
import { refreshUmCrypto, resolveUmCryptoLoaderPath } from '@/lib/cache/um-crypto'
import { appConfig } from '@/lib/config'
import { db } from '@/lib/db'
import { getQQLyrics } from '@/lib/qq'
import type { MusicInfo } from '@/lib/types'

test('UM crypto resolver downloads and reuses latest package asset', async () => {
  const originalFetch = globalThis.fetch
  const version = `99.0.${Date.now()}`
  const toolDir = path.join(appConfig.toolsDir, 'um-crypto', version)
  const archivePath = `/tmp/x-music-um-crypto-${version}.tgz`
  const fixtureDir = `/tmp/x-music-um-crypto-fixture-${version}`

  try {
    fs.rmSync(toolDir, { recursive: true, force: true })
    const archive = await createUmCryptoPackage({
      fixtureDir,
      archivePath,
      loader: fakeUmCryptoLoader(),
    })
    const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`
    const tarballUrl = `https://release.example/crypto-${version}.tgz`
    let archiveDownloads = 0

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = String(url)
      if (requestUrl.includes('/api/packages/um/npm/%40unlock-music%2Fcrypto')) {
        return Response.json({
          'dist-tags': { latest: version },
          versions: { [version]: { dist: { integrity, tarball: tarballUrl } } },
        })
      }
      if (requestUrl === tarballUrl) {
        archiveDownloads += 1
        return new Response(new Uint8Array(archive))
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const steps: string[] = []
    assert.equal((await refreshUmCrypto(step => steps.push(step))).status, 'installed')
    assert.deepEqual(steps, [
      '检查本地版本', '本地版本 未安装', '查询仓库版本', '仓库版本 ' + version,
      '准备安装目录', '下载更新包', '检查更新包完整性', '解压并检查安装文件',
    ])
    assert.equal((await refreshUmCrypto()).status, 'up_to_date')
    const first = await resolveUmCryptoLoaderPath()
    const second = await resolveUmCryptoLoaderPath()
    assert.equal(first, second)
    assert.equal(fs.existsSync(first), true)
    assert.equal(archiveDownloads, 1)
  } finally {
    fs.rmSync(toolDir, { recursive: true, force: true })
    fs.rmSync(fixtureDir, { recursive: true, force: true })
    fs.rmSync(archivePath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('resource cache cleanup removes expired resources and keeps recent lx scripts', async () => {
  const now = new Date('2026-05-22T00:00:00.000Z')
  const rows = [
    { key: 'cleanup-old-metadata', type: 'metadata', ageDays: 31, bytes: 11 },
    { key: 'cleanup-recent-metadata', type: 'metadata', ageDays: 1, bytes: 13 },
    { key: 'cleanup-old-image', type: 'image', ageDays: 8, bytes: 17 },
    { key: 'cleanup-recent-image', type: 'image', ageDays: 1, bytes: 19 },
    { key: 'cleanup-lx-1', type: 'lx-script', ageDays: 1, bytes: 23 },
    { key: 'cleanup-lx-2', type: 'lx-script', ageDays: 2, bytes: 29 },
    { key: 'cleanup-lx-3', type: 'lx-script', ageDays: 3, bytes: 31 },
  ]
  const keys = rows.map(row => row.key)

  try {
    for (const row of rows) {
      const timestamp = new Date(now.getTime() - row.ageDays * 24 * 60 * 60 * 1000).toISOString()
      const filePath = `${appConfig.dataDir}/resources/${row.type}/${row.key}.txt`
      fs.mkdirSync(`${appConfig.dataDir}/resources/${row.type}`, { recursive: true })
      fs.writeFileSync(filePath, 'x'.repeat(row.bytes))
      db.prepare(`
        INSERT INTO resource_cache (
          cache_key,
          source,
          resource_type,
          url,
          file_path,
          content_type,
          size_bytes,
          created_at,
          updated_at,
          last_accessed_at
        )
        VALUES (@key, 'test', @type, @url, @filePath, 'text/plain', @bytes, @timestamp, @timestamp, @timestamp)
        ON CONFLICT(cache_key) DO UPDATE SET
          resource_type = excluded.resource_type,
          file_path = excluded.file_path,
          size_bytes = excluded.size_bytes,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          last_accessed_at = excluded.last_accessed_at
      `).run({
        key: row.key,
        type: row.type,
        url: `https://cache-cleanup.example/${row.key}`,
        filePath,
        bytes: row.bytes,
        timestamp,
      })
    }

    const result = await cleanupResourceCache({
      source: 'test',
      now,
      metadataTtlDays: 30,
      imageTtlDays: 7,
      lxScriptTtlDays: 30,
      lxScriptKeepLatest: 2,
    })

    assert.equal(result.deleted, 3)
    assert.equal(Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-old-metadata')), false)
    assert.equal(Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-old-image')), false)
    assert.equal(Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-lx-3')), false)
    assert.ok(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-recent-metadata'))
    assert.ok(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-recent-image'))
    assert.ok(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-lx-1'))
    assert.ok(db.prepare('SELECT 1 FROM resource_cache WHERE cache_key = ?').get('cleanup-lx-2'))
  } finally {
    for (const key of keys) {
      const row = db.prepare('SELECT file_path FROM resource_cache WHERE cache_key = ?').get(key) as { file_path: string } | undefined
      if (row) fs.rmSync(row.file_path, { force: true })
      db.prepare('DELETE FROM resource_cache WHERE cache_key = ?').run(key)
    }
  }
})

test('resource response streams first miss while caching for later hits', async () => {
  const originalFetch = globalThis.fetch
  const url = `https://cache-stream.example/image-${Date.now()}.jpg`
  let secondChunk: (() => void) | undefined
  let fetches = 0

  try {
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)

    globalThis.fetch = (async () => {
      fetches += 1
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first-'))
          secondChunk = () => {
            controller.enqueue(new TextEncoder().encode('second'))
            controller.close()
          }
        },
      }), {
        headers: {
          'content-type': 'image/jpeg',
          'content-length': '12',
        },
      })
    }) as typeof fetch

    const streamed = await cachedResourceResponse({
      source: 'test',
      resourceType: 'image',
      url,
      timeoutMs: 10_000,
    })
    assert.ok(streamed)
    assert.equal(streamed.response.headers.get('x-x-music-cache'), 'miss')

    const reader = streamed.response.body?.getReader()
    assert.ok(reader)
    const first = await reader.read()
    assert.equal(new TextDecoder().decode(first.value), 'first-')
    assert.equal(Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE url = ?').get(url)), false)

    secondChunk?.()
    const second = await reader.read()
    assert.equal(new TextDecoder().decode(second.value), 'second')
    assert.equal((await reader.read()).done, true)
    await streamed.completion

    const cached = await cachedResourceResponse({
      source: 'test',
      resourceType: 'image',
      url,
      timeoutMs: 10_000,
    })
    assert.ok(cached)
    assert.equal(cached.response.headers.get('x-x-music-cache'), 'hit')
    assert.equal(await cached.response.text(), 'first-second')
    assert.equal(fetches, 1)
  } finally {
    const row = db.prepare('SELECT file_path FROM resource_cache WHERE url = ?').get(url) as { file_path: string } | undefined
    if (row) fs.rmSync(row.file_path, { force: true })
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)
    globalThis.fetch = originalFetch
  }
})

test('concurrent resource misses share the request before headers arrive', async () => {
  const originalFetch = globalThis.fetch
  const originalDateNow = Date.now
  const url = `https://cache-stream.example/concurrent-${Date.now()}.jpg`
  try {
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)
    Date.now = () => 123456789
    let requests = 0
    globalThis.fetch = (async () => {
      requests++
      return new Response('same-image', {
        headers: { 'content-type': 'image/jpeg' },
      })
    }) as typeof fetch

    const [first, second] = await Promise.all([
      cachedResourceResponse({ source: 'test', resourceType: 'image', url }),
      cachedResourceResponse({ source: 'test', resourceType: 'image', url }),
    ])
    assert.ok(first)
    assert.ok(second)
    assert.equal(requests, 1)
    assert.equal(await first.response.text(), 'same-image')
    assert.equal(await second.response.text(), 'same-image')
    await Promise.all([first.completion, second.completion])

    const row = db.prepare('SELECT file_path AS filePath FROM resource_cache WHERE url = ?').get(url) as { filePath: string } | undefined
    assert.ok(row?.filePath)
    assert.equal(fs.readFileSync(row.filePath, 'utf8'), 'same-image')
  } finally {
    Date.now = originalDateNow
    const row = db.prepare('SELECT file_path FROM resource_cache WHERE url = ?').get(url) as { file_path: string } | undefined
    if (row) fs.rmSync(row.file_path, { force: true })
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)
    globalThis.fetch = originalFetch
  }
})

test('empty transformed text resources are not cached', async () => {
  const originalFetch = globalThis.fetch
  const url = `https://cache-text.example/empty-${Date.now()}.json`
  try {
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)
    globalThis.fetch = (async () => Response.json({ code: -1901 })) as typeof fetch

    const text = await getCachedTextResource({
      source: 'test',
      resourceType: 'lyrics',
      url,
      transform: () => '',
    })

    assert.equal(text, undefined)
    assert.equal(Boolean(db.prepare('SELECT 1 FROM resource_cache WHERE url = ?').get(url)), false)
  } finally {
    db.prepare('DELETE FROM resource_cache WHERE url = ?').run(url)
    globalThis.fetch = originalFetch
  }
})

test('QQ lyrics returns no lyrics when the Desktop response has no QRC', async () => {
  const originalFetch = globalThis.fetch
  const requestedMethods: string[] = []
  try {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(url), 'https://u.y.qq.com/cgi-bin/musicu.fcg')
      const { req } = JSON.parse(String(init?.body))
      requestedMethods.push(req.method)
      return req.method === 'get_song_detail_yqq'
        ? Response.json({ code: 0, req: { code: 0, data: { track_info: { id: 408413 } } } })
        : Response.json({ code: 0, req: { code: 0, data: { lyric: '' } } })
    }) as typeof fetch
    assert.equal(await getQQLyrics('missing-qrc-fixture'), undefined)
    assert.deepEqual(requestedMethods, ['get_song_detail_yqq', 'GetPlayLyricInfo'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('QQ lyrics uses the LX Desktop request and decodes QRC, translation and romanization', async () => {
  const originalFetch = globalThis.fetch
  let requested = 0
  try {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requested++
      assert.equal(String(url), 'https://u.y.qq.com/cgi-bin/musicu.fcg')
      assert.equal(init?.method, 'POST')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('referer'), 'https://y.qq.com')
      assert.match(headers.get('user-agent') ?? '', /Chrome\/86\.0\.4240\.198/)
      const body = JSON.parse(String(init?.body))
      assert.deepEqual(body.comm, { ct: '19', cv: '1859', uin: '0' })
      assert.equal(body.req.module, 'music.musichallSong.PlayLyricInfo')
      assert.equal(body.req.method, 'GetPlayLyricInfo')
      assert.deepEqual(body.req.param, {
        format: 'json', crypt: 1, ct: 19, cv: 1873, interval: 0, lrc_t: 0,
        qrc: 1, qrc_t: 0, roma: 1, roma_t: 0, songID: 408412, trans: 1, trans_t: 0, type: -1,
      })
      return Response.json({
        code: 0, req: { code: 0, data: {
          lyric: '0c8d67dd3e549974b64ed2680459f138553fe2b7cdeb268e36af951f42a65c04604ff2a5f59f88efbf3985e153d071812f64414564907ce1d0f04b616db14307ca0d07d394839c5512538e7cd0d822c9cbd1cd4f63c524788f34e2c5b141881293f192038269b3436eac376a9fd58d01',
          trans: '32dabb4c5e9846faefd08f3fde47b00fead9ebedf44389ac932e7b862351d832',
          roma: 'a391bbe46c50c2623e59d734c82f6edfab76ebf323f6dbefb00980e011e579c7842a78977ce037e9',
        } },
      })
    }) as typeof fetch
    const expected = '[00:01.200]Synthetic lyric\n[00:01.200]Translation\n[00:01.200]Pronunciation\n[00:03.000]Second'
    assert.equal(await getQQLyrics('qrc-test', { songId: 408412 }), expected)
    assert.equal(await getQQLyrics('qrc-test', { songId: 408412 }), expected)
    assert.equal(requested, 1)
  } finally {
    db.prepare("DELETE FROM resource_cache WHERE resource_type = 'lyrics' AND url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'").run()
    globalThis.fetch = originalFetch
  }
})

async function createUmCryptoPackage(input: {
  fixtureDir: string
  archivePath: string
  loader: string
}): Promise<Buffer> {
  fs.rmSync(input.fixtureDir, { recursive: true, force: true })
  const distDir = path.join(input.fixtureDir, 'package', 'dist')
  fs.mkdirSync(distDir, { recursive: true })
  fs.writeFileSync(path.join(input.fixtureDir, 'package', 'package.json'), JSON.stringify({
    name: '@unlock-music/crypto',
    version: '0.0.0',
    main: 'dist/loader-inline.js',
  }))
  fs.writeFileSync(path.join(distDir, 'loader-inline.js'), input.loader)
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-czf', input.archivePath, '-C', input.fixtureDir, 'package'])
    child.on('error', reject)
    child.on('exit', (code: number) => code === 0 ? resolve() : reject(new Error(`tar exited ${code}`)))
  })
  return fs.readFileSync(input.archivePath)
}

function fakeUmCryptoLoader(input: { requiredEkey?: string; replacementText?: string } = {}): string {
  const replacementText = input.replacementText ?? 'decrypted audio bytes'
  return `
'use strict';
exports.ready = Promise.resolve(true);
exports.QMC2 = class QMC2 {
  constructor(ekey) {
    if (${JSON.stringify(input.requiredEkey ?? '')} && ekey !== ${JSON.stringify(input.requiredEkey ?? '')}) {
      throw new Error('unexpected ekey: ' + ekey);
    }
    this.replacement = ${JSON.stringify(replacementText)};
    this.used = false;
  }
  decrypt(buffer, offset) {
    if (!this.replacement || this.used || offset !== 0) return;
    this.used = true;
    Buffer.from(this.replacement).copy(buffer, 0, 0, Math.min(buffer.length, Buffer.byteLength(this.replacement)));
  }
};
exports.detectAudioType = function detectAudioType(buffer) {
  return { audioType: 'mp3', needMore: false };
};
`
}
