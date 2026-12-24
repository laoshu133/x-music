import {
  getAccountByEmbyUsername,
  getAccountByEmbyUserId,
  listAccounts,
  markAccountActive,
  markAccountLogin,
  type AccountRecord,
} from '@/lib/db/accounts'
import { QQAuthExpiredError, qqAuthExpiredResponse, requireActiveQQAccount } from '@/lib/qq/auth-state'
import crypto from 'node:crypto'
import { createLocalAccessToken, findAccountByAccessToken, localEmbyUserId } from '../tokens'
import { readClientAccessToken } from '../client-compat'
import { readRequestIp } from '@/lib/request-ip'
import { LOCAL_SERVER_ID, MUSIC_LIBRARY_ID } from './constants'
import { readFirstString, isObject, pathEquals } from './shared'

const authorizedAccountByRequest = new WeakMap<Request, AccountRecord>()

export function localSystemInfo() {
  return {
    LocalAddress: '',
    ServerName: 'XMusic',
    Version: '0.1.0',
    ProductName: 'XMusic Emby Gateway',
    Id: LOCAL_SERVER_ID,
    StartupWizardCompleted: true,
  }
}

export function localSystemConfiguration() {
  return {
    ServerName: 'XMusic',
    UICulture: 'zh-CN',
    MetadataCountryCode: 'CN',
    SortReplaceCharacters: ['.', '+', '%'],
    SortRemoveCharacters: [',', '&', '-', '{', '}', "'"],
    SortRemoveWords: ['the', 'a', 'an'],
    MinResumePct: 5,
    MaxResumePct: 90,
    MinResumeDurationSeconds: 300,
    LibraryMonitorDelay: 60,
    EnableDashboardResponseCaching: true,
    ImageSavingConvention: 'Compatible',
  }
}

export function isDisplayPreferencesRequest(path: string): boolean {
  return /^\/DisplayPreferences\/[^/]+$/i.test(path)
    || /^\/Users\/[^/]+\/DisplayPreferences\/[^/]+$/i.test(path)
}

export function localDisplayPreferences(request: Request, path: string) {
  const url = new URL(request.url)
  const id = decodeURIComponent(path.split('/').pop() ?? 'usersettings')
  return {
    Id: id,
    ViewType: '',
    SortBy: 'SortName',
    IndexBy: '',
    RememberIndexing: false,
    PrimaryImageHeight: 250,
    PrimaryImageWidth: 250,
    CustomPrefs: {},
    ScrollDirection: 'Vertical',
    ShowBackdrop: true,
    RememberSorting: true,
    SortOrder: 'Ascending',
    Client: url.searchParams.get('client') ?? url.searchParams.get('Client') ?? '',
  }
}

export function localLibraryMediaFolders() {
  return {
    Items: [{
      Name: 'XMusic',
      ServerId: LOCAL_SERVER_ID,
      Id: MUSIC_LIBRARY_ID,
      Type: 'CollectionFolder',
      CollectionType: 'music',
      IsFolder: true,
    }],
    TotalRecordCount: 1,
  }
}

export function localItemCounts() {
  return {
    MovieCount: 0,
    SeriesCount: 0,
    EpisodeCount: 0,
    GameCount: 0,
    ArtistCount: 0,
    ProgramCount: 0,
    GameSystemCount: 0,
    TrailerCount: 0,
    SongCount: 0,
    AlbumCount: 0,
    MusicVideoCount: 0,
    BoxSetCount: 0,
    BookCount: 0,
    ItemCount: 0,
  }
}

export function authenticatePlayer(username: string, password: string): AccountRecord | undefined {
  const account = username.trim() && password ? getAccountByEmbyUsername(username.trim()) : undefined
  return account?.status === 'active' && password === account.embyPassword ? account : undefined
}

export async function handleAuthenticateByName(request: Request): Promise<Response> {
  const credentials = await readAuthenticateCredentials(request)
  const account = authenticatePlayer(credentials.username, credentials.password)
  if (!account) {
    return Response.json({ error: 'Invalid username or password' }, { status: 401 })
  }

  try {
    await requireActiveQQAccount(account)
  } catch (error) {
    if (error instanceof QQAuthExpiredError) return qqAuthExpiredResponse(error)
    throw error
  }

  const accessToken = createLocalAccessToken(account)
  markAccountLogin(account.userId, readRequestIp(request))
  return localAuthenticateResponse(account, accessToken)
}

async function readAuthenticateCredentials(request: Request): Promise<{ username: string; password: string }> {
  const body = await readRequestBodyValues(request)
  return {
    username: readFirstString(body, ['Username', 'username', 'UserName', 'Name', 'name']),
    password: readFirstString(body, ['Pw', 'pw', 'Password', 'password']),
  }
}

async function readRequestBodyValues(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries((await request.formData().catch(() => new FormData())).entries())
  }
  if (contentType.includes('multipart/form-data')) {
    return Object.fromEntries((await request.formData().catch(() => new FormData())).entries())
  }
  const parsed = await request.json().catch(() => undefined) as unknown
  return isObject(parsed) ? parsed : {}
}

