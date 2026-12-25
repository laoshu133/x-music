import { db } from '@/lib/db'
import type { Library } from '@/lib/media-library'
import { searchQQMusic } from '@/lib/qq'
import type { MusicInfo } from '@/lib/types'
import { dedupeSongs, normalizeText } from './shared'
import { rememberVirtualSong } from './virtual-store'

const pageSize = 50
const maxPages = 10

// Keep stable QQ page boundaries even when clients ask for different window sizes.
// Return the full window so each adapter can paginate songs, artists and albums.
export async function searchTracks(lib: Library, query: string, wanted: number): Promise<MusicInfo[]> {
  const terms = query.trim().split(/\s+/).map(normalizeText).filter(Boolean)
  const local = [...lib.songs.values()].filter(song => {
    const text = normalizeText([song.name, song.singer, song.albumName].join(' '))
    return terms.every(term => text.includes(term))
  })
  if (!query.trim() || wanted <= 0) return local
  const online: MusicInfo[] = []
  const pages = Math.min(maxPages, Math.ceil(wanted / pageSize))
  for (let page = 1; page <= pages; page++) {
    const result = await searchQQMusic(query, page, pageSize).catch(error => {
      if (!local.length && !online.length) throw error
    })
    if (!result?.list.length) break
    online.push(...result.list)
    if (page * pageSize >= result.total) break
  }
  if (online.length) db.transaction(() => {
    for (const song of online) rememberVirtualSong(song)
  })()
  return dedupeSongs([...local, ...online])
}
