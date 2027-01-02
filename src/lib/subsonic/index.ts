import { PlaylistError } from '@/lib/core/playlist-scope'
import { playbackReport } from './scrobble'
import { personal } from './personal'
import { randomShuffle } from '@/lib/core/shared'
import { favoriteSongs } from '@/lib/core/favorites'
import type { AccountRecord } from '@/lib/db/accounts'
import { withPlayerCors } from '@/lib/core/cors'
import { getTrackArtwork } from '@/lib/core/artwork'
import { fetchLyrics, parseLrcLyrics } from '@/lib/core/lyrics'
import { loadOrFetchVirtualSong, resolveSongVirtualId } from '@/lib/core/track-mapping'
import { findTrackByTitle } from '@/lib/core/search'
import { QQAuthExpiredError } from '@/lib/qq/auth-state'
import type { MusicInfo } from '@/lib/types'
import { child, search } from './catalog'
import { albumList, artistNames, browse, groups, library, relatedArtists, setRating, tags } from '@/lib/core/catalog'
import { stream } from './media'
import { logServiceEvent } from '@/lib/request-log'
import { playlistArtwork, playlists } from './playlists'
import { authenticate, envelope, integer, ProtocolError } from './protocol'

function missing(): never { throw new ProtocolError(70, 'Requested item not found') }

async function resolve(id: string, account: AccountRecord): Promise<MusicInfo> {
  if (!id) throw new ProtocolError(10, 'Missing id')
  const decoded = await resolveSongVirtualId(id, account)
  if (!decoded || typeof decoded.songmid !== 'string' || !/^[\w-]{1,128}$/.test(decoded.songmid)) missing()
  return (await loadOrFetchVirtualSong(decoded.songmid, decoded.playlistId))?.song ?? missing()
}

