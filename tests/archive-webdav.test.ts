import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, utimes } from 'node:fs/promises'
import path from 'node:path'
import NodeID3 from 'node-id3'
import { archiveTrack, enqueueTrackArchive, type ArchiveTrackJobPayload } from '@/lib/archive/track'
import { appConfig } from '@/lib/config'
import { cleanupArchiveTemp, mediaPaths, storageTarget, withArchiveTemp } from '@/lib/core/storage'
import { db } from '@/lib/db'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { createUser } from '@/lib/db/users'

process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://api.example/music/url?key=test'
const { user } = await createUser({ username: 'archive_fixture', password: randomUUID() })
const dsn = 'https://storage.example/music/'
db.prepare('UPDATE player_profiles SET source_webdav_dsn=? WHERE user_id=?').run(dsn, user.id)
const account = bindQQAuthorization(user.id, 'uin=o701238; qm_keyst=test-key')
const song = {
  source: 'tx' as const,
  songmid: 'fixture',
  name: 'Track',
  singer: 'Artist',
  albumName: 'Album',
  interval: '00:01',
}
const paths = mediaPaths(song)
const input: ArchiveTrackJobPayload = {
  target: storageTarget(account),
  userId: user.id,
  source: 'tx',
  songmid: song.songmid,
  musicInfo: song,
  reason: 'manual',
}
const root = path.join(appConfig.dataDir, 'archive-tmp')

// Synthetic frame headers and zero payload, with no recording or melody.
function mp3(high = false, title = song.name) {
  const frame = Buffer.alloc(high ? 1044 : 417)
  frame.set([255, 251, high ? 224 : 144, 0])
  return NodeID3.write(
    { title, artist: song.singer, album: song.albumName },
    Buffer.concat(Array(39).fill(frame)),
  ) as Buffer
}
function flac() {
  const info = Buffer.alloc(34)
  info.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | 44100n, 10)
  return Buffer.concat([
    Buffer.from('fLaC'),
    Buffer.from([128, 0, 0, 34]),
    info,
    Buffer.from([255, 248]),
    Buffer.alloc(90000),
  ])
}

function mockDav(t: TestContext, options: { best?: string; onDownload?: (url: URL) => Response | number | void; corrupt?: 'stage' | 'final'; conflict?: boolean } = {}) {
  const files = new Map<string, Buffer>()
  const calls: string[] = []
  const qualities: string[] = []
  const name = (url: string) => decodeURIComponent(new URL(url).pathname.slice('/music/'.length))
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit = {}) => {
    const host = new URL(url).host
    if (host === 'api.example') {
      const quality = JSON.parse(String(init.body)).quality
      qualities.push(quality)
      return Response.json({ data: { url: 'https://cdn.example/' + quality } })
    }
    if (host === 'cdn.example') {
      calls.push((init.method ?? 'GET') + ' CDN')
      if (init.method === 'HEAD') return new Response(null, {status:200})
      const status = options.onDownload?.(new URL(url))
      if (status instanceof Response) return status
      if (status) return new Response(null, { status })
      const q = new URL(url).pathname.slice(1)
      if (q !== options.best) return new Response(null, { status: 404 })
      return new Response(new Uint8Array(q === 'flac' ? flac() : mp3(q === '320k')))
    }
    if (init.method === 'PROPFIND') return new Response(null, {status:405})
    if (host !== 'storage.example') return new Response(null, { status: 404 })
    const p = name(String(url))
    const headers = new Headers(init.headers)
    const method = init.method
    calls.push(method + ' ' + p)
    if (method === 'MKCOL') return new Response(null, { status: 405 })
    if (method === 'PUT') {
      assert.match(p, /\.part$/)
      assert.equal(headers.get('if-none-match'), '*')
      files.set(p, Buffer.from(await new Response(init.body).arrayBuffer()))
      return new Response(null, { status: 201 })
    }
    const data = files.get(p)
    if (!data) return new Response(null, { status: 404 })
    if (method === 'COPY') {
      assert.equal(headers.get('if-match'), '"old"')
      files.set(name(headers.get('destination')!), data)
      return new Response(null, { status: 201 })
    }
    if (method === 'MOVE') {
      const target = name(headers.get('destination')!)
      if (files.has(target)) {
        assert.equal(headers.get('overwrite'), 'T')
        assert.match(headers.get('if') ?? '', /\["old"\]/)
      } else assert.equal(headers.get('overwrite'), 'F')
      if (options.conflict) return new Response(null, { status: 412 })
      files.set(target, data)
      files.delete(p)
      return new Response(null, { status: 201 })
    }
    if (method === 'DELETE') {
      if (p === paths.mp3) assert.equal(headers.get('if-match'), '"old"')
      files.delete(p)
      return new Response(null, { status: 204 })
    }
    const corrupt =
      options.corrupt === (p.endsWith('.part') ? 'stage' : 'final') &&
      (p !== paths.mp3 || calls.some((x) => x.startsWith('MOVE')))
    return new Response(method === 'HEAD' ? null : new Uint8Array(corrupt ? Buffer.alloc(data.length) : data), {
      headers: { etag: '"old"', 'content-length': String(data.length) },
    })
  })
  return { files, calls, qualities }
}

