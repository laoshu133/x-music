import { favoriteTimes } from '@/lib/core/favorites'
import { duration } from '@/lib/core/shared'
import { albumId, artistId, artistNames, groups, tags, type Library } from '@/lib/core/catalog'
import { songVirtualId } from '@/lib/core/virtual-ids'
import { searchTracks } from '@/lib/core/search'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { integer } from './protocol'

export type { Library } from '@/lib/core/catalog'

const mime: Record<string, string> = { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav' }

export function child(song: MusicInfo, lib: Library, starred = lib.stars.get(song.songmid)) {
  const quality = highestAvailableQuality(song)
  const suffix = quality === 'flac' ? 'flac' : 'mp3'
  const artists = artistNames(song).map(name => ({ id: artistId(name), name }))
  const id = songVirtualId(song)
  return {
    ...tags(song), userRating: lib.rating.get(id), playCount: lib.history.get(song.songmid)?.playCount ?? 0,
    played: lib.history.get(song.songmid)?.played,
    id, parent: albumId(song), isDir: false, title: song.name, artist: song.singer, artistId: artists[0]?.id,
    artists, displayArtist: song.singer, album: song.albumName || '未知专辑', albumId: albumId(song),
    coverArt: id, duration: duration(song), starred,
    type: 'music', mediaType: 'song', suffix, contentType: mime[suffix] ?? 'audio/' + suffix,
    bitRate: quality === 'flac' ? undefined : parseInt(quality), isLocal: false,
    path: `${albumId(song)}/${id}.${suffix}`,
  }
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
  if (!query) lib.stars = favoriteTimes(lib.account)
  const { albums, artists } = groups(matches, lib)
  return {
    song: page(matches, params, 'song').map(s => child(s, lib)),
    album: page(albums, params, 'album'), artist: page(artists, params, 'artist'),
  }
}
