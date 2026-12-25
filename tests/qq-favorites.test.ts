import { createUser } from '@/lib/db/users'
import { bindQQAuthorization } from '@/lib/db/accounts'
import { readFavorites, setSongFavorite } from '@/lib/core/favorites'
import { librarySongs } from '@/lib/core/media-library'
import { ensureTrack } from '@/lib/cache/store'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setQQFavoriteSong } from '@/lib/qq/favorites'
import { db } from '@/lib/db'
import type { MusicInfo } from '@/lib/types'
import { decryptQQMusicAg1Request, qqMusicGtk } from '@/lib/qq/crypto'

const originalFetch = globalThis.fetch

test.afterEach(() => {
  globalThis.fetch = originalFetch
})

test('setQQFavoriteSong writes like playlist through signed PlaylistDetailWrite request', async () => {
  const requests: Array<{ url: string; body: any; headers: Headers }> = []

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init)
    const body = JSON.parse(decryptQQMusicAg1Request(String(init?.body)))
    requests.push({
      url: String(url),
      body,
      headers: request.headers,
    })

    if (body?.req_0?.method === 'IsSongFanByMid') {
      return Response.json({
        code: 0,
        req_0: { code: 0, data: { m_fan: { '003aAYrm3GE0Ac': true } } },
      })
    }
    return Response.json({
      code: 0,
      req_0: {
        code: 0,
        data: {
          retCode: 0,
          result: {
            dirId: 201,
            songlist: [{ backendSongId: 449205, songId: 449205, songType: 0 }],
          },
        },
      },
    })
  }) as typeof fetch

  const result = await setQQFavoriteSong({
    cookie: 'uin=o123456; qm_keyst=test-key; euin=encrypted-uin',
    songmid: '003aAYrm3GE0Ac',
    favorited: true,
    raw: { songId: 449205, songType: 0 },
  })

  assert.equal(result.synced, true)
  assert.equal(result.favorited, true)
  assert.equal(result.verified, true)
  assert.equal(requests.length, 2)
  assert.match(requests[0].url, /^https:\/\/u6\.y\.qq\.com\/cgi-bin\/musics\.fcg\?_=\d+&encoding=ag-1&sign=/)
  assert.equal(requests[0].headers.get('cookie'), 'uin=o123456; qm_keyst=test-key; euin=encrypted-uin')
  assert.equal(requests[0].body.comm.g_tk, qqMusicGtk('test-key'))
  assert.equal(requests[0].body.comm.g_tk_new_20200303, qqMusicGtk('test-key'))
  assert.equal(requests[0].body.req_0.module, 'music.musicasset.PlaylistDetailWrite')
  assert.equal(requests[0].body.req_0.method, 'AddSonglist')
  assert.deepEqual(requests[0].body.req_0.param, {
    dirId: 201,
    tid: 0,
    bFmtUtf8: true,
    v_songInfo: [{ songId: 449205, songType: 0 }],
  })
  assert.equal(requests[1].body.req_0.method, 'IsSongFanByMid')
})

test('setQQFavoriteSong resolves a missing numeric songId before writing', async () => {
  const requests: Array<{ pathname: string; body: any }> = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = new URL(String(url))
    const body = requestUrl.hostname === 'u6.y.qq.com'
      ? JSON.parse(decryptQQMusicAg1Request(String(init?.body)))
      : JSON.parse(String(init?.body))
    requests.push({ pathname: requestUrl.pathname, body })
    if (requestUrl.pathname.endsWith('/musicu.fcg')) {
      return Response.json({
        code: 0,
        songinfo: {
          code: 0,
          data: {
            track_info: {
              id: 778899,
              mid: 'NO_ID',
              title: 'Resolved Song',
              singer: [{ name: 'Resolved Artist' }],
              album: { name: 'Resolved Album', mid: 'resolved-album' },
              file: { media_mid: 'NO_ID', size_320mp3: 1024 },
            },
          },
        },
      })
    }
    if (body?.req_0?.method === 'IsSongFanByMid') {
      return Response.json({
        code: 0,
        req_0: { code: 0, data: { m_fan: { 'NO_ID': true } } },
      })
    }
    return Response.json({ code: 0, req_0: { code: 0 } })
  }) as typeof fetch

  await setQQFavoriteSong({
    cookie: 'uin=o123456; qm_keyst=test-key; euin=encrypted-uin',
    songmid: 'NO_ID',
    favorited: true,
    raw: { songmid: 'NO_ID' },
  })
  assert.equal(requests.length, 3)
  assert.equal(requests[0].pathname, '/cgi-bin/musicu.fcg')
  assert.match(requests[1].pathname, /\/cgi-bin\/musics\.fcg$/)
  assert.deepEqual(requests[1].body.req_0.param.v_songInfo, [{ songId: 778899, songType: 0 }])
  assert.equal(requests[2].body.req_0.method, 'IsSongFanByMid')
})