test('serialize by target and semantic path, drop private metadata and reject changed destination', async (t) => {
  const { calls } = mockDav(t)
  enqueueTrackArchive({
    ...input,
    musicInfo: { ...song, raw: { cookie: 'secret' }, img: 'https://cdn.example/?token=secret' },
  })
  enqueueTrackArchive(input)
  const rows = db.prepare("SELECT payload_json FROM jobs WHERE type='archive.track'").all() as {
    payload_json: string
  }[]
  assert.equal(rows.length, 2)
  assert.doesNotMatch(rows[0].payload_json, /secret|storage.example/)
  await assert.rejects(archiveTrack({ ...JSON.parse(rows[0].payload_json), target: 'changed' }))
  assert.equal(calls.length, 0)
})

test('download, tag and verify FLAC before conditional deletion of old MP3', async (t) => {
  const { files, calls, qualities } = mockDav(t, { best: 'flac' })
  files.set(paths.mp3, mp3())
  await archiveTrack(input)
  assert.deepEqual(qualities, ['flac'])
  assert.deepEqual([...files.keys()], ['Artist/Album/Artist - Track.flac'])
  assert.ok(files.get(paths.flac)?.includes('TITLE=Track'))
  assert.ok(calls.indexOf('GET ' + paths.flac) < calls.indexOf('DELETE ' + paths.mp3))
  assert.deepEqual(await readdir(root), [])
})

test('all MP3 bitrates share one tier, even when playback URL is stale', async t => {
  const { files, qualities, calls } = mockDav(t, { best: '320k' })
  const old = mp3()
  files.set(paths.mp3, old)
  await archiveTrack({ ...input, playback: { source:'tx', songmid:song.songmid, quality:'320k', url:'https://cdn.example/320k' } })
  assert.deepEqual(qualities, [])
  assert.equal(files.get(paths.mp3), old)
  assert.ok(calls.every(c => c.startsWith('HEAD ') && !c.includes('CDN')))
})

test('existing FLAC repairs only missing sidecars and never contacts audio source', async t => {
  const { files, calls, qualities } = mockDav(t)
  files.set(paths.flac, flac())
  const info = { ...song, albumId: 'sidecar', raw: { songId: 91562 } }
  const { getCachedTextResource, getCachedResource } = await import('@/lib/cache/resources')
  const { qqDesktopLyricsRequest } = await import('@/lib/qq/lyrics')
  const { qqArtworkUrl } = await import('@/lib/qq/artwork')
  const davFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async () => new Response('fixture', { headers: { 'content-type': 'image/jpeg' } }))
  await getCachedTextResource({source:'tx', resourceType:'lyrics', ...qqDesktopLyricsRequest(91562)})
  await getCachedResource({ source:'tx', resourceType:'image', url: qqArtworkUrl('sidecar')! })
  globalThis.fetch = davFetch
  await archiveTrack({ ...input, musicInfo: info })
  assert.equal(files.get(paths.lyrics)?.toString(), 'fixture\n')
  assert.equal(files.get(paths.covers[0])?.toString(), 'fixture')
  assert.ok(!calls.some(c => c.includes('CDN') || c === 'GET ' + paths.flac))
  calls.length = 0
  await archiveTrack({ ...input, musicInfo: info })
  assert.ok(calls.every(c => c.startsWith('HEAD ')))
  assert.deepEqual(qualities, [])
})

