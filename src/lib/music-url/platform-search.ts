import { createCipheriv, createHash } from 'node:crypto'
import { decodeHtml, formatDuration } from '@/lib/qq/format'
import type { MusicQuality } from '@/lib/types'

export const desktopSearchSources = ['kw', 'kg', 'wy', 'mg'] as const
export type SearchSource = (typeof desktopSearchSources)[number]

export interface PlatformSong {
  source: SearchSource
  musicId: string
  name: string
  singer: string
  albumName: string
  albumId?: string
  interval: string
  qualities: MusicQuality[]
  hash?: string
  qualityHashes?: Partial<Record<MusicQuality, string>>
  albumAudioId?: string
  copyrightId?: string
}

type SearchRecord = Record<string, unknown>
type Search = (keyword: string, signal: AbortSignal) => Promise<PlatformSong[]>

const limit = '25'
const desktopUserAgent = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36'

export function searchPlatformSongs(source: SearchSource, keyword: string, signal: AbortSignal): Promise<PlatformSong[]> {
  return platformSearch[source](keyword, signal)
}

const platformSearch: Record<SearchSource, Search> = {
  kw: searchKuwo,
  kg: searchKugou,
  wy: searchNetease,
  mg: searchMigu,
}

async function searchKuwo(keyword: string, signal: AbortSignal): Promise<PlatformSong[]> {
  const result = await request('https://search.kuwo.cn/r.s', {
    client: 'kt', all: keyword, pn: '0', rn: limit, uid: '794762570', ver: 'kwplayer_ar_9.2.2.1',
    vipver: '1', show_copyright_off: '1', newver: '1', ft: 'music', cluster: '0', strategy: '2012',
    encoding: 'utf8', rformat: 'json', vermerge: '1', mobi: '1', issubtitle: '1',
  }, { signal })
  if (String(result.TOTAL) === '0') return []
  if (!Array.isArray(result.abslist) || String(result.SHOW) === '0') throw new Error('Invalid Kuwo search response')
  return records(result.abslist).flatMap(item => {
    const musicId = string(item.MUSICRID).replace(/^MUSIC_/, '')
    if (!musicId) return []
    const rates = new Set(Array.from(string(item.N_MINFO).matchAll(/level:\w+,bitrate:(\d+),format:\w+,size:[\w.]+/g), match => match[1]))
    const qualities: MusicQuality[] = []
    if (rates.has('2000')) qualities.push('flac')
    if (rates.has('320')) qualities.push('320k')
    if (rates.has('128')) qualities.push('128k')
    return [{
      source: 'kw', musicId, qualities,
      name: decodeHtml(string(item.SONGNAME)),
      singer: decodeHtml(string(item.ARTIST)).replace(/&/g, '、'),
      albumName: decodeHtml(string(item.ALBUM)),
      albumId: string(item.ALBUMID),
      interval: duration(item.DURATION),
    }]
  })
}

async function searchKugou(keyword: string, signal: AbortSignal): Promise<PlatformSong[]> {
  const result = await request('https://songsearch.kugou.com/song_search_v2', {
    platform: 'AndroidFilter', iscorrection: '1', keyword, hifiquality: '0', pagesize: limit,
    PrivilegeFilter: '0', page: '1',
  }, { signal })
  const items = record(result.data).lists
  if (result.error_code !== 0 || !Array.isArray(items)) throw new Error('Invalid Kugou search response')
  const seen = new Set<string>()
  return records(items).flatMap(item => [item, ...records(item.Grp)]).flatMap(item => {
    const musicId = string(item.Audioid)
    const hash = string(item.FileHash)
    const key = musicId + ':' + hash
    if (!musicId || seen.has(key)) return []
    seen.add(key)
    const qualityHashes: PlatformSong['qualityHashes'] = {}
    if (Number(item.FileSize) > 0 && hash) qualityHashes['128k'] = hash
    if (Number(item.HQFileSize) > 0 && string(item.HQFileHash)) qualityHashes['320k'] = string(item.HQFileHash)
    if (Number(item.SQFileSize) > 0 && string(item.SQFileHash)) qualityHashes.flac = string(item.SQFileHash)
    return [{
      source: 'kg', musicId, hash, qualityHashes, qualities: Object.keys(qualityHashes) as MusicQuality[],
      name: decodeHtml([string(item.OriSongName), string(item.Suffix)].filter(Boolean).join(' ')),
      singer: decodeHtml(singerNames(item.Singers)),
      albumName: decodeHtml(string(item.AlbumName)),
      albumId: string(item.AlbumID),
      albumAudioId: string(item.MixSongID),
      interval: duration(item.Duration),
    }]
  })
}

