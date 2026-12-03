import { getCachedTextResource } from '@/lib/cache/resources'
import type { MusicInfo } from '@/lib/types'
import { decodeQrc } from './qrc-decode'

const qqApiUrl = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
const qqDesktopComm = { ct: '19', cv: '1859', uin: '0' }
const lyricsResource = { source: 'tx', resourceType: 'lyrics' } as const

interface QQResponse<T> {
  code?: number
  req?: { code?: number; data?: T }
}

export async function getQQLyrics(
  songmid: string,
  options: { songId?: number; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const songId = options.songId || await resolveLyricSongId(songmid, timeoutMs)
  if (!songId) return undefined
  return getCachedTextResource({
    ...lyricsResource,
    ...qqDesktopLyricsRequest(songId),
    headers: {
      'content-type': 'application/json',
      referer: 'https://y.qq.com',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36',
    },
    timeoutMs,
    transform: decodeDesktopLyrics,
  }).catch(() => undefined)
}

export function qqDesktopLyricsRequest(songId: number) {
  return {
    url: qqApiUrl,
    method: 'POST',
    body: JSON.stringify({
      comm: qqDesktopComm,
      req: {
        method: 'GetPlayLyricInfo',
        module: 'music.musichallSong.PlayLyricInfo',
        param: {
          format: 'json', crypt: 1, ct: 19, cv: 1873, interval: 0, lrc_t: 0,
          qrc: 1, qrc_t: 0, roma: 1, roma_t: 0, songID: songId, trans: 1, trans_t: 0, type: -1,
        },
      },
    }),
  }
}

export function readQQSongId(song?: Pick<MusicInfo, 'raw'>): number | undefined {
  const raw = song?.raw
  if (!raw || typeof raw !== 'object') return undefined
  const id = (raw as Record<string, unknown>).songId
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

async function resolveLyricSongId(songmid: string, timeoutMs: number): Promise<number | undefined> {
  const value = await getCachedTextResource({
    source: 'tx',
    resourceType: 'metadata',
    url: qqApiUrl,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)',
    },
    body: JSON.stringify({
      comm: qqDesktopComm,
      req: {
        module: 'music.pf_song_detail_svr',
        method: 'get_song_detail_yqq',
        param: { song_type: 0, song_mid: songmid },
      },
    }),
    timeoutMs,
    transform: (body) => {
      const data = JSON.parse(body) as QQResponse<{ track_info?: { id?: number } }>
      const id = data.req?.data?.track_info?.id
      return data.code === 0 && data.req?.code === 0 && id && Number.isSafeInteger(id) && id > 0 ? String(id) : ''
    },
  }).catch(() => undefined)
  return value ? Number(value) : undefined
}

async function decodeDesktopLyrics(body: string): Promise<string> {
  const data = JSON.parse(body) as QQResponse<{ lyric?: string; trans?: string; roma?: string }>
  if (data.code !== 0 || data.req?.code !== 0 || !data.req.data?.lyric) return ''
  const { lyric, trans, roma } = data.req.data
  const [original, translation, romanization] = await Promise.all([
    decodeQrc(lyric), decodeQrc(trans ?? ''), decodeQrc(roma ?? ''),
  ])
  const lines = parseQrcLines(original)
  if (!lines.length) return ''
  const extras = [parseQrcLines(translation), parseQrcLines(romanization)]
  return lines.map(({ start, text }) => {
    const tag = formatLrcTime(start)
    const matching = extras.map(list => list.find(line => Math.abs(line.start - start) < 100)?.text)
    return [text, ...matching].filter(Boolean).map(line => tag + line).join('\n')
  }).join('\n')
}

function parseQrcLines(content: string): Array<{ start: number; text: string }> {
  const wrapped = content.match(/LyricContent="([\s\S]*?)"\s*\/>/)?.[1]
  const text = (wrapped ?? content).replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  return normalizeLyrics(text).split('\n').flatMap(line => {
    const qrc = line.trim().match(/^\[(\d+),\d+\](.*)$/)
    if (qrc) {
      const words = qrc[2].replace(/\(\d+,\d+\)/g, '').trim()
      return words ? [{ start: Number(qrc[1]), text: words }] : []
    }
    const lrc = line.trim().match(/^\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\](.+)$/)
    if (!lrc || !lrc[4].trim()) return []
    const start = Number(lrc[1]) * 60_000 + Number(lrc[2]) * 1000 + Number((lrc[3] ?? '').padEnd(3, '0'))
    return [{ start, text: lrc[4].trim() }]
  })
}

function formatLrcTime(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor(ms / 1000) % 60
  return '[' + String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0')
    + '.' + String(ms % 1000).padStart(3, '0') + ']'
}

function normalizeLyrics(value: string): string {
  return value.replace(/\r\n?/g, '\n').trimEnd()
}