test('verified legacy duplicates are cleaned without downloading from CDN', async t => {
  const { files, calls } = mockDav(t, {best:'flac'})
  await archiveTrack(input)
  files.set(paths.mp3, mp3())
  calls.length = 0
  await archiveTrack(input)
  assert.ok(!files.has(paths.mp3))
  assert.ok(!calls.includes('GET CDN'))
})

test('128k is published once when it is the highest advertised quality', async (t) => {
  const { files, qualities } = mockDav(t, { best: '128k' })
  await archiveTrack({...input, musicInfo:{...song, types:[{type:'128k'}]}})
  assert.deepEqual(qualities, ['128k'])
  assert.deepEqual([...files.keys()], [paths.mp3])
})

for (const mode of ['stage', 'final', 'conflict', 'different song'] as const) {
  test('protect previous audio on ' + mode, async (t) => {
    const { files, calls } = mockDav(t, {
      best: 'flac',
      corrupt: mode === 'stage' || mode === 'final' ? mode : undefined,
      conflict: mode === 'conflict',
    })
    const old = mp3(false, mode === 'different song' ? 'Other' : song.name)
    files.set(paths.mp3, old)
    await assert.rejects(archiveTrack(input))
    assert.equal(files.get(paths.mp3), old)
    assert.ok(!calls.includes('DELETE ' + paths.mp3))
    if (mode === 'different song' || mode === 'stage') assert.ok(!calls.some((x) => x.startsWith('MOVE')))
    assert.deepEqual(await readdir(root), [])
  })
}

test('cleanup skips active staging and unrelated directories', async () => {
  await withArchiveTemp(async (active) => {
    const stale = await mkdtemp(path.join(root, 'job-'))
    const unrelated = await mkdtemp(path.join(root, 'other-'))
    for (const dir of [active, stale, unrelated]) await utimes(dir, 1, 1)
    assert.equal(await cleanupArchiveTemp(), 1)
    assert.deepEqual((await readdir(root)).sort(), [active, unrelated].map((d) => path.basename(d)).sort())
  })
})

test('new files use QQ labels even with different separators and album versions', async t => {
  const { files } = mockDav(t, { best: '320k' })
  const qq = { ...song, types:[{type:'320k'}], singer: 'Artist、Guest', albumName: 'Single (2026)' }
  await archiveTrack({ ...input, musicInfo: qq })
  const tags = NodeID3.read(files.get(mediaPaths(qq).mp3)!)
  assert.equal(tags.artist, qq.singer)
  assert.equal(tags.album, qq.albumName)
})

test('worker records selected quality and stops retrying a deterministic duration mismatch', async t => {
  const { processJob } = await import('@/worker/index')
  const { createJob, getJob } = await import('@/lib/jobs')
  const { describeJob } = await import('@/lib/core/job-report')
  const { files } = mockDav(t, { best: 'flac' })
  db.prepare("DELETE FROM jobs WHERE type='archive.track' AND user_id=?").run(user.id)
  const job = createJob({ type:'archive.track', userId:user.id, payload:{
    ...input, musicInfo:{ ...song, interval:'3:24' },
  } })
  await processJob('archive.track')
  const result = getJob(job.id)!
  assert.equal(result.status, 'failed')
  assert.equal(result.attempts, 1)
  const report = describeJob(result)
  assert.match(String(report.fields.FLAC), /时长不符.*204 秒/)
  assert.doesNotMatch(JSON.stringify(report.fields), /https:|token=|key=/)
  assert.equal(report.sources[0].url, 'https://cdn.example/flac')
  assert.equal(files.size, 0)
})

