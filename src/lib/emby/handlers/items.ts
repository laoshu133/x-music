import type { PrivatePlaylist } from '@/lib/core/playlists'
import type { MusicInfo, MusicQuality, QQPlaylistInfo } from '@/lib/types'
import { albumVirtualId, encodeVirtualId, genreVirtualId, playlistVirtualId, songVirtualId, type VirtualId } from '../virtual-ids'
import { loadVirtualAlbumSongs, loadVirtualPlaylist, rememberVirtualAlbumSongs } from '../virtual-store'
import type { AccountRecord } from '@/lib/db/accounts'
import {
  LOCAL_SERVER_ID,
  VIRTUAL_RECOMMENDATION_PLAYLIST_PLAY_COUNT,
  QQ_RECOMMENDATION_INITIAL_TOTAL_HINT,
  QQ_FAVORITE_ORDER_BASE_MS,
  FAVORITE_SORT_TIME,
} from './constants'
import {
  audioQualityBitrate,
  availableSongQualities,
  parseTimeMs,
  nonEmptyString,
  readNestedRawValue,
  highestAvailableSongQuality,
  readNestedString,
  dedupeSongs,
  splitArtists,
  dedupeStrings,
  intervalToTicks,
  normalizeText,
  compactRecord,
} from './shared'

export function virtualContainerToEmbyItem(decoded: VirtualId): any | undefined {
  if (decoded.kind === 'qq-playlist') {
    const playlist = loadVirtualPlaylist(decoded.id)
    return playlist ? playlistToEmbyItem(playlist) : undefined
  }

  if (decoded.kind === 'qq-daily') {
    return playlistToEmbyItem(loadVirtualPlaylist('__daily__') ?? defaultVirtualPlaylist('__daily__'))
  }

  if (decoded.kind === 'qq-guess') {
    return playlistToEmbyItem(loadVirtualPlaylist('__guess__') ?? defaultVirtualPlaylist('__guess__'))
  }

  if (decoded.kind === 'qq-album') {
    const songs = loadVirtualAlbumSongs(decoded.id)
    const first = songs[0]
    if (!first) return undefined
    const artists = dedupeStrings(songs.flatMap(song => splitArtists(song.singer)))
    return {
      Name: first.albumName || 'Unknown Album',
      ServerId: LOCAL_SERVER_ID,
      Id: albumVirtualId(decoded.id),
      Type: 'MusicAlbum',
      MediaType: 'Audio',
      IsFolder: true,
      AlbumArtist: artists[0] ?? '',
      AlbumArtists: artists,
      ArtistItems: artists.map((name, index) => ({ Name: name, Id: `${decoded.id}-album-artist-${index}` })),
      ChildCount: songs.length,
      RecursiveItemCount: songs.length,
      ImageTags: first.img ? { Primary: first.albumId || first.songmid } : {},
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: true,
      },
    }
  }

  if (decoded.kind === 'qq-genre') {
    return {
      Name: decoded.id,
      ServerId: LOCAL_SERVER_ID,
      Id: genreVirtualId(decoded.id),
      Type: 'Genre',
      IsFolder: true,
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: false,
      },
    }
  }

  return undefined
}

export function defaultVirtualPlaylist(id: '__daily__' | '__guess__'): QQPlaylistInfo {
  const now = new Date().toISOString()
  return {
    source: 'tx',
    id,
    name: id === '__daily__' ? 'QQ 每日推荐' : 'QQ 猜你喜欢',
    author: 'QQ 音乐',
    total: QQ_RECOMMENDATION_INITIAL_TOTAL_HINT,
    playCount: VIRTUAL_RECOMMENDATION_PLAYLIST_PLAY_COUNT,
    time: now,
  }
}

export function favoriteItemTimeCandidates(item: any): unknown[] {
  return [
    item?.[FAVORITE_SORT_TIME],
    item?.UserData?.FavoriteDate,
    item?.UserData?.DateFavorite,
    item?.UserData?.DateLastFavorite,
    item?.UserData?.LastPlayedDate,
    item?.DateFavorite,
    item?.DateLastFavorite,
    item?.DateModified,
    item?.DateCreated,
    item?.PremiereDate,
  ]
}

