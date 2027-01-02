import { createHash } from 'node:crypto'
import type { AccountRecord } from '@/lib/db/accounts'
import { library, librarySongs } from './media-library'
import { searchQQMusic } from '@/lib/qq/search'
import type { MusicInfo } from '@/lib/types'
import { dedupeSongs } from './shared'
import { listVirtualSongs, rememberSongs } from './virtual-store'
import { readResource } from './resources'
import { playingSongs } from './playback-source'
import { connected } from './account-scope'

const pageSize = 50

export async function searchTracks(lib: { account?: AccountRecord }, query: string, wanted: number): Promise<MusicInfo[]> {
  const { account } = lib
  if (!connected(account) || wanted <= 0) return []
  const term = query.trim()
  if (!term) return librarySongs(account)
  const key = createHash('sha256').update(term).digest('hex')
  const songs: MusicInfo[] = []
  for (let page = 1; page <= Math.min(10, Math.ceil(wanted / pageSize)); page++) {
    const result = await readResource(account, 'search:' + key + ':' + page,
      request => request(() => searchQQMusic(term, page, pageSize)), { persistent: false })
    songs.push(...result.list)
    if (!result.list.length || page * pageSize >= result.total) break
  }
  rememberSongs(account, songs, true)
  return dedupeSongs(songs)
}

export function findTrackByTitle(account: AccountRecord, title: string | null, artist: string | null) {
  if (!connected(account) || !title?.trim()) return
  const songs = dedupeSongs([...playingSongs(account), ...library(account).songs.values(), ...listVirtualSongs(account).map(v => v.song)])
  const exact = songs.find(s => s.name === title && (!artist || artist === s.singer))
  if (exact) return exact
  const text = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const artists = (s: string) => text(s).split(/[、,\/;&]+/).filter(Boolean).sort().join('/')
  const matches = songs.filter(s => text(s.name) === text(title) && (!artist || artists(s.singer) === artists(artist)))
  if (matches.length === 1) return matches[0]
}