test('setQQFavoriteSong accepts idempotent remove only when readback confirms the state', async () => {
  let method = ''
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(decryptQQMusicAg1Request(String(init?.body)))
    method = body.req_0.method
    if (method === 'IsSongFanByMid') {
      return Response.json({
        code: 0,
        req_0: { code: 0, data: { m_fan: { '003aAYrm3GE0Ac': false } } },
      })
    }
    return Response.json({
      code: 0,
      req_0: { code: 80105, data: { retCode: 0 } },
    })
  }) as typeof fetch

  const result = await setQQFavoriteSong({
    cookie: 'uin=o123456; qm_keyst=test-key; euin=encrypted-uin',
    songmid: '003aAYrm3GE0Ac',
    favorited: false,
    raw: { songId: 449205, songType: 0 },
  })

  assert.equal(method, 'IsSongFanByMid')
  assert.equal(result.synced, true)
  assert.equal(result.verified, true)
})

test('setQQFavoriteSong rejects a mutation when readback keeps the old favorite state', async () => {
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(decryptQQMusicAg1Request(String(init?.body)))
    if (body.req_0.method === 'IsSongFanByMid') {
      return Response.json({
        code: 0,
        req_0: { code: 0, data: { m_fan: { '003aAYrm3GE0Ac': true } } },
      })
    }
    return Response.json({ code: 0, req_0: { code: 0, data: { retCode: 0 } } })
  }) as typeof fetch

  await assert.rejects(
    () => setQQFavoriteSong({
      cookie: 'uin=o123456; qm_keyst=test-key; euin=encrypted-uin',
      songmid: '003aAYrm3GE0Ac',
      favorited: false,
      raw: { songId: 449205, songType: 0 },
    }),
    /did not match the requested action/,
  )
})

test('all QQ pages merge with bound play events and never include unrelated tracks or create archive jobs', async () => {
  const { user } = await createUser({ username: 'qqfavorites', password: crypto.randomUUID() })
  const account = bindQQAuthorization(user.id, 'uin=o670001; qm_keyst=fixture; euin=fake')
  const song: MusicInfo = { source: 'tx', songmid: 'first', name: 'First', singer: 'Tests', raw: { songId: 99 } }
  const track = ensureTrack(song)
  const insert = db.prepare('INSERT INTO play_events(user_id,binding,track_id,quality) VALUES (?,?,?,?)')
  for (let i = 0; i < 105; i++) {
    const item = ensureTrack({ ...song, songmid: 'history' + i })
    insert.run(account.userId, account.qqUin, item.id, '320k')
  }
  insert.run(account.userId, account.qqUin, track.id, '320k')
  insert.run(account.userId, 'other', ensureTrack({ ...song, songmid: 'foreign' }).id, '320k')
  ensureTrack({ ...song, songmid: 'unplayed' })
  const pages: number[] = []
  globalThis.fetch = async (_, init) => {
    const { method, param } = JSON.parse(decryptQQMusicAg1Request(String(init?.body))).req_0
    if (method === 'CgiGetDiss') {
      pages.push(param.song_begin)
      const songlist = Array.from({ length: param.song_begin ? 1 : 100 }, (_, i) =>
        ({ mid: param.song_begin ? 'last' : i ? 'qq' + i : 'first', title: 'Fixture' }))
      return Response.json({ code: 0, req_0: { code: 0, data: { songlist, total_song_num: 101 } } })
    }
    return Response.json({ code: 0, req_0: { code: 0, data: { retCode: 0, m_fan: { first: false } } } })
  }
  assert.equal((await librarySongs(account)).length, 206)
  assert.deepEqual(pages, [0, 100])
  const before = db.prepare('SELECT count(*) FROM jobs').pluck().get()
  await setSongFavorite({ ...account, webdavDsn: 'https://archive.invalid' }, song, false)
  assert.equal((await readFavorites(account)).length, 100)
  assert.equal((await librarySongs(account)).length, 206)
  assert.equal(db.prepare('SELECT count(*) FROM jobs').pluck().get(), before)
  assert.deepEqual(pages, [0, 100])
})