export function favoriteSongsToAlbumItems(songs: MusicInfo[]) {
  const albums = new Map<string, MusicInfo[]>()
  for (const song of songs) {
    const albumId = song.albumId?.trim()
    const albumName = song.albumName?.trim()
    if (!albumId && !albumName) continue
    const key = albumId || normalizeText(albumName ?? '')
    if (!key) continue
    const existing = albums.get(key) ?? []
    existing.push(song)
    albums.set(key, existing)
  }

  return [...albums.entries()].map(([albumId, albumSongs]) => {
    const first = albumSongs[0]!
    rememberVirtualAlbumSongs(albumId, dedupeSongs(albumSongs))
    const artists = dedupeStrings(albumSongs.flatMap(song => splitArtists(song.singer)))
    return {
      Name: first.albumName || 'Unknown Album',
      ServerId: LOCAL_SERVER_ID,
      Id: albumVirtualId(albumId),
      Type: 'MusicAlbum',
      MediaType: 'Audio',
      IsFolder: true,
      AlbumArtist: artists[0] ?? '',
      AlbumArtists: artists,
      ArtistItems: artists.map((name, index) => ({ Name: name, Id: `${albumId}-album-artist-${index}` })),
      ChildCount: albumSongs.length,
      RecursiveItemCount: albumSongs.length,
      ImageTags: first.img ? { Primary: first.albumId || first.songmid } : {},
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: true,
      },
    }
  })
}

export function favoriteSongsToGenreItems(songs: MusicInfo[]) {
  const genreCounts = new Map<string, number>()
  for (const song of songs) {
    const genres = songGenres(song)
    for (const genre of genres.length > 0 ? genres : ['QQ Music']) {
      genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + 1)
    }
  }

  return [...genreCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({
      Name: name,
      ServerId: LOCAL_SERVER_ID,
      Id: genreVirtualId(name),
      Type: 'Genre',
      IsFolder: true,
      ChildCount: count,
      RecursiveItemCount: count,
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: false,
      },
    }))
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

export function privatePlaylistItem(playlist: PrivatePlaylist) {
  return {
    Id: encodeVirtualId({ kind: 'private-playlist', id: playlist.id }),
    ServerId: LOCAL_SERVER_ID, Name: playlist.name, Type: 'Playlist', MediaType: 'Audio',
    IsFolder: true, CanDelete: false, CanEdit: false, DateCreated: playlist.created,
    DateLastMediaAdded: playlist.changed, RecursiveItemCount: playlist.songIds.length,
    Overview: playlist.comment ?? undefined,
  }
}

export function playlistToEmbyItem(playlist: QQPlaylistInfo) {
  const id = playlist.id === '__daily__'
    ? encodeVirtualId({ kind: 'qq-daily' })
    : playlist.id === '__guess__'
      ? encodeVirtualId({ kind: 'qq-guess' })
      : playlistVirtualId(playlist.id)
  const updatedAt = playlistUpdatedAt(playlist)
  return {
    Name: playlist.name,
    ServerId: LOCAL_SERVER_ID,
    Id: id,
    Type: 'Playlist',
    MediaType: 'Audio',
    IsFolder: true,
    DateCreated: updatedAt,
    PremiereDate: updatedAt,
    DateLastMediaAdded: updatedAt,
    RecursiveItemCount: playlist.total ?? 0,
    Overview: playlist.desc,
    ImageTags: playlist.img ? { Primary: playlist.id } : {},
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: playlistPlayCountNumber(playlist),
      LastPlayedDate: updatedAt,
      IsFavorite: false,
      Played: playlistPlayCountNumber(playlist) > 0,
    },
  }
}

function playlistUpdatedAt(playlist: QQPlaylistInfo): string {
  if (playlist.id === '__daily__' || playlist.id === '__guess__') return new Date().toISOString()
  const time = playlistTimeMs(playlist)
  return time > 0 ? new Date(time).toISOString() : '2000-01-01T00:00:00.000Z'
}

export function playlistTimeMs(playlist: Pick<QQPlaylistInfo, 'time'>): number {
  if (!playlist.time) return 0
  const time = Date.parse(playlist.time)
  return Number.isFinite(time) ? time : 0
}

