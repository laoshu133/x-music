import type { AccountRecord } from '@/lib/db/accounts'
import { setSongFavorite } from '@/lib/core/favorites'
import { submitPlays } from '@/lib/core/history'
import { browse, changeStars, library } from '@/lib/core/catalog'
import { loadVirtualSong } from '@/lib/core/virtual-store'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { ProtocolError } from './protocol'

export async function personal(method: string, p: URLSearchParams, account: AccountRecord, resolve: (id: string) => Promise<MusicInfo>) {
  const user = account.userId
  const ids = p.getAll('id')
  const containers = method === 'scrobble' ? [] : (['album', 'artist'] as const)
    .flatMap(kind => p.getAll(kind + 'Id').map(id => ({ id, kind })))
  const count = ids.length + containers.length
  if (!count || count > 1000) throw new ProtocolError(10, 'Expected 1–1000 ids')
  if (method === 'scrobble' && p.get('submission') === 'false') return {}
  const times = method === 'scrobble' ? p.getAll('time') : []
  if ((times.length && times.length !== ids.length) || times.some(t => !/^\d+$/.test(t) || !Number.isFinite(new Date(Number(t)).getTime()))) {
    throw new ProtocolError(10, 'Expected one millisecond timestamp per song')
  }
  const tracks: MusicInfo[] = []
  for (const key of ids) tracks.push(await resolve(key))
  if (method === 'scrobble') {
    submitPlays(account, tracks.map((song, i) => ({
      song, quality: highestAvailableQuality(song), playlistId: loadVirtualSong(song.songmid)?.playlistId,
      playedAt: times[i] ? new Date(Number(times[i])).toISOString() : undefined,
    })))
    return {}
  }
  const lib = containers.length ? library(account) : undefined
  const changes = containers.map(({ id, kind }) => {
    if (method === 'unstar') return { id, kind }
    const catalog = browse(lib!, id)
    const item = catalog[kind === 'album' ? 'albums' : 'artists'].find(item => item.id === id)
    if (!item) throw new ProtocolError(70, 'Unknown album or artist')
    return { id, kind, item }
  })
  changeStars(user, changes)
  for (const track of new Map(tracks.map(s => [s.songmid, s])).values()) {
    await setSongFavorite(account, track, method === 'star', loadVirtualSong(track.songmid)?.playlistId)
  }
  return {}
}