function localAuthenticateResponse(account: AccountRecord, accessToken: string): Response {
  return Response.json({
    User: {
      Name: account.embyUsername,
      ServerId: LOCAL_SERVER_ID,
      Id: localUserId(account),
      HasPassword: true,
      HasConfiguredPassword: true,
      HasConfiguredEasyPassword: false,
      EnableAutoLogin: false,
      Policy: {
        IsAdministrator: false,
        IsHidden: false,
        IsDisabled: false,
        EnableRemoteControlOfOtherUsers: false,
        EnableSharedDeviceControl: false,
        EnableRemoteAccess: true,
      },
    },
    SessionInfo: {},
    AccessToken: accessToken,
    ServerId: LOCAL_SERVER_ID,
  })
}

export async function authorizeLocalRequest(request: Request): Promise<AccountRecord | undefined> {
  const cached = authorizedAccountByRequest.get(request)
  if (cached) return cached
  const token = readClientAccessToken(request)
  if (!token) return undefined
  const account = findAccountByAccessToken(token)
  if (!account) return undefined
  return authorizePlayerRequest(request, account)
}

export async function authorizePlayerRequest(request: Request, account: AccountRecord) {
  markAccountActive(account.userId)
  const verified = await requireActiveQQAccount(account)
  if (verified) authorizedAccountByRequest.set(request, verified)
  return verified
}

export function authorizedLocalAccount(request: Request): AccountRecord | undefined {
  return authorizedAccountByRequest.get(request)
}

export function accountForUpstreamFallback(request: Request): AccountRecord | undefined {
  const account = authorizedLocalAccount(request)
  if (account) return account
  const token = readClientAccessToken(request)
  if (!token) return undefined
  const matched = findAccountByAccessToken(token)
  if (matched) markAccountActive(matched.userId)
  return matched
}

export function subsonicAccountForRequest(request: Request): AccountRecord | undefined {
  const username = new URL(request.url).searchParams.get('u')?.trim()
  if (!username) return undefined
  const account = getAccountByEmbyUsername(username)
  if (account) markAccountActive(account.userId)
  return account
}

export async function isAuthorizedLocalRequest(request: Request): Promise<boolean> {
  return Boolean(await authorizeLocalRequest(request))
}

export async function accountForSubsonicRequest(request: Request): Promise<AccountRecord | undefined> {
  return await authorizeLocalRequest(request) ?? subsonicAccountForRequest(request)
}

export function unauthorizedResponse(): Response {
  return Response.json({ error: 'Unauthorized' }, { status: 401 })
}

function localUserId(account: AccountRecord): string {
  return localEmbyUserId(account.userId)
}

export function handlePublicUsers(): Response {
  return Response.json(listAccounts().map(localUser))
}

export function handleUserRequest(request: Request, path: string): Response | undefined {
  const requestedUserId = decodeURIComponent(path.split('/')[2] ?? '')
  const account = pathEquals(path, '/Users/Current')
    ? authorizedLocalAccount(request)
    : requestedUserId ? findAccountByLocalOrUpstreamUserId(requestedUserId) : undefined
  if (!account) {
    return Response.json({ error: 'User not found' }, { status: 404 })
  }
  return Response.json(localUser(account))
}

function localUser(account: AccountRecord) {
  return {
    Name: account.embyUsername,
    ServerId: LOCAL_SERVER_ID,
    Id: localUserId(account),
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
  }
}

export function handleUserViewsRequest(path: string): Response {
  const requestedUserId = decodeURIComponent(path.split('/')[2] ?? '')
  const account = findAccountByLocalOrUpstreamUserId(requestedUserId)
  if (!account) {
    return Response.json({ error: 'User not found' }, { status: 404 })
  }

  return Response.json({
    Items: [{
      Name: 'XMusic',
      ServerId: LOCAL_SERVER_ID,
      Id: MUSIC_LIBRARY_ID,
      Type: 'CollectionFolder',
      CollectionType: 'music',
      IsFolder: true,
      UserData: {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: false,
      },
    }],
    TotalRecordCount: 1,
  })
}

export function findAccountByLocalOrUpstreamUserId(userId: string): AccountRecord | undefined {
  return getAccountByEmbyUserId(userId) ?? listAccounts().find(account => localUserId(account) === userId)
}

export function isLocalEmptyCollectionRequest(path: string): boolean {
  return /^\/Users\/[^/]+\/(?:Albums|Artists|AlbumArtists|Genres|FavoriteItems|Items\/Latest|Items\/Resume)$/i.test(path)
    || /^\/Artists\/AlbumArtists$/i.test(path)
    || /^\/(?:Albums|Artists|AlbumArtists|Genres|MusicGenres|Years|Studios|Persons)$/i.test(path)
}

export function qqCookieForRequest(request: Request): string | undefined {
  return authorizedLocalAccount(request)?.qqCookie
    ?? request.headers.get('x-qq-music-cookie')
    ?? undefined
}

export function localLibraryCacheKey(request: Request): string {
  const account = authorizedLocalAccount(request)
  if (account?.userId) return `account:${account.userId}`
  return favoriteCacheKey(qqCookieForRequest(request))
}

export function favoriteCacheKey(cookie?: string): string {
  return crypto.createHash('sha1').update(cookie ?? '').digest('hex')
}
