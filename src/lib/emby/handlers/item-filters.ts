import type { MusicInfo } from '@/lib/types'
import { decodeVirtualId, type VirtualId } from '../virtual-ids'
import { loadVirtualSong } from '../virtual-store'
import { splitArtists, dedupeStrings, isMusicLibraryId, normalizeText } from './shared'
import type { PinnedRecommendationItemType } from './recommendations'

export function virtualGenreIds(url: URL): string[] {
  const raw = url.searchParams.get('GenreIds') ?? url.searchParams.get('genreIds') ?? ''
  return raw
    .split(',')
    .map(value => decodeVirtualId(value.trim()))
    .filter((value): value is Extract<VirtualId, { kind: 'qq-genre' }> => value?.kind === 'qq-genre')
    .map(value => value.id)
}

export function parseIncludeTypes(includeTypes: string): Set<string> {
  return new Set(includeTypes.split(',').map(item => item.trim().toLowerCase()).filter(Boolean))
}

export function shouldIncludeType(requestedTypes: Set<string>, type: string): boolean {
  return requestedTypes.size === 0 || requestedTypes.has(type)
}

export function requestedSingleContainerType(requestedTypes: Set<string>): PinnedRecommendationItemType | undefined {
  if (requestedTypes.size !== 1) return undefined
  if (requestedTypes.has('playlist')) return 'playlist'
  if (requestedTypes.has('musicalbum')) return 'musicalbum'
  return undefined
}

export function shouldPrependPinnedRecommendationItems(
  url: URL,
  requestedTypes: Set<string>,
  parentId: string,
  type: PinnedRecommendationItemType,
): boolean {
  if (!isMusicLibraryId(parentId)) return false
  if (requestedSingleContainerType(requestedTypes) !== type) return false
  if ((url.searchParams.get('SearchTerm') ?? url.searchParams.get('searchTerm') ?? url.searchParams.get('search'))?.trim()) return false
  if (requestFilters(url).size > 0) return false
  if (hasVirtualArtistFilter(url) || virtualGenreIds(url).length > 0) return false
  return !hasSpecialContainerFilter(url)
}

function hasSpecialContainerFilter(url: URL): boolean {
  const keys = [
    'AlbumArtistIds',
    'ArtistIds',
    'GenreIds',
    'Ids',
    'IsFavorite',
    'IsPlayed',
    'LimitToItems',
    'MinDateLastSaved',
    'NameStartsWith',
    'NameStartsWithOrGreater',
    'OfficialRatings',
    'PersonIds',
    'SearchTerm',
    'SeriesStatuses',
    'StudioIds',
    'Tags',
    'Years',
    'Year',
    'albumArtistIds',
    'artistIds',
    'genreIds',
    'ids',
    'isFavorite',
    'isPlayed',
    'limitToItems',
    'minDateLastSaved',
    'nameStartsWith',
    'nameStartsWithOrGreater',
    'officialRatings',
    'personIds',
    'searchTerm',
    'seriesStatuses',
    'studioIds',
    'tags',
    'years',
    'year',
  ]
  return keys.some(key => Boolean(url.searchParams.get(key)?.trim()))
}

export function shouldIncludePlaylistTracks(requestedTypes: Set<string>): boolean {
  return requestedTypes.size === 0 || requestedTypes.has('audio') || requestedTypes.has('musicvideo')
}

export function filterItemsByTypes(items: any[], requestedTypes: Set<string>): any[] {
  if (requestedTypes.size === 0) return items
  return items.filter(item => requestedTypes.has(String(item?.Type ?? '').toLowerCase()))
}

export function matchesSongSearch(song: MusicInfo, searchTerm?: string | null): boolean {
  const normalizedSearchTerm = normalizeText(searchTerm?.trim() ?? '')
  if (!normalizedSearchTerm) return true
  return normalizeText(`${song.name} ${song.singer} ${song.albumName}`).includes(normalizedSearchTerm)
}

export function hasEquivalentEmbySong(items: any[], song: MusicInfo): boolean {
  const songName = normalizeText(song.name)
  const songArtist = normalizeText(song.singer)
  return items.some(item => {
    if (String(item?.Type ?? '').toLowerCase() !== 'audio') return false
    const itemName = normalizeText(String(item?.Name ?? ''))
    const itemArtist = normalizeText(Array.isArray(item?.Artists) ? item.Artists.join(' ') : String(item?.Artist ?? ''))
    return itemName === songName && (!songArtist || itemArtist.includes(songArtist) || songArtist.includes(itemArtist))
  })
}

export function hasEquivalentEmbyPlaylist(items: any[], name: string): boolean {
  const normalized = normalizeText(name)
  return items.some(item => String(item?.Type ?? '').toLowerCase() === 'playlist' && normalizeText(String(item?.Name ?? '')) === normalized)
}

function hasEquivalentEmbyAlbum(items: any[], name: string): boolean {
  const normalized = normalizeText(name)
  return items.some(item => String(item?.Type ?? '').toLowerCase() === 'musicalbum' && normalizeText(String(item?.Name ?? '')) === normalized)
}

export function hasEquivalentEmbyItem(items: any[], item: any): boolean {
  const id = String(item?.Id ?? '')
  const name = normalizeText(String(item?.Name ?? ''))
  const type = String(item?.Type ?? '').toLowerCase()
  return items.some(existing => {
    if (id && String(existing?.Id ?? '') === id) return true
    return type === String(existing?.Type ?? '').toLowerCase() && name === normalizeText(String(existing?.Name ?? ''))
  })
}

function parseFilters(filters: string): Set<string> {
  return new Set(filters.split(',').map(item => item.trim().toLowerCase()).filter(Boolean))
}

export function requestFilters(url: URL): Set<string> {
  const filters = parseFilters(url.searchParams.get('Filters') ?? url.searchParams.get('filters') ?? '')
  const favorite = url.searchParams.get('isFavorite') ?? url.searchParams.get('IsFavorite')
  if (favorite?.toLowerCase() === 'true') filters.add('isfavorite')
  return filters
}

export function hasVirtualArtistFilter(url: URL): boolean {
  return virtualArtistNames(url).length > 0
}

export function virtualArtistNames(url: URL): string[] {
  const values = [
    url.searchParams.get('ArtistIds'),
    url.searchParams.get('artistIds'),
    url.searchParams.get('AlbumArtistIds'),
    url.searchParams.get('albumArtistIds'),
  ].filter((value): value is string => Boolean(value))
  return dedupeStrings(values.flatMap(value => value.split(',').flatMap(readVirtualArtistNames)))
}

function readVirtualArtistNames(value: string): string[] {
  const decoded = decodeURIComponent(value)
  return decoded
    .split(/[,/]/)
    .map(part => part.match(/^(.+)-(?:album-)?artist-\d+$/i)?.[1])
    .filter((songmid): songmid is string => Boolean(songmid))
    .flatMap(songmid => {
      const song = loadVirtualSong(songmid)?.song
      return song ? splitArtists(song.singer) : [songmid]
    })
}
