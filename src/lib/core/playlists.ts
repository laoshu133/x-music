import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { readQQSongId } from '@/lib/qq/lyrics'
import { getQQSongDetail } from '@/lib/qq/song'
import { getQQPlaylistMetadata, writeQQPlaylist } from '@/lib/qq/playlists'
import type { UserPlaylist } from '@/lib/qq/user'
import { PlaylistError } from './playlist-scope'
import { ownedLists, readDetail } from './playlist-source'
import { invalidateResource, schedule, serializeWrite } from './resources'

export function editable(info?: UserPlaylist) {
  return Boolean(info?.owned && Number.isSafeInteger(info.dirId) && info.dirId! > 0 && info.dirId !== 201
    && Number.isSafeInteger(Number(info.id)) && Number(info.id) > 0)
}

type Edit = {
  id?: string
  name?: string
  add?: MusicInfo[]
  remove?: number[]
  delete?: boolean
  replace?: boolean
  comment?: string
}

async function songInfo(song: MusicInfo) {
  const track = readQQSongId(song) ? song : await schedule(() => getQQSongDetail(song.songmid))
  const songId = readQQSongId(track)
  if (!songId || track.songmid !== song.songmid) throw new PlaylistError('unsupported')
  return { songId, songType: (track.raw as { songType?: number })?.songType ?? 0 }
}

export function editPlaylist(account: AccountRecord, edit: Edit) {
  return serializeWrite(account, async () => {
    if ((!edit.id && edit.comment !== undefined) || (edit.id && edit.replace) ||
      (edit.name !== undefined && !edit.name.trim())) throw new PlaylistError('unsupported')
    if (edit.id !== undefined && !/^[1-9]\d*$/.test(edit.id)) throw new PlaylistError('missing')
    let id = edit.id
    let dirId: number | undefined
    let remove: MusicInfo[] = []
    if (id) {
      const info = (await ownedLists(account, 'foreground', true)).find(item => item.id === id)
      if (!editable(info)) throw new PlaylistError('readonly')
      dirId = info!.dirId

      if (edit.remove?.length) {
        const { songs } = await readDetail(account, id, 'foreground', true)
        remove = edit.remove.map(i => {
          if (!songs[i]) throw new PlaylistError('missing')
          return songs[i]
        })
      }
    } else if (!edit.name?.trim() || edit.delete || edit.remove?.length) throw new PlaylistError('missing')
    const add = await Promise.all((edit.add ?? []).map(songInfo))
    const del = await Promise.all(remove.map(songInfo))
    const metadata = edit.name !== undefined || edit.comment !== undefined
    if (id && !metadata && !edit.delete && !add.length && !del.length) throw new PlaylistError('unsupported')
    const write = (method: Parameters<typeof writeQQPlaylist>[1], param: Record<string, unknown>) =>
      schedule(() => writeQQPlaylist(account.qqCookie, method, param))
    try {
      if (edit.delete) {
        await write('DelPlaylist', { dirId })
        return id!
      }
      if (id && dirId && metadata) {
        // QQ replaces the entire directory record. Never use cached or client-supplied ancillary fields.
        const playlistId = id
        const directory = dirId
        const read = () => schedule(() => getQQPlaylistMetadata(account.qqCookie, playlistId, directory))
        const before = await read()
        const name = edit.name?.trim() ?? before.name
        const comment = edit.comment ?? before.comment
        if (name !== before.name || comment !== before.comment) {
          await write('EditPlaylist', {
            dirId, mask: 95, dirNewName: name, dirNewDesc: comment,
            dirNewPicUrl: before.image, dirNewPicUrl2: before.image2,
            dirNewtaglist: before.tags, dirShow: before.visibility,
          })
          const after = await read()
          if (after.name !== name || after.comment !== comment || after.visibility !== before.visibility ||
            after.tags !== before.tags) throw Error('QQ playlist edit not confirmed')
        }
      }
      if (!id) {
        const result = await write('AddPlaylist', { dirName: edit.name!.trim() })
        if (!result?.tid || !Number.isSafeInteger(Number(result.tid)) || Number(result.tid) <= 0 || !result.dirId || result.dirId === 201) throw new PlaylistError('unsupported')
        id = String(result.tid)
        dirId = result.dirId
      }
      const target = { dirId, tid: Number(id), bFmtUtf8: true }
      if (del.length) await write('DelSonglist', { ...target, v_songInfo: del })
      if (add.length) await write('AddSonglist', { ...target, v_songInfo: add })
      return id
    } finally {
      // Also invalidate after partial multi-step writes and ambiguous upstream timeouts.
      invalidateResource(account, id ? 'playlist:' + id : 'playlists')
    }
  })
}
