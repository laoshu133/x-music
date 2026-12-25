import { requireQQLoginState } from './account'
import { buildQQFavoriteComm } from './favorites'
import type { QQPlaylistDetail } from '@/lib/types'
import { decodeHtml } from './format'
import { qqGet, QQMusicError, qqSignedEncryptedPost, qqSignedPost } from './http'
import { compactSongs, mapQQPlaylistDetailInfo, type QQSong } from './mapper'

type QQPlaylistDetailResponse = {
  code: number
  cdlist?: Array<{
    disstid?: string | number
    dissname?: string
    logo?: string
    desc?: string
    nickname?: string
    visitnum?: number
    songlist?: QQSong[]
  }>
}

function parsePlaylistId(idOrUrl: string) {
  if (/^\d+$/.test(idOrUrl)) return idOrUrl
  const playlistMatch = idOrUrl.match(/\/playlist\/(\d+)/)
  if (playlistMatch?.[1]) return playlistMatch[1]
  const queryMatch = idOrUrl.match(/[?&]id=(\d+)/)
  if (queryMatch?.[1]) return queryMatch[1]
  throw new QQMusicError('Invalid QQ playlist id')
}

export async function getQQPlaylistDetail(idOrUrl: string, cookie?: string): Promise<QQPlaylistDetail> {
  const id = parsePlaylistId(idOrUrl)
  const params = new URLSearchParams({
    type: '1',
    json: '1',
    utf8: '1',
    onlysong: '0',
    new_format: '1',
    disstid: id,
    loginUin: '0',
    hostUin: '0',
    format: 'json',
    inCharset: 'utf8',
    outCharset: 'utf-8',
    notice: '0',
    platform: 'yqq.json',
    needNewCode: '0',
  })
  const data = await qqGet<QQPlaylistDetailResponse>(
    `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?${params}`,
    {
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...(cookie ? { cookie } : {}),
        referer: `https://y.qq.com/n/yqq/playsquare/${id}.html`,
      },
    },
  )
  if (data.code !== 0 || !data.cdlist?.[0]) {
    throw new QQMusicError('QQ playlist detail request failed', undefined, data)
  }

  const cd = data.cdlist[0]
  if (cd.disstid != null && String(cd.disstid) !== id) throw new QQMusicError('Unexpected playlist', 502)
  const list = compactSongs(cd.songlist ?? [])
  const info = {
    ...mapQQPlaylistDetailInfo(cd),
    id,
    desc: decodeHtml(cd.desc),
    total: list.length,
  }

  return {
    source: 'tx',
    info,
    list,
    page: 1,
    limit: list.length,
    total: list.length,
  }
}

type WriteResult = { tid?: number | string; dirId?: number; dirName?: string }
type WriteResponse = { code: number; req_0?: { code: number; data?: { retCode?: number; result?: WriteResult } } }

export async function writeQQPlaylist(cookie: string, method: 'AddPlaylist' | 'EditPlaylist' | 'DelPlaylist' | 'AddSonglist' | 'DelSonglist',
  param: Record<string, unknown>) {
  const login = requireQQLoginState({ cookie })
  const detail = method.endsWith('Songlist')
  const response = await qqSignedEncryptedPost<WriteResponse>({
    comm: buildQQFavoriteComm(login),
    req_0: { module: 'music.musicasset.' + (detail ? 'PlaylistDetailWrite' : 'PlaylistBaseWrite'), method, param },
  }, { headers: { cookie: login.cookie }, signal: AbortSignal.timeout(10000) })
  const item = response.req_0
  if (response.code !== 0 || item?.code !== 0 || item.data?.retCode !== 0) {
    throw new QQMusicError('QQ playlist write rejected', 502)
  }
  const result = item.data.result
  if (!detail && method !== 'EditPlaylist' && (!result?.dirId || (method === 'DelPlaylist' && result.dirId !== param.dirId))) {
    throw new QQMusicError('QQ playlist change not confirmed', 502)
  }
  return result
}

type Directory = {
  id: number | string; dirid: number; host_uin?: number; encrypt_uin?: string
  title: string; desc: string; picurl: string; picurl2: string; dir_show: number
  vec_tagid?: number[]; tag?: { id: number }[]
}

export async function getQQPlaylistMetadata(cookie: string, id: string, dirId: number) {
  const login = requireQQLoginState({ cookie })
  const { g_tk } = buildQQFavoriteComm(login)
  const response = await qqSignedPost<{
    code: number; req?: { code: number; data?: { dirinfo?: Directory } }
  }>({
    comm: { ct: 24, cv: 4747474, uin: login.uin, g_tk, authst: login.qqmusicKey },
    req: {
      module: 'music.srfDissInfo.aiDissInfo', method: 'uniform_get_Dissinfo',
      param: { dirid: dirId, optype: 3, tag: 1, userinfo: 0, pic_dpi: 300 },
    },
  }, { headers: { cookie: login.cookie }, signal: AbortSignal.timeout(10000) })
  const d = response.req?.data?.dirinfo
  const tags = Array.isArray(d?.tag) ? d.tag.map(t => t.id) : undefined
  const ids = d?.vec_tagid?.length ? d.vec_tagid : tags ?? d?.vec_tagid
  if (response.code !== 0 || response.req?.code !== 0 || !d || String(d.id) !== id || d.dirid !== dirId ||
    (!d.host_uin && !d.encrypt_uin) || (d.host_uin && String(d.host_uin) !== login.uin) ||
    (d.encrypt_uin && d.encrypt_uin !== login.encryptedUin) ||
    typeof d.title !== 'string' || !d.title.trim() || typeof d.desc !== 'string' ||
    typeof d.picurl !== 'string' || typeof d.picurl2 !== 'string' || !Number.isSafeInteger(d.dir_show) ||
    !Array.isArray(ids) || ids.some(tag => !Number.isSafeInteger(tag) || tag <= 0) ||
    (tags?.length && tags.join(',') !== ids.join(','))) {
    throw new QQMusicError('QQ playlist metadata could not be verified', 502)
  }
  return { name: d.title, comment: d.desc, image: d.picurl, image2: d.picurl2, tags: ids.join(','), visibility: d.dir_show }
}
