import { personal, starredGroups } from './personal'
import { db } from '@/lib/db'
import { listLocalFavorites } from '@/lib/db/favorites'
import type { AccountRecord } from '@/lib/db/accounts'
import { withEmbyCors } from '@/lib/emby/cors'
import { handleImageRequest } from '@/lib/emby/handlers/images'
import { fetchLyrics, parseLrcLyrics } from '@/lib/emby/handlers/lyrics'
import { loadOrFetchVirtualSong, resolveSongVirtualId } from '@/lib/emby/handlers/track-mapping'
import { songVirtualId } from '@/lib/emby/virtual-ids'
import { listVirtualSongs } from '@/lib/emby/virtual-store'
import { QQAuthExpiredError } from '@/lib/qq/auth-state'
import type { MusicInfo } from '@/lib/types'
import { browse, child, groups, library, search } from './catalog'
import { mediaRequest, stream } from './media'
import { playlists } from './playlists'
import { authenticate, envelope, integer, ProtocolError } from './protocol'

function missing(): never { throw new ProtocolError(70, 'Requested item not found') }

async function resolve(id: string, account: AccountRecord): Promise<MusicInfo> {
  if (!id) throw new ProtocolError(10, 'Missing id')
  const decoded = await resolveSongVirtualId(id, account)
  if (!decoded || typeof decoded.songmid !== 'string' || !/^[\w-]{1,128}$/.test(decoded.songmid)) missing()
  return (await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId))?.song ?? missing()
}

function shuffle<T>(items: T[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[items[i], items[j]] = [items[j], items[i]]
  }
  return items
}