test('archive retry policy distinguishes rate limits, outages and permanent errors', async () => {
  const { archiveFailure } = await import('@/lib/core/archive-errors')
  for (const status of [403, 404, 412, 429, 503]) {
    const failure = archiveFailure('上传音频', new Error('WebDAV MOVE failed: ' + status))
    assert.equal(failure.retryable, status === 429 || status === 503)
    assert.match(failure.message, new RegExp(String(status)))
  }
  assert.doesNotMatch(archiveFailure('检查文件', new Error('https://user:secret@example.org')).message, /secret/)
})

function queuePlayback(quality: '128k' | '320k' | 'flac', token = 'SECRET') {
  return enqueueTrackArchive({...input, reason:'playback_completed'}, {
    source:'tx', songmid:song.songmid, quality, url:'https://cdn.example/' + quality + '?token=' + token,
    ekey:'PRIVATE',
  })
}

function latestArchive() {
  return db.prepare("SELECT id,status,payload_json FROM jobs WHERE type='archive.track' ORDER BY id DESC LIMIT 1")
    .get() as {status:string, id:number, payload_json:string}
}

test('playback retains task details, uses each link and skips equal or lower audio', async t => {
  const {processJob} = await import('@/worker/index')
  const options = {best:'128k', onDownload(u: URL) { downloads.push(u.searchParams.get('token')) }}
  const downloads: (string|null)[] = []
  const {files,qualities} = mockDav(t, options)
  for (const quality of ['128k','320k','320k','flac','128k'] as const) {
    options.best = quality
    queuePlayback(quality)
    const queued = latestArchive()
    assert.equal(JSON.parse(queued.payload_json).playback.ekey,'PRIVATE')
    await processJob('archive.track')
    assert.equal(latestArchive().status,'completed')
    assert.equal(JSON.parse(latestArchive().payload_json).playback.ekey,'PRIVATE')
    assert.equal(files.size,1)
  }
  assert.ok(files.has(paths.flac))
  assert.deepEqual(downloads,['SECRET','SECRET'])
  assert.deepEqual(qualities,[])
})

test('same song jobs stay distinct, run in order and never overlap', async t => {
  const {processJob} = await import('@/worker/index')
  const {claimJobById, claimNextJob, getJob} = await import('@/lib/jobs')
  const {describeJob} = await import('@/lib/core/job-report')
  const downloads: string[] = []
  const options = {best:'128k', onDownload(u: URL) {
    downloads.push(u.search)
    if (downloads.length === 1) {
      queuePlayback('320k','third')
      assert.equal(claimNextJob({type:'archive.track'}),null)
    }
  }}
  const {files,qualities} = mockDav(t,options)
  queuePlayback('128k','first')
  const first = latestArchive()
  queuePlayback('flac','second')
  const second = latestArchive()
  assert.notEqual(first.id,second.id)
  assert.equal(claimJobById({id:second.id}),null)
  await processJob('archive.track')
  assert.ok(files.has(paths.mp3))
  assert.equal(getJob(first.id)?.status,'completed')
  assert.equal(getJob(second.id)?.status,'queued')
  const report = describeJob(getJob(first.id)!)
  assert.equal(report.sources[0].url,'https://cdn.example/128k?token=first')
  assert.equal(report.sources[0].ekey,'PRIVATE')
  options.best = 'flac'
  await processJob('archive.track')
  await processJob('archive.track')
  assert.deepEqual(downloads,['?token=first','?token=second'])
  assert.deepEqual(qualities,[])
  assert.deepEqual([...files.keys()],[paths.flac])
  assert.equal(latestArchive().status,'completed')
})

for (const status of [401,403,410]) {
  test('expired playback URL retries from FLAC on HTTP ' + status, async t => {
    const {processJob} = await import('@/worker/index')
    const {files,qualities} = mockDav(t,{best:'flac',onDownload:u=>u.search ? status : undefined})
    queuePlayback('128k')
    await processJob('archive.track')
    assert.deepEqual(qualities,['flac'])
    assert.ok(files.has(paths.flac))
    assert.equal(JSON.parse(latestArchive().payload_json).playback.ekey,'PRIVATE')
  })
}

