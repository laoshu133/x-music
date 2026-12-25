import type { AccountRecord } from '@/lib/db/accounts'
import { setSongFavorite } from '@/lib/core/favorites'
import { submitPlays } from '@/lib/core/history'
import { loadVirtualSong } from '@/lib/core/virtual-store'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { ProtocolError } from './protocol'

export async function personal(method: string, p: URLSearchParams, account: AccountRecord, resolve: (id: string) => Promise<MusicInfo>, client: string) {
  const ids = p.getAll('id')
  if (method !== 'scrobble' && (p.has('artistId') || p.has('albumId'))) {
    throw new ProtocolError(50, 'Only QQ song favorites are supported')
  }
  const count = ids.length
  if (!count || count > 1000) throw new ProtocolError(10, 'Expected 1–1000 ids')
  if (method === 'scrobble' && !['true', 'false'].includes(p.get('submission') ?? 'true')) {
    throw new ProtocolError(10, 'Invalid submission')
  }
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
    })), client, p.get('submission') !== 'false')
    return {}
  }
  for (const track of new Map(tracks.map(s => [s.songmid, s])).values()) {
    await setSongFavorite(account, track, method === 'star')
  }
  return {}
}
