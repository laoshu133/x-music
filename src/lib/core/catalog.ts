import { db } from '@/lib/db'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { albumVirtualId, songVirtualId } from './virtual-ids'
import { dedupeSongs, dedupeStrings, duration, normalizeText, randomShuffle, readNestedString, splitArtists } from './shared'
import { playHistory } from './history'
import { listVirtualSongs, rememberVirtualSong } from './virtual-store'
import { favoriteTimes, favoriteWindow } from './favorites'
import { library as mediaLibrary } from './media-library'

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
  return { genre: songGenres(song)[0], year: songProductionYear(song) }
}

export const artistId = (name: string) => 'artist_' + Buffer.from(name).toString('base64url')
export const albumId = (song: MusicInfo) => albumVirtualId(song.albumId || JSON.stringify([song.singer, song.albumName || '']))
export const artistNames = (song: MusicInfo) => splitArtists(song.singer)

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

type Kind = 'artist' | 'album'
type Catalog = ReturnType<typeof groups>

export function starredGroups(user: string, lib: Library) {
  const result: { artist: Catalog['artists']; album: Catalog['albums'] } = { artist: [], album: [] }
  const rows = db.prepare('SELECT kind, item_json, starred FROM subsonic_stars WHERE user_id=? ORDER BY starred DESC')
    .all(user) as { kind: Kind; item_json: string; starred: string }[]
  const catalog = groups([...new Map([...lib.history, ...lib.songs]).values()], lib)
  const current = {
    album: new Map(catalog.albums.map(item => [item.id, item])),
    artist: new Map(catalog.artists.map(item => [item.id, item])),
  }
  for (const row of rows) {
    const saved = JSON.parse(row.item_json)
    const item = current[row.kind].get(saved.id) ?? saved
    result[row.kind].push({ ...item, starred: row.starred, userRating: lib.rating.get(saved.id) })
  }
  return result
}

export function changeStars(user: string, changes: { id: string; kind: Kind; item?: unknown }[]) {
  db.transaction(() => {
    for (const { id, kind, item } of changes) {
      if (!item) db.prepare('DELETE FROM subsonic_stars WHERE user_id=? AND item_id=?').run(user, id)
      else db.prepare(`INSERT OR IGNORE INTO subsonic_stars(user_id,item_id,kind,item_json,starred)
        VALUES (?,?,?,?,?)`).run(user, id, kind, JSON.stringify(item), new Date().toISOString())
    }
  })()
}

export function setRating(user: string, id: string, rating: number) {
  const key = 'subsonic.rating.' + user + '.' + id
  if (!rating) db.prepare('DELETE FROM app_settings WHERE key=?').run(key)
  else db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json) VALUES (?,?)').run(key, String(rating))
}

export function albumList(lib: Library, type: string | null, genre: string | null, from: number, to: number) {
  const played = type === 'recent' || type === 'frequent'
  const songs = played ? [...new Map([...lib.history, ...lib.songs]).values()] : [...lib.songs.values()]
  let { albums } = groups(songs, lib)
  if (type === 'random') albums = randomShuffle(albums)
  else if (type === 'newest') albums.reverse()
  else if (played) {
    albums = albums.filter(a => a.playCount).sort((a, b) => type === 'recent'
      ? (b.played ?? '').localeCompare(a.played ?? '') : b.playCount - a.playCount)
  } else if (type === 'highest') {
    albums = albums.filter(a => a.userRating).sort((a, b) => b.userRating! - a.userRating!)
  } else if (type === 'byGenre') albums = albums.filter(a => a.genre === genre)
  else if (type === 'byYear') {
    albums = albums.filter(a => a.year && a.year >= Math.min(from, to) && a.year <= Math.max(from, to))
      .sort((a, b) => from <= to ? a.year! - b.year! : b.year! - a.year!)
  } else if (type === 'alphabeticalByArtist') albums.sort((a, b) => a.artist.localeCompare(b.artist))
  else albums.sort((a, b) => a.name.localeCompare(b.name))
  return albums
}

export function songGenres(song: MusicInfo): string[] {
  const raw = song.raw
  if (!raw || typeof raw !== 'object') return []
  const record = raw as Record<string, unknown>
  const values = [
    record.genre,
    record.genres,
    record.genreName,
    record.genre_name,
  ]
  return dedupeStrings(values.flatMap(readGenreValues))
}

function readGenreValues(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.split(/[、,，/;；]+/).map(item => item.trim()).filter(Boolean)
  }
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (typeof item === 'string') return [item]
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      return typeof record.name === 'string' ? [record.name] : []
    }
    return []
  }).map(item => item.trim()).filter(Boolean)
}

export function songProductionYear(song: MusicInfo): number | undefined {
  const raw = song.raw
  if (!raw || typeof raw !== 'object') return undefined
  const numeric = (raw as Record<string, unknown>).year
  if (typeof numeric === 'number' && Number.isInteger(numeric) && numeric >= 1000 && numeric <= 9999) return numeric
  const value = readNestedString(raw as Record<string, unknown>, ['year'])
    ?? readNestedString(raw as Record<string, unknown>, ['time_public'])
    ?? readNestedString(raw as Record<string, unknown>, ['album', 'time_public'])
  const year = value?.match(/\d{4}/)?.[0]
  if (!year) return undefined
  const parsed = Number(year)
  return Number.isInteger(parsed) && parsed >= 1000 ? parsed : undefined
}

export async function artistTracks(account: AccountRecord | undefined, names: string[], limit: number) {
  const artists = new Set(names.map(normalizeText).filter(Boolean))
  const matches = (song: MusicInfo) => artistNames(song).some(name => artists.has(normalizeText(name)))
  const recent = dedupeSongs(listVirtualSongs().map(v => v.song).filter(matches))
  const favorite = recent.length === 0
  const all = favorite ? (await favoriteWindow(account)).items.filter(matches) : recent
  const songs = all.slice(0, limit)
  if (favorite) db.transaction(() => { for (const song of songs) rememberVirtualSong(song) })()
  return { songs, favorite, total: all.length }
}

export function relatedArtists(lib: Library, id: string) {
  const { artists, members } = browse(lib, id)
  const artist = artists.find(a => a.id === id)
  if (!artist) return
  const songs = [...members.values()].flat().filter(s => artistNames(s).includes(artist.name))
  const similar = groups(songs, lib).artists.filter(a => a.id !== id)
  const names = new Set([artist.name, ...similar.map(a => a.name)])
  const related = [...lib.songs.values()].filter(s => artistNames(s).some(name => names.has(name)))
  return { similar, tracks: related.length ? related : songs }
}