test('CDN failure retries only once at the highest quality, without a URL probe', async t => {
  const {processJob} = await import('@/worker/index')
  const {qualities,calls} = mockDav(t,{onDownload:()=>503})
  queuePlayback('128k')
  await processJob('archive.track')
  assert.deepEqual(calls.filter(c=>c.includes('CDN')), ['GET CDN','GET CDN'])
  assert.deepEqual(qualities,['flac'])
  assert.equal(latestArchive().status,'failed')
  assert.equal(JSON.parse(latestArchive().payload_json).playback.ekey,'PRIVATE')
})

test('explicit expiry skips the stale GET and fetches the highest advertised quality once', async t => {
  const {processJob} = await import('@/worker/index')
  const {files,qualities,calls} = mockDav(t,{best:'320k'})
  enqueueTrackArchive({...input, musicInfo:{...song,types:[{type:'320k'}]}, reason:'playback_completed'}, {
    source:'tx', songmid:song.songmid, quality:'128k', expiresAt:new Date(0), url:'https://cdn.example/old?token=expired',
  })
  await processJob('archive.track')
  assert.deepEqual(qualities,['320k'])
  assert.deepEqual(calls.filter(c=>c.includes('CDN')), ['GET CDN'])
  assert.ok(files.has(paths.mp3))
})

test('pending links remain in task details after cancellation and are never reused after a target change', async () => {
  const {rememberPlayback,playbackSource} = await import('@/lib/core/playback-source')
  const source = {source:'tx' as const, songmid:song.songmid,quality:'320k' as const,url:'https://cdn.example/320k'}
  const context = {client:'test'}
  rememberPlayback(account,song,context,source)
  for (const changed of [{userId:'other'},{qqUin:'other'},{webdavDsn:'https://different.example/'}]) {
    assert.equal(playbackSource({...account,...changed},song.songmid,context),undefined)
  }
  assert.equal(playbackSource(account,song.songmid,context,'2020-01-01T00:00:00Z'),undefined)
  assert.equal(playbackSource(account,song.songmid,context),source)
  queuePlayback('320k')
  db.prepare("UPDATE jobs SET status='skipped' WHERE type='archive.track' AND status='queued'").run()
  assert.equal(JSON.parse(latestArchive().payload_json).playback.ekey,'PRIVATE')
})

test('existing MP3 skips even an expired MP3 link', async t => {
  const {processJob} = await import('@/worker/index')
  const {files, qualities, calls} = mockDav(t, {best:'flac'})
  files.set(paths.mp3, mp3(true))
  enqueueTrackArchive({...input, reason:'playback_completed'}, {
    source:'tx', songmid:song.songmid, quality:'128k', expiresAt:new Date(0), url:'https://cdn.example/expired',
  })
  await processJob('archive.track')
  assert.ok(calls.includes('HEAD ' + paths.flac))
  assert.deepEqual(qualities, [])
  assert.deepEqual([...files.keys()], [paths.mp3])
  assert.ok(!calls.some(c => c.includes('CDN')))
})

test('valid lower-quality link skips audio GET when the destination already has a better file', async t => {
  const {processJob} = await import('@/worker/index')
  const {files, qualities, calls} = mockDav(t, {best:'128k'})
  files.set(paths.mp3,mp3(true))
  queuePlayback('128k')
  await processJob('archive.track')
  assert.ok(calls.includes('HEAD ' + paths.flac))
  assert.ok(!calls.includes('GET CDN'))
  assert.deepEqual(qualities, [])
  assert.equal(latestArchive().status, 'completed')
})

test('a higher quality may replace a larger file after validation', async t => {
  const {files} = mockDav(t, {best:'flac'})
  const previous = NodeID3.update({composer: 'a'.repeat(120000)}, mp3()) as Buffer
  files.set(paths.mp3, previous)
  await archiveTrack(input)
  assert.deepEqual([...files.keys()], [paths.flac])
  assert.ok(files.get(paths.flac)!.length < previous.length)
})

