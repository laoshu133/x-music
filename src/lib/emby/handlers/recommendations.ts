import type { PlaylistSummary } from '@/lib/core/playlist-library'
import { decodeVirtualId } from '../virtual-ids'
import { playlistToEmbyItem } from './items'

export function playlistToMusicAlbumItem(playlist: PlaylistSummary) {
  const item = playlistToEmbyItem(playlist)
  return {
    ...item,
    Type: 'MusicAlbum',
    AlbumArtist: playlist.author ?? 'QQ 音乐',
    AlbumArtists: playlist.author ? [playlist.author] : ['QQ 音乐'],
    ArtistItems: [{ Name: playlist.author ?? 'QQ 音乐', Id: `${item.Id}-album-artist` }],
  }
}

export type PinnedRecommendationItemType = 'playlist' | 'musicalbum'

export function prependPinnedRecommendationItems<T extends { Id?: string }>(items: T[]) {
  const rank = (item: T) => {
    const kind = decodeVirtualId(item.Id ?? '')?.kind
    return kind === 'qq-daily' ? 0 : kind === 'qq-guess' ? 1 : 2
  }
  return items.sort((a, b) => rank(a) - rank(b))
}