async function dispatch(request: Request, p: URLSearchParams, account: AccountRecord) {
  const method = new URL(request.url).pathname.split('/').pop()!.replace(/\.view$/i, '')
  const id = p.get('id') ?? ''
  const user = account.userId
  const song = (key: string) => resolve(key, account)
  switch (method) {
    case 'ping': return {}
    case 'getLicense': return { license: { valid: true } }
    case 'getOpenSubsonicExtensions':
      return { openSubsonicExtensions: ['formPost', 'songLyrics'].map(name => ({ name, versions: [1] })) }
    case 'getMusicFolders': return { musicFolders: { musicFolder: [{ id: 1, name: 'XMusic' }] } }
    case 'getUser': return { user: { username: account.username, streamRole: true, downloadRole: true, settingsRole: false, folder: [1] } }
    case 'stream':
    case 'download': {
      const track = await song(id)
      return stream(request, p, account, track, library(track.songmid).files.get(track.songmid) ?? [], method === 'download')
    }
    case 'getCoverArt': {
      const path = '/Items/' + songVirtualId(await song(id)) + '/Images/Primary'
      return handleImageRequest(mediaRequest(request, path), path)
    }
    case 'getLyrics':
    case 'getLyricsBySongId': {
      const title = p.get('title')
      const artist = p.get('artist')
      const track = id ? await song(id) : [...library().songs.values(), ...listVirtualSongs().map(v => v.song)]
        .find(s => s.name === title && (!artist || artist === s.singer))
      if (!track) return method === 'getLyrics' ? { lyrics: {} } : missing()
      const text = await fetchLyrics(track.songmid, undefined, account) ?? ''
      if (method === 'getLyrics') return { lyrics: { artist: track.singer, title: track.name, value: text } }
      const timed = parseLrcLyrics(text)
      const line = timed.length ? timed.map(l => ({ start: Math.floor(l.Start / 10000), value: l.Text }))
        : text.split(/\r?\n/).map(value => ({ value }))
      return { lyricsList: { structuredLyrics: text ? [{
        lang: 'zho', displayArtist: track.singer, displayTitle: track.name, synced: timed.length > 0, line,
      }] : [] } }
    }
    case 'star':
    case 'unstar':
    case 'scrobble': return personal(method, p, user, song)
  }

  const lib = library()
  const local = [...lib.songs.values()]
  const favorites = () => listLocalFavorites(user).filter(s => s.desiredState === 'favorite')
  const stars = () => new Map(favorites().map(s => [s.songmid, s.updatedAt]))
  const size = integer(p, 'size', method === 'getRandomSongs' ? 10 : 20, 500)
  const offset = integer(p, 'offset', 0)
  switch (method) {
    case 'getScanStatus':
    case 'startScan': return { scanStatus: { scanning: false, count: local.length } }
    case 'search3': return { searchResult3: await search(p, lib, stars()) }
    case 'getSong': {
      const track = await song(id)
      return { song: child(track, lib, stars().get(track.songmid)) }
    }
    case 'getArtists': {
      const indexes = new Map<string, ReturnType<typeof groups>['artists']>()
      for (const artist of groups(local).artists.sort((a, b) => a.name.localeCompare(b.name))) {
        const letter = Array.from(artist.name)[0]?.toUpperCase() ?? '#'
        if (!indexes.has(letter)) indexes.set(letter, [])
        indexes.get(letter)!.push(artist)
      }
      return { artists: { ignoredArticles: '', index: [...indexes].map(([name, artist]) => ({ name, artist })) } }
    }
    case 'getArtist': {
      const { artists, albums, byArtist } = browse(lib, id)
      const artist = artists.find(a => a.id === id) ?? missing()
      return { artist: { ...artist, album: albums.filter(a => byArtist.get(artist.name)?.has(a.id)) } }
    }
    case 'getAlbum': {
      const { albums, members } = browse(lib, id)
      const album = albums.find(a => a.id === id) ?? missing()
      const starred = stars()
      return { album: { ...album, song: members.get(id)!.map(s => child(s, lib, starred.get(s.songmid))) } }
    }
    case 'getAlbumList2': {
      const type = p.get('type')
      if (type === 'starred') return { albumList2: { album: starredGroups(user).album.slice(offset, offset + size) } }
      const { albums, members } = groups(local)
      if (type === 'random') shuffle(albums)
      else if (type === 'newest') albums.reverse()
      else if (type === 'recent' || type === 'frequent') {
        const history = db.prepare(`SELECT t.songmid, COUNT(*) AS plays, MAX(julianday(e.played_at)) AS last
          FROM play_events e JOIN tracks t ON t.id=e.track_id
          WHERE e.user_id=? GROUP BY t.id`).all(user) as {songmid: string; plays: number; last: number}[]
        const events = new Map(history.map(row => [row.songmid, row]))
        const scores = new Map(albums.map(a => [a.id, members.get(a.id)!.reduce((score, s) => {
          const event = events.get(s.songmid)
          return type === 'recent' ? Math.max(score, event?.last ?? 0) : score + (event?.plays ?? 0)
        }, 0)]))
        albums.sort((a, b) => scores.get(b.id)! - scores.get(a.id)!)
        albums.splice(albums.filter(a => scores.get(a.id)).length)
      } else if (type === 'alphabeticalByArtist') albums.sort((a, b) => a.artist.localeCompare(b.artist))
      else albums.sort((a, b) => a.name.localeCompare(b.name))
      return { albumList2: { album: albums.slice(offset, offset + size) } }
    }
    case 'getRandomSongs': return { randomSongs: { song: shuffle(local).slice(0, size).map(s => child(s, lib)) } }
    case 'getPlaylists':
    case 'getPlaylist':
    case 'createPlaylist':
    case 'updatePlaylist':
    case 'deletePlaylist': return playlists(method, p, account, lib, song)
    case 'getStarred2': return { starred2: { ...starredGroups(user), song: favorites().map(s => child(s, lib, s.updatedAt)) } }
    default: throw new ProtocolError(70, 'Unknown Subsonic method')
  }
}

export async function handleSubsonic(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  let response: Response
  try {
    if (request.method === 'POST' && request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) {
      for (const [key, value] of new URLSearchParams(await request.text())) params.append(key, value)
    }
    const account = await authenticate(request, params)
    if (!account) throw new ProtocolError(40, 'Wrong username or password')
    const result = await dispatch(request, params, account)
    response = result instanceof Response ? result : envelope(params, result)
  } catch (error) {
    const failure = error instanceof ProtocolError ? error : error instanceof QQAuthExpiredError
      ? new ProtocolError(50, 'Refresh QQ Music authorization') : new ProtocolError(0, 'Music service unavailable')
    response = envelope(params, { error: { code: failure.code, message: failure.message } })
  }
  response.headers.set('cache-control', 'private, no-store')
  response.headers.set('referrer-policy', 'no-referrer')
  if (!response.headers.has('x-x-music-source')) response.headers.set('x-x-music-source', 'local')
  return withEmbyCors(response)
}