async function searchNetease(keyword: string, signal: AbortSignal): Promise<PlatformSong[]> {
  const path = '/api/search/song/list/page'
  const payload = JSON.stringify({
    keyword, needCorrect: '1', channel: 'typing', offset: 0, scene: 'normal', total: true, limit: Number(limit),
  })
  const digest = md5('nobody' + path + 'use' + payload + 'md5forencrypt')
  const cipher = createCipheriv('aes-128-ecb', 'e82ckenh8dichen8', null)
  const params = Buffer.concat([cipher.update([path, payload, digest].join('-36cd479b6b5-')), cipher.final()])
    .toString('hex').toUpperCase()
  const result = await request('https://interface.music.163.com/eapi/batch', {}, {
    method: 'POST', signal, body: new URLSearchParams({ params }),
    headers: {
      origin: 'https://music.163.com',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
    },
  })
  if (result.code !== 200) throw new Error('Invalid NetEase search response')
  return records(record(result.data).resources).flatMap(resource => {
    const item = record(record(resource.baseInfo).simpleSongData)
    const musicId = string(item.id)
    if (!musicId) return []
    const maxBitrate = record(item.privilege).maxbr
    const qualities: MusicQuality[] = []
    if (maxBitrate === 999000) qualities.push('flac')
    if (maxBitrate === 999000 || maxBitrate === 320000) qualities.push('320k')
    if (maxBitrate === 999000 || maxBitrate === 320000 || maxBitrate === 192000 || maxBitrate === 128000) qualities.push('128k')
    const album = record(item.al)
    return [{
      source: 'wy', musicId, qualities,
      name: string(item.name),
      singer: singerNames(item.ar),
      albumName: string(album.name),
      albumId: string(album.id),
      interval: duration(item.dt, 1000),
    }]
  })
}

async function searchMigu(keyword: string, signal: AbortSignal): Promise<PlatformSong[]> {
  const timestamp = String(Date.now())
  const deviceId = '963B7AA0D21511ED807EE5846EC87D20'
  const sign = md5(keyword + '6cdc72a439cef99a3418d2a78aa28c73yyapp2d16148780a1dcc7408e06336b98cfd50' + deviceId + timestamp)
  const result = await request('https://jadeite.migu.cn/music_search/v3/search/searchAll', {
    isCorrect: '0', isCopyright: '1', pageSize: limit, text: keyword, pageNo: '1', sort: '0', sid: 'USS',
    searchSwitch: '{"song":1,"album":0,"singer":0,"tagSong":1,"mvSong":0,"bestShow":1,"songlist":0,"lyricSong":0}',
  }, {
    signal,
    headers: {
      uiVersion: 'A_music_3.6.1', deviceId, timestamp, sign, channel: '0146921',
      'user-agent': 'Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30',
    },
  })
  if (result.code !== '000000') throw new Error('Invalid Migu search response')
  const groups = record(result.songResultData).resultList
  if (!Array.isArray(groups)) return []
  const seen = new Set<string>()
  return groups.flatMap(records).flatMap(item => {
    const musicId = string(item.songId)
    const copyrightId = string(item.copyrightId)
    if (!musicId || !copyrightId || seen.has(copyrightId)) return []
    seen.add(copyrightId)
    const formats = new Set(records(item.audioFormats).map(format => format.formatType))
    const qualities: MusicQuality[] = []
    if (formats.has('SQ')) qualities.push('flac')
    if (formats.has('HQ')) qualities.push('320k')
    if (formats.has('PQ')) qualities.push('128k')
    return [{
      source: 'mg', musicId, copyrightId, qualities,
      name: string(item.name),
      singer: singerNames(item.singerList),
      albumName: string(item.album),
      albumId: string(item.albumId),
      interval: duration(item.duration),
    }]
  })
}

async function request(path: string, query: Record<string, string>, init: RequestInit): Promise<SearchRecord> {
  const url = new URL(path)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  // The upstream search protocols encode spaces as %20.
  const headers = new Headers(init.headers)
  if (!headers.has('user-agent')) headers.set('user-agent', desktopUserAgent)
  const response = await fetch(url.href.replace(/\+/g, '%20'), { ...init, headers, redirect: 'error', cache: 'no-store' })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Search returned HTTP ' + response.status)
  }
  return record(await response.json())
}

function record(value: unknown): SearchRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as SearchRecord : {}
}

function records(value: unknown): SearchRecord[] {
  return Array.isArray(value) ? value.map(record) : []
}

function string(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' ? value.trim() : ''
}

function singerNames(value: unknown): string {
  return records(value).map(singer => string(singer.name)).filter(Boolean).join('、')
}

function duration(value: unknown, unit = 1): string {
  const seconds = Number(value) / unit
  return Number.isFinite(seconds) ? formatDuration(seconds) : ''
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex')
}
