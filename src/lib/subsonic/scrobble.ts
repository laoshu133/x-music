import { reportPlayback } from '@/lib/core/play-events'
import { loadVirtualSong } from '@/lib/core/virtual-store'
import type { AccountRecord } from '@/lib/db/accounts'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { ProtocolError } from './protocol'

export async function playbackReport(p: URLSearchParams, account: AccountRecord, resolve: (id: string) => Promise<MusicInfo>, client: string) {
  const state = p.get('state')
  const id = p.get('mediaId')
  const position = p.get('positionMs')
  if (state !== 'starting' && state !== 'playing' && state !== 'paused' && state !== 'stopped') {
    throw new ProtocolError(10, 'Invalid playback state')
  }
  if (p.get('mediaType') !== 'song' || !id) throw new ProtocolError(10, 'Expected song mediaId')
  if (position === null || !/^\d+$/.test(position) || !Number.isSafeInteger(Number(position))) {
    throw new ProtocolError(10, 'Invalid positionMs')
  }
  const ignore = p.get('ignoreScrobble') ?? 'false'
  const rate = Number(p.get('playbackRate') ?? 1)
  if (!['true', 'false'].includes(ignore) || !Number.isFinite(rate) || rate <= 0) {
    throw new ProtocolError(10, 'Invalid playback options')
  }
  const song = await resolve(id)
  reportPlayback(account, { song, state, client, quality: highestAvailableQuality(song),
    playlistId: loadVirtualSong(song.songmid)?.playlistId, positionMs: Number(position),
    ignoreScrobble: ignore === 'true', playbackRate: rate })
  return {}
}