async function dispatch(method: string, request: Request, p: URLSearchParams, account: AccountRecord) {
  const id = p.get('id') ?? ''
  const user = account.userId
  const playbackClient = () => JSON.stringify([p.get('c') ?? '', request.headers.get('user-agent') ?? ''])
  const song = (key: string) => resolve(key, account)
  switch (method) {
    case 'ping': return {}
    case 'getLicense': return { license: { valid: true } }
    case 'getOpenSubsonicExtensions':
      return { openSubsonicExtensions: ['formPost', 'songLyrics', 'playbackReport'].map(name => ({ name, versions: [1] })) }
    case 'getMusicFolders': return { musicFolders: { musicFolder: [{ id: 1, name: 'XMusic' }] } }
    case 'getUser': return { user: { username: account.username, streamRole: true, downloadRole: true, settingsRole: false, folder: [1] } }
    case 'stream':
    case 'download': {
      const track = await song(id)
      return stream(request, p, account, track, method === 'download')
    }
    case 'getCoverArt':
      if (/^(pl_|qq_|[a-f0-9]{8}-[a-f0-9-]{27}$)/i.test(id)) return playlistArtwork(request, account, id)
      return getTrackArtwork(request, await song(id), account)
    case 'getLyrics':
    case 'getLyricsBySongId': {
      const title = p.get('title')
      const artist = p.get('artist')
      const track = id ? await song(id) : findTrackByTitle(account, title, artist)
      if (!track) return method === 'getLyrics' ? { lyrics: {} } : missing()
      const text = await fetchLyrics(track.songmid, undefined, account, { request, endpoint: method }) ?? ''
      if (method === 'getLyrics') return { lyrics: { artist: track.singer, title: track.name, value: text } }
      const timed = parseLrcLyrics(text)
      const line = timed.length ? timed.map(l => ({ start: Math.floor(l.Start / 10000), value: l.Text }))
        : text.split(/\r?\n/).map(value => ({ value }))
      return { lyricsList: { structuredLyrics: text ? [{
        lang: 'zho', displayArtist: track.singer, displayTitle: track.name, synced: timed.length > 0, line,
      }] : [] } }
    }
    case 'reportPlayback': return playbackReport(p, account, song, playbackClient())
    case 'star':
    case 'unstar':
    case 'scrobble': return personal(method, p, account, song, playbackClient())
  }

  const browseFavorites = ['getSong', 'getScanStatus', 'startScan', 'getIndexes', 'getArtists', 'getGenres', 'getSongsByGenre',
    'getMusicDirectory', 'getTopSongs', 'getArtistInfo2', 'getSimilarSongs2', 'getAlbumInfo', 'getAlbumInfo2',
    'getArtist', 'getAlbum', 'getAlbumList2', 'getRandomSongs', 'getStarred2'].includes(method)
    || (method === 'search3' && ['', '""'].includes(p.get('query')?.trim() ?? ''))
  const favorites = browseFavorites ? await favoriteSongs(account) : []
  const lib = library(account)
  const local = [...lib.songs.values()]
  const count = integer(p, 'count', 50, 500)
  const entries = (songs: MusicInfo[]) => songs.map(s => child(s, lib))
  const size = integer(p, 'size', method === 'getRandomSongs' ? 10 : 20, 500)
  const offset = integer(p, 'offset', 0)
  switch (method) {
    case 'getScanStatus':
    case 'startScan': return { scanStatus: { scanning: false, count: local.length } }
    case 'search3': return { searchResult3: await search(p, lib) }
    case 'getSong': {
      const track = await song(id)
      return { song: child(track, lib) }
    }
    case 'getIndexes':
    case 'getArtists': {
      const indexes = new Map<string, ReturnType<typeof groups>['artists']>()
      for (const artist of groups(local, lib).artists.sort((a, b) => a.name.localeCompare(b.name))) {
        const letter = Array.from(artist.name)[0]?.toUpperCase() ?? '#'
        if (!indexes.has(letter)) indexes.set(letter, [])
        indexes.get(letter)!.push(artist)
      }
      const index = [...indexes].map(([name, artist]) => ({ name, artist }))
      return method === 'getIndexes' ? { indexes: { lastModified: Date.now(), ignoredArticles: '', index } }
        : { artists: { ignoredArticles: '', index } }
    }
    case 'getVideos': return { videos: { video: [] } }
    case 'getInternetRadioStations': return { internetRadioStations: { internetRadioStation: [] } }
    case 'createShare': throw new ProtocolError(50, 'Public sharing is disabled')
    case 'getGenres': {
      const genres = new Map<string, MusicInfo[]>()
      for (const track of local) {
        const { genre } = tags(track)
        if (!genre) continue
        if (!genres.has(genre)) genres.set(genre, [])
        genres.get(genre)!.push(track)
      }
      return { genres: { genre: [...genres].map(([value, songs]) => ({
        value, songCount: songs.length, albumCount: groups(songs, lib).albums.length,
      })) } }
    }
    case 'getSongsByGenre': {
      const songs = local.filter(s => tags(s).genre === p.get('genre'))
      return { songsByGenre: { song: entries(songs.slice(offset, offset + count)) } }
    }
    case 'getMusicDirectory': {
      const { artists, albums, members, byArtist } = browse(lib, id)
      const artist = artists.find(a => a.id === id)
      if (artist) {
        const children = albums.filter(a => byArtist.get(artist.name)?.has(a.id))
          .map(a => ({ ...a, parent: id, isDir: true, title: a.name, album: a.name, albumId: a.id }))
        return { directory: { id, name: artist.name, child: children } }
      }
      const album = albums.find(a => a.id === id) ?? missing()
      return { directory: { id, name: album.name, parent: album.artistId, child: entries(members.get(id)!) } }
    }
    case 'getTopSongs': {
      const artist = p.get('artist')
      if (!artist) throw new ProtocolError(10, 'Missing artist')
      const matching = local.filter(s => artistNames(s).includes(artist))
      const ranked = entries(matching).sort((a, b) => b.playCount - a.playCount)
      return { topSongs: { song: ranked.slice(0, count) } }
    }
    case 'getArtistInfo2':
    case 'getSimilarSongs2': {
      const { similar, tracks } = relatedArtists(lib, id) ?? missing()
      if (method === 'getArtistInfo2') return { artistInfo2: { biography: '', similarArtist: similar.slice(0, count) } }
      return { similarSongs2: { song: entries(randomShuffle(tracks).slice(0, count)) } }
    }
    case 'getAlbumInfo':
    case 'getAlbumInfo2':
      if (!browse(lib, id).members.has(id)) missing()
      return { albumInfo: {} }
    case 'setRating': {
      const rating = p.get('rating')
      if (!rating || !/^[0-5]$/.test(rating)) throw new ProtocolError(10, 'Expected rating 0–5')
      if (await resolveSongVirtualId(id, account)) await song(id)
      else {
        const catalog = browse(lib, id)
        if (!catalog.members.has(id) && !catalog.artists.some(a => a.id === id)) missing()
      }
      setRating(user, id, Number(rating))
      return {}
    }
    case 'getArtist': {
      const { artists, albums, byArtist } = browse(lib, id)
      const artist = artists.find(a => a.id === id) ?? missing()
      return { artist: { ...artist, album: albums.filter(a => byArtist.get(artist.name)?.has(a.id)) } }
    }
    case 'getAlbum': {
      const { albums, members } = browse(lib, id)
      const album = albums.find(a => a.id === id) ?? missing()
      return { album: { ...album, song: entries(members.get(id)!) } }
    }
    case 'getAlbumList2': {
      const type = p.get('type')
      if (type === 'starred') throw new ProtocolError(50, 'Starred albums are not supported')
      const played = type === 'recent' || type === 'frequent'
      const songs = played ? [...new Map([...lib.history, ...lib.songs]).values()] : local
      let { albums } = groups(songs, lib)
      if (type === 'random') randomShuffle(albums)
      else if (type === 'newest') albums.reverse()
      else if (played) {
        albums = albums.filter(a => a.playCount).sort((a, b) => type === 'recent'
          ? (b.played ?? '').localeCompare(a.played ?? '') : b.playCount - a.playCount)
      } else if (type === 'highest') {
        albums = albums.filter(a => a.userRating).sort((a, b) => b.userRating! - a.userRating!)
      } else if (type === 'byGenre') albums = albums.filter(a => a.genre === p.get('genre'))
      else if (type === 'byYear') {
        const from = integer(p, 'fromYear', 0)
        const to = integer(p, 'toYear', 9999)
        albums = albums.filter(a => a.year && a.year >= Math.min(from, to) && a.year <= Math.max(from, to))
          .sort((a, b) => from <= to ? a.year! - b.year! : b.year! - a.year!)
      } else if (type === 'alphabeticalByArtist') albums.sort((a, b) => a.artist.localeCompare(b.artist))
      else albums.sort((a, b) => a.name.localeCompare(b.name))
      return { albumList2: { album: albums.slice(offset, offset + size) } }
    }
    case 'getRandomSongs': return { randomSongs: { song: randomShuffle(local).slice(0, size).map(s => child(s, lib)) } }
    case 'getPlaylists':
    case 'getPlaylist':
    case 'createPlaylist':
    case 'updatePlaylist':
    case 'deletePlaylist': return playlists(method, p, account, lib, song)
    case 'getStarred2': {
      return { starred2: { song: entries(favorites) } }
    }
    default: throw new ProtocolError(70, 'Unknown Subsonic method')
  }
}

