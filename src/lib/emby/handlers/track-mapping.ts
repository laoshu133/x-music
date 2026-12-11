import { ensureTrack, getTrack } from '@/lib/cache/store'
import { db } from '@/lib/db'
import { isHighestAvailableQuality } from '@/lib/quality'
import { getQQSongDetail } from '@/lib/qq'
import type { MusicInfo, MusicQuality, TrackRecord } from '@/lib/types'
import { enqueueEmbyTrackSync, requestUserTrackSync } from '../sync'
import { hasEmbySyncableCachedMedia } from '../sync-worker'
import type { VirtualId } from '../virtual-ids'
import { loadVirtualSong, rememberVirtualSong } from '../virtual-store'
import {
  deleteRemoteMapping,
  getRemoteMapping,
  getRemoteMappingByRemote,
  upsertRemoteMapping,
  type RemoteMappingRecord,
} from '@/lib/db/remote-mappings'
import { fetchEmbyJson, searchEmbyAudioByName } from '../upstream-api'
import type { AccountRecord } from '@/lib/db/accounts'
import { hasUpstreamEmbyConfigured } from '../auth'
import { embyConfigForAccount } from '../config'
import { enqueueTrackArchive } from '@/lib/archive/track'
import { decodeClientVirtualId, looksLikeQQSongMid, highestAvailableSongQuality, normalizeText } from './shared'

export function remoteIdForVirtualItem(decoded: VirtualId, account?: AccountRecord): string | undefined {
  return remoteMappingForVirtualItem(decoded, account)?.remoteId
}

export function remoteMappingForVirtualItem(decoded: VirtualId, account?: AccountRecord): RemoteMappingRecord | undefined {
  if (decoded.kind === 'qq-playlist') {
    return getRemoteMapping({ userId: account?.userId, localType: 'playlist', localKey: `qq:${decoded.id}`, remote: 'emby' })
  }
  if (decoded.kind === 'qq-song') {
    return getRemoteMapping({ userId: account?.userId, localType: 'track', localKey: `tx:${decoded.songmid}`, remote: 'emby' })
  }
  return undefined
}

export function forgetRemoteMappingForVirtualItem(decoded: VirtualId, mapping?: RemoteMappingRecord): void {
  const userId = mapping?.userId
  const remoteId = mapping?.remoteId
  if (decoded.kind === 'qq-playlist') {
    deleteRemoteMapping({ userId, localType: 'playlist', localKey: `qq:${decoded.id}`, remote: 'emby', remoteId })
  } else if (decoded.kind === 'qq-song') {
    deleteRemoteMapping({ userId, localType: 'track', localKey: `tx:${decoded.songmid}`, remote: 'emby', remoteId })
  }
}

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
  if (!account || !shouldArchiveForAccount(account)) return
  const track = ensureTrack(musicInfo)
  requestUserTrackSync(account.userId, track.id, reason)
  enqueueTrackArchive({
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    musicInfo,
    reason,
    playlistId,
  })
  enqueueEmbyTrackSync(account.userId, {
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    playlistId,
    musicInfo,
    allowCachedQualityFallback: true,
  })
}

function shouldArchiveForAccount(account: AccountRecord | undefined): boolean {
  const config = embyConfigForAccount(account)
  return Boolean(config.sourceWebdavDsn)
}

export function shouldSyncResolvedQualityToEmby(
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

  const remote = await fetchEmbySongForExternalItemId(itemId, account)
  if (remote) {
    rememberVirtualSong(remote)
    upsertRemoteMapping({
      userId: account?.userId,
      localType: 'track',
      localKey: `${remote.source}:${remote.songmid}`,
      remote: 'emby',
      remoteId: itemId,
      raw: remote,
    })
    return { kind: 'qq-song', songmid: remote.songmid }
  }

  return undefined
}

export function localSongmidForExternalItemId(itemId: string, account?: AccountRecord): string | undefined {
  const mapping = mappingForExternalTrackItemId(itemId, account)
  const songmid = mapping ? songmidFromTrackMapping(mapping) : undefined
  if (songmid) return songmid

  const staleSongmid = staleEmbyTrackAliasSongmid(itemId)
  if (staleSongmid) return staleSongmid

  return directLocalSongmidForExternalItemId(itemId)
}

export function mappingForExternalTrackItemId(itemId: string, account?: AccountRecord): RemoteMappingRecord | undefined {
  const mapping = getRemoteMappingByRemote({ userId: account?.userId, remote: 'emby', remoteId: itemId })
  return mapping?.localType === 'track' ? mapping : undefined
}

