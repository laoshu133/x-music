
export interface ApiState<T> {
  loading: boolean
  error: string
  data: T | null
}

export const emptyState = <T,>(): ApiState<T> => ({ loading: false, error: '', data: null })

export interface AccountState {
  loggedIn: boolean
  user?: { id: string; username: string; role: 'admin' | 'user'; status: 'active' | 'disabled' }
  username?: string
  qq?: {
    authorized: boolean
    status: 'missing' | 'active' | 'expired'
    uin?: string
    nickname?: string
    hasEncryptedUin?: boolean
    hasQQMusicKey?: boolean
    accessTokenExpiresAt?: string
    musickeyCreatedAt?: string
    error?: string
  }
  systemError?: boolean
  isAdmin?: boolean
  actionable?: string
  emby?: {
    username?: string
    hasPassword?: boolean
    generatedPassword?: string
    userId?: string
    hasAccessToken?: boolean
  }
}

export interface AccountRefreshResult {
  refreshed: boolean
  changed: boolean
  keyRefreshed?: boolean
  tokenRefreshed?: boolean
  refreshedAt: string
  hasQQMusicKey: boolean
  accessTokenExpiresAt?: string
  account?: AccountState
}

export interface LoginQrState {
  img: string
  attemptId: string
}

export type LoginQrPhase = 'idle' | 'active' | 'checking' | 'scanned' | 'retrying' | 'expired' | 'error'

export interface UserAvatarResult {
  source: 'tx'
  avatarUrl: string
  size: number
}

export interface AdminConfig {
  lx: { sourceScriptUrl?: string }
  gateway: {
    accountMode?: string
  }
  player: {
    ampcastUrl: string
  }
  qq: { enabled: boolean; syncFavorites: boolean; syncPlaylists: boolean; syncPlayHistory: boolean }
}

export interface HealthStatus {
  ok: boolean
  checkedAt: string
  account: {
    loggedIn: boolean
    qqUin?: string
    qqNickname?: string
    qqAuthState: 'active' | 'expired' | 'missing'
    qqAuthCheckedAt?: string
    qqAuthError?: string
    embyGatewayUsername?: string
    embyConfigured: boolean
    embyDsnConfigured?: boolean
    webdavConfigured: boolean
    proxyTimeoutMs?: number
  }
  database: { ok: boolean; tracks?: number; trackFiles?: number; playEvents?: number; error?: string }
  cache: Record<string, { path: string; exists: boolean; writable: boolean; isDirectory: boolean; entries: number; error?: string }>
  jobs: { byStatus: Record<string, number>; byType?: Record<string, Record<string, number>>; total: number; queued: number; running: number; completed: number; failed: number }
  favorites: { favoriteCount: number; pendingCount: number; failedCount: number }
  resourceCache: { total: number; totalBytes: number; byType: Record<string, { count: number; bytes: number }> }
  audioCache: {
    total: number
    totalBytes: number
    byQuality: Record<string, { total: number; bytes: number; byStatus: Record<string, number> }>
    byStatus: Record<string, number>
    lyrics: number
    covers: number
    ready: number
    tagging: number
    cachedRaw: number
    failed: number
    missing: number
  }
  sync: {
    jobs: Record<string, { total: number; queued: number; running: number; completed: number; failed: number }>
    recentFailures: Array<{ id: number; type: string; error: string; updatedAt: string }>
    webdav: { uploaded: number; skippedExisting: number }
  }
  config: { missing: string[]; lxMusicSourceScript: boolean }
  permissions?: { isAdmin: boolean }
}

export interface FavoriteStatusSummary {
  qqTotal: number
  embyTotal: number
}

export interface FavoriteStatusSyncResult extends FavoriteStatusSummary {
  changed: number
  skipped: number
  failed: number
  sync: {
    attempted: number
    synced: number
    failed: number
    skipped: number
    beforeEmbyTotal: number
    afterEmbyTotal: number
    errors: Array<{ songmid: string; error: string }>
  }
}

export interface JobsResult {
  summary: HealthStatus['jobs']
  items: JobItem[]
}

export interface UsersResult {
  items: UserItem[]
}

export interface UserItem {
  userId: string
  username: string
  role: 'admin' | 'user'
  status: 'active' | 'disabled'
  qqUin?: string
  qqNickname?: string
  embyUsername: string
  embyUserId?: string
  isAdmin: boolean
  playCount: number
  favoriteCount: number
  createdAt: string
  updatedAt: string
  lastLoginAt?: string
  lastLoginIp?: string
  lastActiveAt?: string
}

export interface UserTrackItem {
  source: string
  songmid: string
  name: string
  singer: string
  albumName?: string
  quality?: string
  playedAt?: string
  favoriteUpdatedAt?: string
  syncState?: string
}

interface UserDetail {
  account: UserItem & {
    encryptedUin?: string
    hasQQMusicKey: boolean
    hasEmbyPassword: boolean
    hasEmbyAccessToken: boolean
    embyDsn?: string
    sourceWebdavDsn?: string
  }
  qq: {
    authorized: boolean
    status: 'missing' | 'active' | 'expired'
    source?: string
    uin?: string
    hasEncryptedUin?: boolean
    hasQQMusicKey?: boolean
  }
  favorites: {
    source: 'qq' | 'local'
    total: number
    items: UserTrackItem[]
    page?: number
    limit?: number
    error?: string
  }
  recentPlays: UserTrackItem[]
}

export type UserProfile = Pick<UserDetail, 'account' | 'qq'>

export type UserFavorites = UserDetail['favorites']

export type UserPlays = { page: number; limit: number; total: number; items: UserTrackItem[] }

export interface JobItem {
  id: number
  type: string
  status: string
  attempts: number
  error: string | null
  payload: unknown
  createdAt: string
  updatedAt: string
}

export interface ConfigDraft {
  qqEnabled: boolean
  qqSyncFavorites: boolean
  qqSyncPlaylists: boolean
  qqSyncPlayHistory: boolean
}

export interface AccountEmbyConfig {
  username: string
  password: string
  hasPassword: boolean
  dsn?: string
  maskedDsn?: string
  sourceWebdavDsn?: string
  hasSourceWebdavDsn?: boolean
  proxyTimeoutMs: number
  syncRecommended?: boolean
}

export interface IncrementalEmbySyncResult {
  favorites: {
    attempted: number
    synced: number
    failed: number
    skipped: number
  }
  playlists: {
    attempted: number
    synced: number
    failed: number
    skipped: number
  }
}

export interface ConnectionInfo {
  server: string
  username: string
  password: string
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly actionable?: string,
    readonly payload?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export const fetchJson = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => undefined) as unknown
  if (!response.ok) {
    const record = body && typeof body === 'object' ? body as Record<string, unknown> : undefined
    const message = record && 'error' in record
      ? String((body as { error: unknown }).error)
      : `Request failed: ${response.status}`
    throw new ApiError(
      message,
      response.status,
      typeof record?.code === 'string' ? record.code : undefined,
      typeof record?.actionable === 'string' ? record.actionable : undefined,
      record?.payload,
    )
  }
  return body as T
}
