import type { MusicInfo } from '@/lib/types'
import type { PlatformSong } from './platform-search'

// Matching and stable ranking from LX Music Desktop v2.12.7 musicSdk.findMusic.
const versionMarkers = [
  'instrumental', 'inst', 'karaoke', 'backing track', 'minus one', 'minus vocal', 'no vocal',
  'off vocal', 'vocal removed', '伴奏', '伴唱', '卡拉ok', '纯音乐', '无人声',
  '去人声', '消音', 'オフボーカル', 'インスト', '반주', '노래방', 'live',
  'concert', 'tour', 'festival', 'stage', 'session', '现场', '演唱会',
  '巡演', '音乐会', 'ライブ', '공연', '라이브', 'cover', 'tribute',
  'rendition', 'remake', '翻唱', '致敬', '改编', 'カバー', '커버',
  'remix', 'mix', 'club', 'dance', 'extended', 'house', 'edm',
  'dj', 'dub', 'trap', '混音', '重混', '电音', 'リミックス',
  '리믹스', 'acoustic', 'unplugged', 'stripped', '原声', '不插电', 'アコースティック',
  '어쿠스틱', 'demo', '小样', '试听', 'デモ', '데모', 'slowed',
  'slowed reverb', 'sped up', 'speed up', 'nightcore', '慢速', '加速', '变速',
  'ナイトコア', 'piano', 'guitar', 'orchestra', 'symphony', 'violin', '钢琴',
  '吉他', '管弦乐', '小提琴', 'ピアノ', 'ギター', '피아노', '기타',
]
const singerSeparator = /、|&|;|；|\/|,|，|\|/

type SongMetadata = Pick<MusicInfo, 'name' | 'singer' | 'albumName' | 'interval'>

function normalize(value = ''): string {
  return value.replace(/[\s'.,，&"、()（）`~<>|/\[\]!！-]/g, '').toLowerCase()
}

function seconds(interval?: string): number {
  if (!interval || !/^\d+(?::\d+)*$/.test(interval)) return 0
  return interval.split(':').reduce((total, part) => total * 60 + Number(part), 0)
}

function normalizeMetadata(song: SongMetadata) {
  return {
    name: normalize(song.name),
    singer: normalize(song.singer.split(singerSeparator).sort((a, b) => a.localeCompare(b)).join('、')),
    album: normalize(song.albumName),
    seconds: seconds(song.interval),
  }
}

type NormalizedMetadata = ReturnType<typeof normalizeMetadata>

function eitherIncludes(left: string, right: string): boolean {
  return left.includes(right) || right.includes(left)
}

function selectFromPlatform(target: NormalizedMetadata, songs: PlatformSong[]) {
  const valid = songs.map(song => ({ song, ...normalizeMetadata(song) }))
    .filter(song => song.name && (!target.seconds || !song.seconds || Math.abs(target.seconds - song.seconds) <= 5))
  const singerMatches = (song: NormalizedMetadata) => !target.singer || eitherIncludes(song.singer, target.singer)
  const titleIncludes = (song: NormalizedMetadata) => eitherIncludes(song.name, target.name)
    && versionMarkers.every(marker => song.name.includes(marker) === target.name.includes(marker))

  return valid.find(song => song.name === target.name && singerMatches(song))
    ?? valid.find(song => song.singer === target.singer && titleIncludes(song))
    ?? valid.find(song => (!target.album || song.album === target.album) && singerMatches(song) && titleIncludes(song))
}

function matchRank(target: NormalizedMetadata, song: NormalizedMetadata): number {
  const title = target.name === song.name
  const singer = target.singer === song.singer
  const album = target.album === song.album
  const interval = target.seconds === song.seconds
  const rank = [
    title && singer && interval,
    title && singer && album,
    title && singer,
    title && interval,
    singer && interval,
    interval,
    title,
    singer,
    album,
    true,
  ].indexOf(true)
  return rank
}

export function rankPlatformSongs(musicInfo: SongMetadata, results: PlatformSong[][]): PlatformSong[] {
  const target = normalizeMetadata(musicInfo)
  if (!target.name) return []
  return results.flatMap(songs => {
    const match = selectFromPlatform(target, songs)
    return match ? [{ song: match.song, rank: matchRank(target, match) }] : []
  }).sort((a, b) => a.rank - b.rank).map(match => match.song)
}