export function shouldProxyUnknownExternalEmbyAudio(itemId: string, account?: AccountRecord): boolean {
  if (!itemId || decodeClientVirtualId(itemId)) return false
  if (looksLikeQQSongMid(itemId)) return false
  if (mappingForExternalTrackItemId(itemId, account)) return false
  if (directLocalSongmidForExternalItemId(itemId)) return false
  if (staleEmbyTrackAliasSongmid(itemId)) return false
  return hasUpstreamEmbyConfigured(account)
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

export function deleteStaleTrackMapping(mapping: Pick<RemoteMappingRecord, 'userId' | 'localType' | 'localKey' | 'remote' | 'remoteId' | 'rawJson'>): void {
  rememberStaleEmbyTrackAlias(mapping)
  deleteRemoteMapping({ userId: mapping.userId, localType: mapping.localType, localKey: mapping.localKey, remote: mapping.remote, remoteId: mapping.remoteId })
}

function staleEmbyTrackAliasSongmid(itemId: string): string | undefined {
  const row = db.prepare('SELECT value_json AS valueJson FROM app_settings WHERE key = ?').get(staleEmbyTrackAliasKey(itemId)) as { valueJson?: string } | undefined
  if (!row?.valueJson) return undefined
  try {
    const alias = JSON.parse(row.valueJson) as { source?: string; songmid?: string }
    return alias.source === 'tx' && alias.songmid ? alias.songmid : undefined
  } catch {
    return undefined
  }
}

function rememberStaleEmbyTrackAlias(mapping: Pick<RemoteMappingRecord, 'localKey' | 'remoteId' | 'rawJson'>): void {
  const songmid = songmidFromTrackMapping(mapping)
  if (!songmid) return
  let raw: unknown
  try {
    raw = mapping.rawJson ? JSON.parse(mapping.rawJson) : undefined
  } catch {
    raw = undefined
  }
  db.prepare(`
    INSERT INTO app_settings (key, value_json, updated_at)
    VALUES (@key, @valueJson, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = CURRENT_TIMESTAMP
  `).run({
    key: staleEmbyTrackAliasKey(mapping.remoteId),
    valueJson: JSON.stringify({
      source: 'tx',
      songmid,
      staleRemoteId: mapping.remoteId,
      raw,
    }),
  })
}

function staleEmbyTrackAliasKey(itemId: string): string {
  return `stale-emby-track.${itemId}`
}

async function fetchEmbySongForExternalItemId(itemId: string, account?: AccountRecord): Promise<MusicInfo | undefined> {
  const item = await fetchEmbyJson<{
    Id?: string
    Name?: string
    Album?: string
    AlbumId?: string
    Artists?: string[]
    ArtistItems?: Array<{ Name?: string }>
    RunTimeTicks?: number
    ImageTags?: { Primary?: string }
    ProviderIds?: Record<string, unknown>
    ExternalIds?: unknown[]
    Path?: string
  }>(`/Items/${encodeURIComponent(itemId)}?${new URLSearchParams({
    Fields: 'Album,AlbumId,Artists,ArtistItems,RunTimeTicks,ImageTags,ProviderIds,ExternalIds,Path',
  })}`, {}, { account }).catch(() => undefined)
  if (!item?.Id || !item.Name) return undefined
  const songmid = embyItemSongmid(item)
  if (!songmid) return undefined
  return {
    source: 'tx',
    songmid,
    name: item.Name,
    singer: embyItemArtists(item).join(','),
    albumName: item.Album,
    albumId: item.AlbumId,
    interval: ticksToInterval(item.RunTimeTicks),
    img: item.ImageTags?.Primary ? `/Items/${encodeURIComponent(item.Id)}/Images/Primary` : undefined,
    raw: { embyId: item.Id },
  }
}

function embyItemSongmid(item: { ProviderIds?: Record<string, unknown>; ExternalIds?: unknown[]; Path?: string; Id?: string }): string | undefined {
  const providerIds = item.ProviderIds ?? {}
  for (const key of ['QQMusic', 'QQ', 'TxMusic', 'SongMid', 'songmid']) {
    const value = providerIds[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }

  for (const external of Array.isArray(item.ExternalIds) ? item.ExternalIds : []) {
    if (!external || typeof external !== 'object') continue
    const record = external as Record<string, unknown>
    const name = String(record.Name ?? record.Site ?? record.ProviderName ?? '').toLowerCase()
    const value = typeof record.Value === 'string' ? record.Value.trim() : ''
    if (value && (name.includes('qq') || name.includes('songmid'))) return value
  }

  const pathMatch = item.Path?.match(/(?:^|[?&/_-])(?:songmid|mid)[=_-]([A-Za-z0-9]+)/i)
  return pathMatch?.[1]
}

function embyItemArtists(item: { Artists?: string[]; ArtistItems?: Array<{ Name?: string }> }): string[] {
  const artists = item.Artists?.filter(Boolean) ?? []
  if (artists.length) return artists
  return item.ArtistItems?.map(artist => artist.Name).filter((name): name is string => Boolean(name)) ?? []
}

function ticksToInterval(ticks?: number): string | undefined {
  if (!Number.isFinite(ticks) || !ticks) return undefined
  const totalSeconds = Math.max(0, Math.round(ticks / 10_000_000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function validEmbyTrackMapping(musicInfo: MusicInfo, account?: AccountRecord): string | undefined {
  const mapping = getRemoteMapping({ userId: account?.userId, localType: 'track', localKey: `${musicInfo.source}:${musicInfo.songmid}`, remote: 'emby' })
  if (!mapping?.remoteId) return undefined
  if (!mapping.rawJson) return undefined
  try {
    const raw = JSON.parse(mapping.rawJson) as Partial<MusicInfo>
    if (
      raw.source === musicInfo.source
      && raw.songmid === musicInfo.songmid
      && normalizeText(raw.name ?? '') === normalizeText(musicInfo.name)
    ) {
      return mapping.remoteId
    }
  } catch {
    return undefined
  }
  return undefined
}

export async function resolveEmbyTrackMapping(musicInfo: MusicInfo, account?: AccountRecord): Promise<string | undefined> {
  const mapped = validEmbyTrackMapping(musicInfo, account)
    ?? await searchEmbyAudioByName(musicInfo, { account }).catch(() => undefined)
  if (!mapped) return undefined
  upsertRemoteMapping({
    userId: account?.userId,
    localType: 'track',
    localKey: `${musicInfo.source}:${musicInfo.songmid}`,
    remote: 'emby',
    remoteId: mapped,
    raw: musicInfo,
  })
  return mapped
}

export function hasSyncableEmbyMedia(musicInfo: MusicInfo): boolean {
  return hasEmbySyncableCachedMedia({
    source: musicInfo.source,
    songmid: musicInfo.songmid,
    musicInfo,
  })
}
