import { ensureTrack, getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { isHighestAvailableQuality } from '@/lib/quality'
import { getQQSongDetail } from '@/lib/qq'
import type { MusicInfo, MusicQuality, TrackRecord } from '@/lib/types'
import { enqueueWebdavTrackSync, requestUserTrackSync } from '@/lib/webdav/sync'
import { hasWebdavSyncableCachedMedia } from '@/lib/webdav/sync-worker'
import type { VirtualId } from './virtual-ids'
import { loadVirtualSong, rememberVirtualSong } from './virtual-store'
import {
  getRemoteMappingByRemote,
  type RemoteMappingRecord,
} from '@/lib/db/remote-mappings'
import type { AccountRecord } from '@/lib/db/accounts'
import { enqueueTrackArchive } from '@/lib/archive/track'
import { decodeClientVirtualId, highestAvailableSongQuality } from './shared'

export function trackRecordToMusicInfo(track: TrackRecord): MusicInfo {
  return {
    source: track.source,
    songmid: track.songmid,
    name: track.name,
    singer: track.singer,
    albumName: track.albumName,
    albumId: track.albumId,
    interval: track.interval,
    img: track.imageUrl,
    raw: parseTrackRawJson(track.rawJson) ?? track,
  }
}

function parseTrackRawJson(rawJson: string | undefined): unknown {
  if (!rawJson) return undefined
  try {
    return JSON.parse(rawJson) as unknown
  } catch {
    return undefined
  }
}

export function enqueueArchiveAndSyncForSong(
  account: AccountRecord | undefined,
  musicInfo: MusicInfo,
  reason: 'playback_completed' | 'favorite',
  playlistId?: string,
): void {
  if (!account?.webdavDsn) return
  const track = ensureTrack(musicInfo)
  requestUserTrackSync(account.userId, track.id, reason)
  enqueueTrackArchive({
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    musicInfo,
    reason,
    playlistId,
  })
  enqueueWebdavTrackSync(account.userId, {
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    playlistId,
    musicInfo,
    allowCachedQualityFallback: true,
  })
}

export function shouldArchiveResolvedQuality(
  musicInfo: MusicInfo,
  preferredQuality: MusicQuality,
  resolvedQuality: MusicQuality,
  attempts: Array<{ quality: MusicQuality; error: string; source?: string; musicId?: string }>,
): boolean {
  if (isHighestAvailableQuality(musicInfo, resolvedQuality)) return true
  return preferredQuality === highestAvailableSongQuality(musicInfo)
    && attempts.some(attempt => attempt.quality === preferredQuality)
}

export async function loadOrFetchVirtualSong(songmid: string, playlistId?: string): Promise<{ song: MusicInfo; playlistId?: string } | undefined> {
  const stored = loadVirtualSong(songmid)
  if (stored) return stored

  const tracked = getTrack('tx', songmid)
  if (tracked) {
    const song = trackRecordToMusicInfo(tracked)
    rememberVirtualSong(song, playlistId)
    return { song, playlistId }
  }

  const song = await getQQSongDetail(songmid).catch(() => undefined)
  if (!song) return undefined
  rememberVirtualSong(song, playlistId)
  return { song, playlistId }
}

export async function resolveSongVirtualId(itemId: string, account?: AccountRecord): Promise<Extract<VirtualId, { kind: 'qq-song' }> | undefined> {
  const decoded = decodeClientVirtualId(itemId)
  if (decoded?.kind === 'qq-song') return decoded

  const songmid = localSongmidForExternalItemId(itemId, account)
  if (songmid) return { kind: 'qq-song', songmid }

  return undefined
}

export function localSongmidForExternalItemId(itemId: string, account?: AccountRecord): string | undefined {
  const mapping = mappingForExternalTrackItemId(itemId, account)
  const songmid = mapping ? songmidFromTrackMapping(mapping) : undefined
  if (songmid) return songmid

  return directLocalSongmidForExternalItemId(itemId)
}

export function mappingForExternalTrackItemId(itemId: string, account?: AccountRecord): RemoteMappingRecord | undefined {
  const mapping = getRemoteMappingByRemote({ userId: account?.userId, remote: 'emby', remoteId: itemId })
  return mapping?.localType === 'track' ? mapping : undefined
}

function directLocalSongmidForExternalItemId(itemId: string): string | undefined {
  const track = db.prepare(`
    SELECT t.songmid
    FROM tracks t
    WHERE t.source = 'tx'
      AND (t.songmid = @itemId OR json_extract(t.raw_json, '$.songId') = @numericItemId)
    LIMIT 1
  `).get({ itemId, numericItemId: Number(itemId) }) as { songmid?: string } | undefined
  return track?.songmid
}

export function songmidFromTrackMapping(mapping: Pick<RemoteMappingRecord, 'localKey'>): string | undefined {
  return mapping.localKey.match(/^tx:(.+)$/)?.[1]
}

export function hasSyncableMedia(musicInfo: MusicInfo): boolean {
  return hasWebdavSyncableCachedMedia({
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    musicInfo,
  })
}