test('an incomplete body gets one fresh download even at the same quality', async t => {
  const { files, qualities, calls } = mockDav(t, {
    best: 'flac',
    onDownload(url) {
      if (url.search) return new Response(new Uint8Array(flac()), { headers: { 'content-length': String(flac().length + 1) } })
    },
  })
  await archiveTrack({ ...input, playback: { source:'tx', songmid:song.songmid, quality:'flac', url:'https://cdn.example/flac?first' } })
  assert.deepEqual(qualities, ['flac'])
  assert.deepEqual(calls.filter(c => c.includes('CDN')), ['GET CDN', 'GET CDN'])
  assert.ok(files.has(paths.flac))
})

test('one WebDAV directory query covers all assets and a fallback job never resolves audio', async t => {
  let count = 0
  const xml = (file: string) => '<d:response><d:href>/music/' + file + '</d:href><d:propstat><d:prop><d:getcontentlength>512</d:getcontentlength><d:getetag>&quot;tag&quot;</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
  t.mock.method(globalThis,'fetch',async (_: URL, init: RequestInit) => {
    count++
    assert.equal(init.method,'PROPFIND')
    assert.equal(new Headers(init.headers).get('depth'),'1')
    const body = [paths.directory+'/',paths.flac,paths.lyrics,paths.covers[0]].map(f =>
      f.endsWith('/') ? xml(encodeURI(f)).replace('200 OK','404 Not Found') : xml(encodeURI(f))).join('')
    return new Response('<d:multistatus xmlns:d="DAV:">'+body+'</d:multistatus>',{status:207})
  })
  const payload = {...input,musicInfo:{...song,albumId:'fixture'}}
  const result = await archiveTrack(payload)
  assert.equal(result.fields?.['歌词'],'已存在')
  assert.equal(result.fields?.['封面'],'已存在')
  assert.equal(count,1)
  const fallback = await archiveTrack({...payload,reason:'webdav_assets'})
  assert.match(String(fallback.fields?.['音频']),/仅补全/)
  assert.equal(count,2)
})

test('an asset failure produces a warning without blocking audio or repeating its download', async t => {
  const {files,calls} = mockDav(t,{best:'flac'})
  const original = globalThis.fetch
  t.mock.method(globalThis,'fetch', async (url: URL, init:RequestInit = {}) => {
    if (init.method === 'HEAD' && String(url).endsWith('.lrc')) return new Response(null,{status:500})
    return original(url,init)
  })
  const result = await archiveTrack(input)
  assert.match(result.warning!,/歌词.*HEAD.*500/)
  assert.ok(files.has(paths.flac))
  await archiveTrack({...input,reason:'webdav_assets'})
  assert.equal(calls.filter(c=>c==='GET CDN').length,1)
  assert.equal(calls.filter(c=>c==='GET '+paths.flac).length,1)
})

test('WebDAV PUT failure on lyrics leaves the audio completed and the job in warning', async t => {
  const { processJob } = await import('@/worker/index')
  const { getCachedTextResource } = await import('@/lib/cache/resources')
  const { qqDesktopLyricsRequest } = await import('@/lib/qq/lyrics')
  const {files, calls} = mockDav(t,{best:'flac'})
  const original = globalThis.fetch
  t.mock.method(globalThis,'fetch', async (url: URL, init:RequestInit = {}) => {
    if (new URL(url).hostname === 'u.y.qq.com') return new Response('fixture')
    if (init.method === 'PUT' && new Headers(init.headers).get('content-type')?.startsWith('text/plain')) {
      await new Response(init.body).arrayBuffer()
      return new Response(null,{status:500})
    }
    return original(url,init)
  })
  await getCachedTextResource({source:'tx', resourceType:'lyrics', ...qqDesktopLyricsRequest(91564)})
  enqueueTrackArchive({...input,musicInfo:{...song,raw:{songId:91564}}})
  await processJob('archive.track')
  const job = latestArchive()
  assert.equal(job.status,'warning')
  assert.ok(files.has(paths.flac))
  assert.equal(calls.filter(c => c==='GET CDN').length,1)
  const {readReport} = await import('@/lib/core/job-report')
  assert.match(String(readReport(job.id)?.fields?.['歌词']),/PUT.*500/)
})