function playlistPlayCountNumber(playlist: Pick<QQPlaylistInfo, 'playCount'>): number {
  const raw = playlist.playCount ?? ''
  const normalized = raw.endsWith('亿')
    ? Number.parseFloat(raw) * 100000000
    : raw.endsWith('万')
      ? Number.parseFloat(raw) * 10000
      : Number.parseFloat(raw)
  return Number.isFinite(normalized) ? Math.floor(normalized) : 0
}

export function songToEmbyItem(song: MusicInfo, _playlistId?: string, isFavorite = false, account?: AccountRecord) {
  const artists = splitArtists(song.singer)
  const runtimeTicks = intervalToTicks(song.interval)
  const itemId = embyFacingSongItemId(song, account)
  const virtualId = songVirtualId(song)
  const mediaSources = songMediaSources(song, runtimeTicks, itemId, virtualId)
  const mediaSource = mediaSources[0]
  const imageTag = songImageTag(song, itemId)
  const albumId = nonEmptyString(song.albumId)

  return compactRecord({
    Name: song.name,
    ServerId: LOCAL_SERVER_ID,
    Id: itemId,
    DateCreated: '2000-01-01T00:00:00.0000000Z',
    CanDelete: false,
    CanDownload: true,
    Container: mediaSource.Container,
    SortName: song.name,
    Path: mediaSource.Path,
    Size: mediaSource.Size,
    Bitrate: mediaSource.Bitrate,
    ProductionYear: songProductionYear(song),
    Type: 'Audio',
    MediaType: 'Audio',
    IsFolder: false,
    Album: song.albumName,
    AlbumId: albumId && albumId !== '空' ? albumVirtualId(albumId) : undefined,
    AlbumPrimaryImageTag: imageTag,
    AlbumArtist: artists.join(','),
    AlbumArtists: artists.length ? [{ Name: artists.join(','), Id: `${song.songmid}-album-artist` }] : [],
    Artists: artists,
    ArtistItems: artists.map((name, index) => ({ Name: name, Id: `${song.songmid}-artist-${index}` })),
    Composers: [],
    RunTimeTicks: runtimeTicks,
    HasLyrics: true,
    MediaSources: mediaSources,
    ImageTags: imageTag ? { Primary: imageTag } : {},
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: isFavorite,
      Played: false,
    },
  })
}

function embyFacingSongItemId(song: MusicInfo, account?: AccountRecord): string {
  return songVirtualId(song)
}

export function favoriteSongToEmbyItem(song: MusicInfo, index: number, account?: AccountRecord) {
  const item = songToEmbyItem(song, undefined, true, account) as ReturnType<typeof songToEmbyItem> & {
    UserData: ReturnType<typeof songToEmbyItem>['UserData'] & { LastPlayedDate?: string }
  }
  const favoriteTime = qqFavoriteSongTimeMs(song)
  if (favoriteTime > 0) {
    const favoriteDate = new Date(favoriteTime).toISOString()
    item.DateCreated = favoriteDate
    item.UserData.LastPlayedDate = favoriteDate
  } else {
    Object.defineProperty(item, FAVORITE_SORT_TIME, {
      value: QQ_FAVORITE_ORDER_BASE_MS - index,
      enumerable: false,
    })
  }
  return item
}

function qqFavoriteSongTimeMs(song: MusicInfo): number {
  return parseTimeMs(readNestedRawValue(song.raw, [
    'favoriteTime',
    'favTime',
    'fav_time',
    'addTime',
    'add_time',
    'modifyTime',
    'modify_time',
    'ctime',
    'createTime',
    'create_time',
  ]))
}

export function songMediaSources(
  song: MusicInfo,
  runtimeTicks?: number,
  itemId = songVirtualId(song),
  virtualId = songVirtualId(song),
  preferredQuality = preferredSongQuality(song),
) {
  const available = availableSongQualities(song)
  const preferredIndex = available.indexOf(preferredQuality)
  const ordered = preferredIndex < 0
    ? available
    : [...available.slice(preferredIndex), ...available.slice(0, preferredIndex)]
  return ordered.map(quality => songMediaSource(song, runtimeTicks, itemId, virtualId, quality))
}