function playlistEntryCount(result: unknown) {
  if (!result || typeof result !== 'object') return
  if ('playlist' in result && result.playlist && typeof result.playlist === 'object'
    && 'entry' in result.playlist && Array.isArray(result.playlist.entry)) return result.playlist.entry.length
  if ('playlists' in result && result.playlists && typeof result.playlists === 'object'
    && 'playlist' in result.playlists && Array.isArray(result.playlists.playlist)) return result.playlists.playlist.length
}

export async function handleSubsonic(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const started = Date.now()
  const method = new URL(request.url).pathname.split('/').pop()!.replace(/\.view$/i, '')
  let failureCode: number | undefined
  let entries: number | undefined
  let response: Response
  try {
    if (request.method === 'POST' && request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) {
      for (const [key, value] of new URLSearchParams(await request.text())) params.append(key, value)
    }
    const account = await authenticate(request, params)
    if (!account) throw new ProtocolError(40, 'Wrong username or password')
    const result = await dispatch(method, request, params, account)
    entries = playlistEntryCount(result)
    response = result instanceof Response ? result : envelope(params, result)
  } catch (error) {
    const failure = error instanceof PlaylistError ? new ProtocolError(error.reason === 'missing' ? 70 : 50, error.message)
      : error instanceof ProtocolError ? error : error instanceof QQAuthExpiredError
      ? new ProtocolError(50, 'Refresh QQ Music authorization') : new ProtocolError(0, 'Music service unavailable')
    failureCode = failure.code
    response = envelope(params, { error: { code: failure.code, message: failure.message } })
  }
  if (method === 'getPlaylists' || method === 'getPlaylist' ||
      (method === 'getCoverArt' && /^(pl_|qq_)/.test(params.get('id') ?? ''))) {
    const client = params.get('c')?.toLowerCase() ?? ''
    logServiceEvent('subsonic_playlist_request', {
      method, httpMethod: request.method, client: ['amperfy', 'ampcast', 'xmusiccheck', 'amcfy'].includes(client) ? client : 'other',
      format: params.get('f')?.toLowerCase() === 'json' ? 'json' : 'xml',
      pagination: ['offset', 'size', 'songOffset', 'songCount'].filter(key => params.has(key)),
      status: response.status, failureCode, entries, durationMs: Date.now() - started,
    })
  }
  response.headers.set('cache-control', 'private, no-store')
  response.headers.set('referrer-policy', 'no-referrer')
  if (!response.headers.has('x-x-music-source')) response.headers.set('x-x-music-source', 'local')
  return withPlayerCors(response)
}
