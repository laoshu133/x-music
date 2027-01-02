import type { AccountRecord } from '@/lib/db/accounts'
import { accountScope, connected } from './account-scope'
import type { MusicInfo } from '@/lib/types'
import { db } from '@/lib/db'

export function rememberVirtualSong(song: MusicInfo, _playlistId?: string): void {
  db.prepare(`
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `).run(`virtual.song.${song.songmid}`, JSON.stringify({ song: publicSong(song) }))
}

export function loadVirtualSong(songmid: string): { song: MusicInfo; playlistId?: string } | undefined {
  const row = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(`virtual.song.${songmid}`) as { value_json: string } | undefined
  if (!row) return undefined
  return { song: publicSong(JSON.parse(row.value_json).song) }
}

export function forgetVirtualSong(songmid: string): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.song.${songmid}`)
}

// Only public metadata belongs to the global playback lookup. Discovery is account-scoped.
function publicSong(song: MusicInfo) {
  const raw = song.raw as Record<string, unknown> | undefined
  const keys = ['songId', 'singerMid', 'songType', 'strMediaMid', 'albumMid', 'songmid', 'year', 'time_public', 'genre']
  return { ...song, raw: raw && Object.fromEntries(keys.map(key => [key, raw[key]])) }
}

const indexed = new WeakMap<MusicInfo[], string>()

export function rememberSongs(account: AccountRecord, songs: MusicInfo[], discovery = false) {
  if (!connected(account) || !songs.length) return
  const scope = accountScope(account)
  const key = scope + ':' + discovery
  if (indexed.get(songs) === key) return
  const insert = db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)')
  db.transaction(() => {
    for (const song of songs) {
      rememberVirtualSong(song)
      if (discovery) insert.run('discovery.' + scope + '.' + song.songmid, JSON.stringify({ song: publicSong(song) }))
    }
  })()
  indexed.set(songs, key)
}

export function listVirtualSongs(account: AccountRecord): Array<{ song: MusicInfo; playlistId?: string }> {
  if (!connected(account)) return []
  const rows = db.prepare(`
    SELECT value_json
    FROM app_settings
    WHERE key GLOB ?
    ORDER BY updated_at DESC
  `).all('discovery.' + accountScope(account) + '.*') as Array<{ value_json: string }>
  return rows.flatMap((row) => {
    try {
      const parsed = JSON.parse(row.value_json) as { song?: MusicInfo; playlistId?: string }
      return parsed.song ? [{ song: parsed.song, playlistId: parsed.playlistId }] : []
    } catch {
      return []
    }
  })
}

export function forgetVirtualPlaylist(id: string): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.playlist.${id}`)
}

export function rememberVirtualAlbumSongs(albumId: string, songs: MusicInfo[], account?: AccountRecord): void {
  db.prepare(`
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `).run(`virtual.album.${account ? accountScope(account) : 'public'}.${albumId}`, JSON.stringify({ songs }))
}

export function loadVirtualAlbumSongs(albumId: string, account?: AccountRecord): MusicInfo[] {
  const row = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(`virtual.album.${account ? accountScope(account) : 'public'}.${albumId}`) as { value_json: string } | undefined
  if (!row) return []
  return (JSON.parse(row.value_json) as { songs?: MusicInfo[] }).songs ?? []
}

export function forgetVirtualAlbum(albumId: string, account?: AccountRecord): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(`virtual.album.${account ? accountScope(account) : 'public'}.${albumId}`)
}
