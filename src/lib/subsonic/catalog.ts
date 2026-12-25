import { extname } from 'node:path'
import { db } from '@/lib/db'
import { normalizeDbDateTime } from '@/lib/db/time'
import { isPlayableAudioPath } from '@/lib/cache/store'
import { intervalToTicks, splitArtists } from '@/lib/emby/handlers/shared'
import { albumVirtualId, songVirtualId } from '@/lib/emby/virtual-ids'
import { rememberVirtualSong } from '@/lib/emby/virtual-store'
import { searchQQMusic } from '@/lib/qq'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo, MusicQuality } from '@/lib/types'
import { integer } from './protocol'

type LocalRow = MusicInfo & {
  quality: MusicQuality
  finalPath?: string
  rawPath?: string
  size?: number
  created: string
}
export type LocalFile = { path: string; quality: MusicQuality; size?: number; created: string }

export function library(mid?: string) {
  const rows = db.prepare(`
    SELECT t.source, t.songmid, t.name, t.singer, t.album_name AS albumName,
      t.album_id AS albumId, t.interval, t.image_url AS img, t.created_at AS created,
      f.quality, f.final_path AS finalPath, f.raw_path AS rawPath, f.size_bytes AS size
    FROM track_files f JOIN tracks t ON t.id=f.track_id
    WHERE t.source='tx' AND f.status IN ('ready','cached_raw','tagging')
      ${mid ? 'AND t.songmid = ?' : ''}
    ORDER BY t.id, CASE f.quality WHEN 'flac' THEN 0 WHEN '320k' THEN 1 ELSE 2 END
  `).all(...(mid ? [mid] : [])) as LocalRow[]
  const songs = new Map<string, MusicInfo>()
  const files = new Map<string, LocalFile[]>()
  for (const row of rows) {
    const path = [row.finalPath, row.rawPath].find(p => p && isPlayableAudioPath(p))
    if (!path) continue
    const { source, songmid, name, singer, albumName, albumId, interval, img } = row
    songs.set(songmid, { source, songmid, name, singer, albumName, albumId, interval, img })
    const list = files.get(songmid) ?? []
    list.push({ path, quality: row.quality, size: row.size ?? undefined, created: normalizeDbDateTime(row.created) })
    files.set(songmid, list)
  }
  return { songs, files }
}

export type Library = ReturnType<typeof library>
const artistId = (name: string) => 'artist_' + Buffer.from(name).toString('base64url')
const albumId = (song: MusicInfo) => albumVirtualId(song.albumId || JSON.stringify([song.singer, song.albumName || '']))
const duration = (song: MusicInfo) => Math.round((intervalToTicks(song.interval) ?? 0) / 10_000_000)
const artistNames = (song: MusicInfo) => splitArtists(song.singer)
const mime: Record<string, string> = { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav' }

export function child(song: MusicInfo, lib: Library, starred?: string) {
  const file = lib.files.get(song.songmid)?.[0]
  const quality = file?.quality ?? highestAvailableQuality(song)
  const suffix = file ? extname(file.path).slice(1).toLowerCase() : quality === 'flac' ? 'flac' : 'mp3'
  const artists = artistNames(song).map(name => ({ id: artistId(name), name }))
  const id = songVirtualId(song)
  return {
    id, parent: albumId(song), isDir: false, title: song.name, artist: song.singer, artistId: artists[0]?.id,
    artists, displayArtist: song.singer, album: song.albumName || '未知专辑', albumId: albumId(song),
    coverArt: id, duration: duration(song), size: file?.size, created: file?.created, starred,
    type: 'music', mediaType: 'song', suffix, contentType: mime[suffix] ?? 'audio/' + suffix,
    bitRate: quality === 'flac' ? undefined : parseInt(quality), isLocal: Boolean(file),
    path: `${albumId(song)}/${id}.${suffix}`,
  }
}

export function groups(songs: MusicInfo[]) {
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
    id, name: tracks[0].albumName || '未知专辑', artist: tracks[0].singer,
    artistId: artistId(artistNames(tracks[0])[0] ?? ''), coverArt: songVirtualId(tracks[0]),
    songCount: tracks.length, duration: tracks.reduce((n, song) => n + duration(song), 0),
  }))
  const artistList = [...artists].map(([name, ids]) => ({
    id: artistId(name), name, albumCount: ids.size, coverArt: songVirtualId(members.get([...ids][0])![0]),
  }))
  return { albums, artists: artistList, members, byArtist: artists }
}

function unique(songs: MusicInfo[]) {
  const seen = new Set<string>()
  return songs.filter(song => {
    if (seen.has(song.songmid)) return false
    seen.add(song.songmid)
    return true
  })
}

export function browse(lib: Library, id: string) {
  const local = groups([...lib.songs.values()])
  if (local.members.has(id) || local.artists.some(a => a.id === id)) return local
  // Detail links survive later searches, even after the recent-song window has moved on.
  const rows = db.prepare(`SELECT value_json FROM app_settings WHERE key GLOB 'virtual.song.*'`).iterate() as Iterable<{ value_json: string }>
  const matches: MusicInfo[] = []
  for (const row of rows) {
    const song = JSON.parse(row.value_json).song as MusicInfo
    if (albumId(song) === id || artistNames(song).some(name => artistId(name) === id)) matches.push(song)
  }
  return groups(matches)
}

function page<T>(items: T[], params: URLSearchParams, kind: string) {
  const offset = integer(params, kind + 'Offset', 0)
  return items.slice(offset, offset + integer(params, kind + 'Count', 20, 1000))
}

export async function search(params: URLSearchParams, lib: Library, stars: Map<string, string>) {
  const query = (params.get('query') ?? '').trim().replace(/^""$/, '')
  const terms = query.toLowerCase().split(/\s+/)
  const local = [...lib.songs.values()].filter(song => {
    const text = [song.name, song.singer, song.albumName].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
  const kinds = ['song', 'album', 'artist']
  const wanted = Math.max(...kinds.map(kind => {
    const count = integer(params, kind + 'Count', 20, 1000)
    return count ? integer(params, kind + 'Offset', 0) + count : 0
  }))
  const remote: MusicInfo[] = []
  if (query && wanted) {
    // Keep QQ page boundaries stable across clients and cap per-request upstream work.
    for (let i = 1; i <= Math.min(10, Math.ceil(wanted / 50)); i++) {
      const result = await searchQQMusic(query, i, 50).catch(error => {
        if (!local.length && !remote.length) throw error
      })
      if (!result?.list.length) break
      remote.push(...result.list)
      if (i * 50 >= result.total) break
    }
    db.transaction(() => { for (const song of remote) rememberVirtualSong(song) })()
  }
  const matches = unique([...local, ...remote])
  const { albums, artists } = groups(matches)
  return {
    song: page(matches, params, 'song').map(s => child(s, lib, stars.get(s.songmid))),
    album: page(albums, params, 'album'), artist: page(artists, params, 'artist'),
  }
}