function songMediaSource(
  song: MusicInfo,
  runtimeTicks?: number,
  itemId = songVirtualId(song),
  _virtualId = songVirtualId(song),
  quality = preferredSongQuality(song),
) {
  const highestQuality = preferredSongQuality(song)
  const bitrate = audioQualityBitrate(quality)
  const container = quality === 'flac' ? 'flac' : 'mp3'
  const codec = quality === 'flac' ? 'flac' : 'mp3'
  const audioPath = `/Audio/${encodeURIComponent(itemId)}/universal`
  const qualityQuery = `quality=${encodeURIComponent(quality)}`
  const subtitleDeliveryUrl = `/Items/${encodeURIComponent(itemId)}/Subtitles/1/Stream.js`
  const mediaStreams = compactRecord({
    Codec: codec,
    TimeBase: '1/44100',
    DisplayTitle: `${codec.toUpperCase()} stereo`,
    IsInterlaced: false,
    ChannelLayout: 'stereo',
    BitRate: bitrate,
    BitDepth: quality === 'flac' ? 16 : undefined,
    Channels: 2,
    SampleRate: 44100,
    IsDefault: true,
    IsForced: false,
    IsHearingImpaired: false,
    Type: 'Audio',
    Index: 0,
    IsExternal: false,
    IsTextSubtitleStream: false,
    SupportsExternalStream: false,
    Protocol: 'Http',
    ExtendedVideoType: 'None',
    ExtendedVideoSubType: 'None',
    ExtendedVideoSubTypeDescription: 'None',
    AttachmentSize: 0,
  })
  const subtitleStream = subtitleDeliveryUrl
    ? {
        Codec: 'lrc',
        DisplayTitle: 'QQ Music Lyrics',
        IsInterlaced: false,
        IsDefault: true,
        IsForced: false,
        IsHearingImpaired: false,
        Type: 'Subtitle',
        Index: 1,
        IsExternal: true,
        IsTextSubtitleStream: true,
        SupportsExternalStream: true,
        Protocol: 'Http',
        DeliveryMethod: 'External',
        DeliveryUrl: subtitleDeliveryUrl,
        Language: 'zho',
        AttachmentSize: 0,
      }
    : undefined

  return {
    Protocol: 'Http',
    Id: quality === highestQuality ? itemId : `${itemId}-${quality}`,
    Path: quality === highestQuality ? audioPath : `${audioPath}?${qualityQuery}`,
    DirectStreamUrl: `${audioPath}?${qualityQuery}`,
    Type: 'Default',
    Container: container,
    Size: readSongQualitySize(song, quality),
    Name: song.name,
    IsRemote: true,
    HasMixedProtocols: false,
    RunTimeTicks: runtimeTicks,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    SupportsProbing: false,
    MediaStreams: subtitleStream ? [mediaStreams, subtitleStream] : [mediaStreams],
    Formats: [],
    Bitrate: bitrate,
    RequiredHttpHeaders: {},
    AddApiKeyToDirectStreamUrl: true,
    ReadAtNativeFramerate: false,
    DefaultAudioStreamIndex: 0,
    DefaultSubtitleStreamIndex: subtitleStream ? 1 : undefined,
    ItemId: itemId,
  }
}

export function preferredSongQuality(song: MusicInfo): MusicQuality {
  return highestAvailableSongQuality(song)
}

function readSongQualitySize(song: MusicInfo, quality: MusicQuality): number | undefined {
  const sizeText = song.types?.find(item => item.type === quality)?.size
  if (!sizeText) return undefined
  const match = sizeText.match(/([\d.]+)\s*(B|KB|MB|GB)?/i)
  if (!match?.[1]) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value)) return undefined
  const unit = match[2]?.toUpperCase() ?? 'B'
  const multiplier = unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1
  return Math.round(value * multiplier)
}

function songImageTag(song: MusicInfo, itemId = songVirtualId(song)): string | undefined {
  if (!song.img) return undefined
  return itemId
}

function songProductionYear(song: MusicInfo): number | undefined {
  const raw = song.raw
  if (!raw || typeof raw !== 'object') return undefined
  const value = readNestedString(raw as Record<string, unknown>, ['year'])
    ?? readNestedString(raw as Record<string, unknown>, ['time_public'])
    ?? readNestedString(raw as Record<string, unknown>, ['album', 'time_public'])
  const year = value?.match(/\d{4}/)?.[0]
  if (!year) return undefined
  const parsed = Number(year)
  return Number.isInteger(parsed) ? parsed : undefined
}
