import { playlistScope, PlaylistError } from './playlist-scope'
import { dedupePlaylists } from './shared'
import { isRecentlyUnplayableSong } from '@/lib/music-url/unplayable'
import type { AccountRecord } from '@/lib/db/accounts'
import { recommendationSongs } from './recommendations'
import { getQQPlaylistDetail } from '@/lib/qq/playlists'
import { getQQCollectedPlaylists, getQQUserPlaylists, type UserPlaylist } from '@/lib/qq/user'
import type { MusicInfo, QQPlaylistInfo } from '@/lib/types'
import { peekResource, readResource, type Priority } from './resources'

export const recommendations = [
  { id: 'daily', name: '每日推荐' },
  { id: 'guess', name: '猜你喜欢' },
] as const

export type Snapshot = { songs: MusicInfo[]; image?: string }

export function ownedLists(account: AccountRecord, priority: Priority = 'foreground', fresh = false) {
  return readResource(account, 'playlists:created', async request => {
    const result = await request(() => getQQUserPlaylists({ cookie: account.qqCookie, limit: Number.MAX_SAFE_INTEGER }))
    return result.list
  }, { priority, fresh })
}

export async function userLists(account: AccountRecord, priority: Priority = 'foreground') {
  const [created, collected] = await Promise.allSettled([
    ownedLists(account, priority),
    readResource(account, 'playlists:collected', async request => {
      const items: UserPlaylist[] = []
      for (;;) {
        const page = await request(() => getQQCollectedPlaylists(account.qqCookie, items.length))
        if (page.list.length && items.some(item => item.id === page.list[0].id)) throw new Error('Repeated QQ playlist page')
        items.push(...page.list)
        if (!page.more) return items
      }
    }, { priority }),
  ])
  if (created.status === 'rejected' && collected.status === 'rejected') throw created.reason
  return dedupePlaylists([created, collected].flatMap(result => result.status === 'fulfilled' ? result.value : []))
}

const searches = new Map<string, { info: QQPlaylistInfo; expires: number }>()
export function rememberPlaylistSearch(account: AccountRecord, items: QQPlaylistInfo[]) {
  const key = playlistScope(account)
  for (const info of items) {
    if (searches.size >= 1000) searches.delete(searches.keys().next().value!)
    searches.set(key + ':' + info.id, { info, expires: Date.now() + 30 * 60_000 })
  }
}

export async function remoteInfo(account: AccountRecord, id: string) {
  const known = peekResource<UserPlaylist[]>(account, 'playlists:created')
  const own = known && Date.now() - known.updatedAt < 600_000 && known.value.find(p => p.id === id)
  if (own) return own
  const result = searches.get(playlistScope(account) + ':' + id)
  if (result && result.expires > Date.now()) return result.info
  return (await userLists(account)).find(p => p.id === id)
}

const detailKey = (id: string) => (id === 'daily' || id === 'guess' ? 'recommendation:' : 'playlist:') + id

export function currentSnapshot(account: AccountRecord, id: string) {
  return peekResource<Snapshot>(account, detailKey(id))?.value
}

export function readDetail(account: AccountRecord, id: string, priority: Priority = 'foreground', fresh = false) {
  return readResource<Snapshot>(account, detailKey(id), async (request, preview) => {
    if (id === 'daily' || id === 'guess') {
      const playable = (songs: MusicInfo[]) => songs.filter(song => !isRecentlyUnplayableSong(song))
      const first = priority === 'background' && id === 'guess' ? (batch: MusicInfo[]) => {
        const songs = playable(batch)
        if (songs.length) preview({ songs })
      } : undefined
      const songs = await request(() => recommendationSongs(account, id, 30, undefined, first))
      return { songs: playable(songs) }
    }
    const detail = await request(() => getQQPlaylistDetail(id, account.qqCookie))
    return { songs: detail.list, image: detail.info.img }
  }, { priority, fresh })
}

export async function remotePlaylist(account: AccountRecord, id: string, priority: Priority = 'foreground') {
  const rec = recommendations.find(p => p.id === id)
  const info = rec ? undefined : await remoteInfo(account, id)
  if (!rec && !info) throw new PlaylistError('missing')
  return { ...await readDetail(account, id, priority), info }
}
