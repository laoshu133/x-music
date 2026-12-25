import { extname } from 'node:path'
import { db } from '@/lib/db'
import { intervalToTicks, splitArtists } from '@/lib/core/shared'
import { albumVirtualId, songVirtualId } from '@/lib/core/virtual-ids'
import { searchTracks } from '@/lib/core/search'
import { playHistory } from '@/lib/core/history'
import { favoriteTimes } from '@/lib/core/favorites'
import type { AccountRecord } from '@/lib/db/accounts'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { integer } from './protocol'

import { library as mediaLibrary } from '@/lib/media-library'
export type { LocalFile } from '@/lib/media-library'

export function library(account: AccountRecord) {
  const lib = mediaLibrary(account)
  // The media index omits raw QQ metadata. Read only the fields needed for filters.
  const metadata = db.prepare(`SELECT songmid, json_extract(raw_json,'$.genre') AS genre,
    json_extract(raw_json,'$.year') AS year, json_extract(raw_json,'$.time_public') AS time_public
    FROM tracks WHERE source='tx' AND songmid IN (SELECT value FROM json_each(?)) AND json_valid(raw_json)`)
    .iterate(JSON.stringify([...lib.songs.keys()])) as Iterable<{ songmid: string }>
  for (const row of metadata) lib.songs.get(row.songmid)!.raw = row
  const stars = favoriteTimes(account)
  const rows = db.prepare('SELECT item_id, starred FROM subsonic_stars WHERE user_id=?')
    .all(account.userId) as { item_id: string; starred: string }[]
  const containers = new Map(rows.map(row => [row.item_id, row.starred]))
  const prefix = 'subsonic.rating.' + account.userId + '.'
  const ratings = db.prepare('SELECT key, value_json FROM app_settings WHERE key GLOB ?')
    .all(prefix + '*') as { key: string; value_json: string }[]
  const rating = new Map(ratings.map(row => [row.key.slice(prefix.length), Number(row.value_json)]))
  const history = new Map(playHistory(account).map(song => [song.songmid, song]))
  return { ...lib, stars, containers, rating, history }
}
export type Library = ReturnType<typeof library>

export function tags(song: MusicInfo) {
  const raw = song.raw as { genre?: unknown; time_public?: string; year?: number } | undefined
  const genre = typeof raw?.genre === 'string' ? raw.genre.trim() || undefined : undefined
  const year = Number(raw?.year ?? String(raw?.time_public).slice(0, 4))
  return { genre, year: Number.isInteger(year) && year >= 1000 && year <= 9999 ? year : undefined }
}

const artistId = (name: string) => 'artist_' + Buffer.from(name).toString('base64url')
const albumId = (song: MusicInfo) => albumVirtualId(song.albumId || JSON.stringify([song.singer, song.albumName || '']))
export const duration = (song: MusicInfo) => Math.round((intervalToTicks(song.interval) ?? 0) / 10_000_000)
export const artistNames = (song: MusicInfo) => splitArtists(song.singer)
const mime: Record<string, string> = { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav' }

export function child(song: MusicInfo, lib: Library, starred = lib.stars.get(song.songmid)) {
  const file = lib.files.get(song.songmid)?.[0] ?? lib.remote.get(song.songmid)
  const quality = file?.quality ?? highestAvailableQuality(song)
  const suffix = file ? extname(file.path).slice(1).toLowerCase() : quality === 'flac' ? 'flac' : 'mp3'
  const artists = artistNames(song).map(name => ({ id: artistId(name), name }))
  const id = songVirtualId(song)
  return {
    ...tags(song), userRating: lib.rating.get(id), playCount: lib.history.get(song.songmid)?.playCount ?? 0,
    played: lib.history.get(song.songmid)?.played,
    id, parent: albumId(song), isDir: false, title: song.name, artist: song.singer, artistId: artists[0]?.id,
    artists, displayArtist: song.singer, album: song.albumName || '未知专辑', albumId: albumId(song),
    coverArt: id, duration: duration(song), size: file?.size, created: file?.created, starred,
    type: 'music', mediaType: 'song', suffix, contentType: mime[suffix] ?? 'audio/' + suffix,
    bitRate: quality === 'flac' ? undefined : parseInt(quality), isLocal: Boolean(file),
    path: `${albumId(song)}/${id}.${suffix}`,
  }
}

export function groups(songs: MusicInfo[], lib: Library) {
  const members = new Map<string, MusicInfo[]>()
  const artists = new Map<string, Set<string>>()
  for (const song of songs) {
    const id = albumId(song)
    if (!members.has(id)) members.set(id, [])
    members.get(id)!.push(song)
    for (const name of artistNames(song)) {
      if (!artists.has(name)) artists.set(name, new Set())
      artists.get(name)!.add(id)
    }
  }
  const albums = [...members].map(([id, tracks]) => ({
    ...tags(tracks[0]), starred: lib.containers.get(id), userRating: lib.rating.get(id),
    playCount: tracks.reduce((n, s) => n + (lib.history.get(s.songmid)?.playCount ?? 0), 0),
    played: tracks.map(s => lib.history.get(s.songmid)?.played).filter(Boolean).sort().at(-1),
    id, name: tracks[0].albumName || '未知专辑', artist: tracks[0].singer,
    artistId: artistId(artistNames(tracks[0])[0] ?? ''), coverArt: songVirtualId(tracks[0]),
    songCount: tracks.length, duration: tracks.reduce((n, song) => n + duration(song), 0),
  }))
  const artistList = [...artists].map(([name, ids]) => ({
    starred: lib.containers.get(artistId(name)), userRating: lib.rating.get(artistId(name)),
    id: artistId(name), name, albumCount: ids.size, coverArt: songVirtualId(members.get([...ids][0])![0]),
  }))
  return { albums, artists: artistList, members, byArtist: artists }
}

export function browse(lib: Library, id: string) {
  const local = groups([...new Map([...lib.history, ...lib.songs]).values()], lib)
  if (local.members.has(id) || local.artists.some(a => a.id === id)) return local
  // Detail links survive later searches, even after the recent-song window has moved on.
  const rows = db.prepare(`SELECT value_json FROM app_settings WHERE key GLOB 'virtual.song.*'`).iterate() as Iterable<{ value_json: string }>
  const matches: MusicInfo[] = []
  for (const row of rows) {
    const song = JSON.parse(row.value_json).song as MusicInfo
    if (albumId(song) === id || artistNames(song).some(name => artistId(name) === id)) matches.push(song)
  }
  return groups(matches, lib)
}

function page<T>(items: T[], params: URLSearchParams, kind: string) {
  const offset = integer(params, kind + 'Offset', 0)
  return items.slice(offset, offset + integer(params, kind + 'Count', 20, 1000))
}

export async function search(params: URLSearchParams, lib: Library) {
  const query = (params.get('query') ?? '').trim().replace(/^""$/, '')
  const kinds = ['song', 'album', 'artist']
  const wanted = Math.max(...kinds.map(kind => {
    const count = integer(params, kind + 'Count', 20, 1000)
    return count ? integer(params, kind + 'Offset', 0) + count : 0
  }))
  const matches = await searchTracks(lib, query, wanted)
  const { albums, artists } = groups(matches, lib)
  return {
    song: page(matches, params, 'song').map(s => child(s, lib)),
    album: page(albums, params, 'album'), artist: page(artists, params, 'artist'),
  }
}
