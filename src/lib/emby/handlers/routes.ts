import { markRequestSource } from '@/lib/request-log'
import type { AccountRecord } from '@/lib/db/accounts'
import { hasUpstreamEmbyConfigured } from '../auth'
import { QQAuthExpiredError, qqAuthExpiredResponse } from '@/lib/qq/auth-state'
import {
  extractFavoriteItemId,
  isAudioRequest,
  isFavoriteItemMutation,
  isImageRequest,
  isItemRequest,
  isItemsDeleteRequest,
  isItemsRequest,
  isLyricsRequest,
  isPlaybackInfoRequest,
  isPlaybackReportRequest,
  isPlaylistItemsMutation,
  isPlaylistItemsRequest,
  isSimilarItemsRequest,
  isSubsonicGetSongRequest,
  isSubsonicLyricsRequest,
  isSubtitleStreamRequest,
  isUserRequest,
  isUserViewsRequest,
} from '../local-route-patterns'
import { pathEquals } from './shared'
import { handleFavoriteItemMutationRequest, favoriteItemMutationState } from './favorites'
import { handlePlaylistItemsRequest } from './playlists'
import {
  localSystemInfo,
  localSystemConfiguration,
  isDisplayPreferencesRequest,
  localDisplayPreferences,
  localLibraryMediaFolders,
  localItemCounts,
  handleAuthenticateByName,
  authorizeLocalRequest,
  unauthorizedResponse,
  handlePublicUsers,
  handleUserRequest,
  handleUserViewsRequest,
  isLocalEmptyCollectionRequest,
} from './auth'
import { handleItemsDeleteRequest, handlePlaylistItemsMutationRequest } from './mutations'
import { handleImageRequest } from './images'
import { handleItemsRequest, handleCollectionRequest, handleItemRequest, handleSimilarItemsRequest } from './library'
import { handlePlaybackReportRequest, handlePlaybackInfoRequest, handleAudioRequest } from './playback'
import { handleLyricsRequest, handleSubsonicGetSongRequest, handleSubsonicLyricsRequest, handleSubtitleStreamRequest } from './lyrics'

type LocalRouteContext = {
  request: Request
  embyPath: string
  account?: AccountRecord
}

type LocalRoute = {
  name: string
  authorize?: boolean
  match: (context: LocalRouteContext) => boolean
  handle: (context: LocalRouteContext) => Response | Promise<Response | undefined> | undefined
}

type MatchedLocalRoute = {
  route: LocalRoute
  context: LocalRouteContext
}

const LOCAL_ROUTES: LocalRoute[] = [
  {
    name: 'public-system-info',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/System/Info/Public'),
    handle: () => Response.json(localSystemInfo()),
  },
  {
    name: 'system-info',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/System/Info'),
    handle: () => Response.json(localSystemInfo()),
  },
  {
    name: 'authenticate-by-name',
    match: ({ request, embyPath }) => request.method === 'POST' && pathEquals(embyPath, '/Users/AuthenticateByName'),
    handle: ({ request }) => handleAuthenticateByName(request),
  },
  {
    name: 'public-users',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Users/Public'),
    handle: () => handlePublicUsers(),
  },
  {
    name: 'system-endpoint',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/System/Endpoint'),
    handle: () => Response.json({ IsLocal: true, IsInNetwork: true }),
  },
  {
    name: 'system-configuration',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/System/Configuration'),
    handle: () => Response.json(localSystemConfiguration()),
  },
  {
    name: 'system-ping',
    match: ({ request, embyPath }) => (request.method === 'GET' || request.method === 'POST') && pathEquals(embyPath, '/System/Ping'),
    handle: () => new Response('XMusic', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    }),
  },
  {
    name: 'branding-configuration',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Branding/Configuration'),
    handle: () => Response.json({
      LoginDisclaimer: '',
      CustomCss: '',
      SplashscreenEnabled: false,
    }),
  },
  {
    name: 'branding-css',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Branding/Css'),
    handle: () => new Response('', {
      headers: { 'content-type': 'text/css; charset=utf-8' },
    }),
  },
  {
    name: 'sessions-capabilities',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'POST' && (
      pathEquals(embyPath, '/Sessions/Capabilities') || pathEquals(embyPath, '/Sessions/Capabilities/Full')
    ),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : new Response(null, { status: 204 }),
  },
  {
    name: 'sessions-logout',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'POST' && pathEquals(embyPath, '/Sessions/Logout'),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : new Response(null, { status: 204 }),
  },
  {
    name: 'sessions',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Sessions'),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : Response.json([]),
  },
  {
    name: 'display-preferences',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isDisplayPreferencesRequest(embyPath),
    handle: ({ request, embyPath, account }) => hasUpstreamEmbyConfigured(account) ? undefined : Response.json(localDisplayPreferences(request, embyPath)),
  },
  {
    name: 'display-preferences-write',
    authorize: true,
    match: ({ request, embyPath }) => (request.method === 'POST' || request.method === 'PUT') && isDisplayPreferencesRequest(embyPath),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : new Response(null, { status: 204 }),
  },
  {
    name: 'library-media-folders',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Library/MediaFolders'),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : Response.json(localLibraryMediaFolders()),
  },
  {
    name: 'items-counts',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/Items/Counts'),
    handle: ({ account }) => hasUpstreamEmbyConfigured(account) ? undefined : Response.json(localItemCounts()),
  },
  {
    name: 'delete-items',
    authorize: true,
    match: ({ request, embyPath }) => isItemsDeleteRequest(request.method, embyPath),
    handle: ({ request, embyPath }) => handleItemsDeleteRequest(request, embyPath),
  },
  {
    name: 'favorite-item-mutation',
    authorize: true,
    match: ({ request, embyPath }) => isFavoriteItemMutation(request.method, embyPath),
    handle: ({ request, embyPath }) => handleFavoriteItemMutationRequest(
      request,
      embyPath,
      extractFavoriteItemId(embyPath)!,
      favoriteItemMutationState(request, embyPath),
    ),
  },
  {
    name: 'user',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isUserRequest(embyPath),
    handle: ({ request, embyPath }) => handleUserRequest(request, embyPath),
  },
  {
    name: 'user-views',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isUserViewsRequest(embyPath),
    handle: ({ embyPath }) => handleUserViewsRequest(embyPath),
  },
  {
    name: 'health',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/x-music/health'),
    handle: () => Response.json({ ok: true, service: 'x-music-emby-gateway' }),
  },
  {
    name: 'narjo-no-lyrics-probe',
    match: ({ request, embyPath }) => request.method === 'GET' && pathEquals(embyPath, '/emby-no-lyrics-api'),
    handle: () => markRequestSource(new Response(null, { status: 204 }), 'local'),
  },
  {
    name: 'playback-report',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'POST' && isPlaybackReportRequest(embyPath),
    handle: ({ request, embyPath }) => handlePlaybackReportRequest(request, embyPath),
  },
  {
    name: 'local-empty-collection',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isLocalEmptyCollectionRequest(embyPath),
    handle: ({ request, embyPath }) => handleCollectionRequest(request, embyPath),
  },
  {
    name: 'image',
    match: ({ request, embyPath }) => request.method === 'GET' && isImageRequest(embyPath),
    handle: ({ request, embyPath }) => handleImageRequest(request, embyPath),
  },
  {
    name: 'subtitle-stream',
    authorize: true,
    match: ({ request, embyPath }) => (request.method === 'GET' || request.method === 'HEAD') && isSubtitleStreamRequest(embyPath),
    handle: ({ request, embyPath }) => handleSubtitleStreamRequest(request, embyPath),
  },
  {
    name: 'item',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isItemRequest(embyPath),
    handle: ({ request, embyPath }) => handleItemRequest(request, embyPath),
  },
  {
    name: 'playback-info',
    authorize: true,
    match: ({ request, embyPath }) => (request.method === 'GET' || request.method === 'POST') && isPlaybackInfoRequest(embyPath),
    handle: ({ request, embyPath, account }) => handlePlaybackInfoRequest(request, embyPath, account),
  },
  {
    name: 'similar-items',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isSimilarItemsRequest(embyPath),
    handle: ({ request, embyPath }) => handleSimilarItemsRequest(request, embyPath),
  },
  {
    name: 'lyrics',
    match: ({ request, embyPath }) => request.method === 'GET' && isLyricsRequest(embyPath),
    handle: ({ request, embyPath }) => handleLyricsRequest(request, embyPath),
  },
  {
    name: 'subsonic-get-song',
    match: ({ request, embyPath }) => request.method === 'GET' && isSubsonicGetSongRequest(embyPath),
    handle: ({ request }) => handleSubsonicGetSongRequest(request),
  },
  {
    name: 'subsonic-lyrics',
    match: ({ request, embyPath }) => request.method === 'GET' && isSubsonicLyricsRequest(embyPath),
    handle: ({ request }) => handleSubsonicLyricsRequest(request),
  },
  {
    name: 'items',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isItemsRequest(embyPath),
    handle: ({ request, embyPath }) => handleItemsRequest(request, embyPath),
  },
  {
    name: 'playlist-items',
    authorize: true,
    match: ({ request, embyPath }) => request.method === 'GET' && isPlaylistItemsRequest(embyPath),
    handle: ({ request, embyPath }) => handlePlaylistItemsRequest(request, embyPath),
  },
  {
    name: 'playlist-items-mutation',
    authorize: true,
    match: ({ request, embyPath }) => isPlaylistItemsMutation(request.method, embyPath),
    handle: ({ request, embyPath }) => handlePlaylistItemsMutationRequest(request, embyPath),
  },
  {
    name: 'audio',
    authorize: true,
    match: ({ request, embyPath }) => (request.method === 'GET' || request.method === 'HEAD') && isAudioRequest(embyPath),
    handle: ({ request, embyPath }) => handleAudioRequest(request, embyPath),
  },
]

export async function handleLocalEmbyRequest(request: Request, embyPath: string): Promise<Response | undefined> {
  let matched = matchLocalRoute({ request, embyPath })
  if (matched?.route.authorize) {
    const account = await authorizeLocalRequest(request).catch((error: unknown) => {
      if (error instanceof QQAuthExpiredError) return error
      throw error
    })
    if (account instanceof QQAuthExpiredError) return qqAuthExpiredResponse(account)
    if (!account) return unauthorizedResponse()
    matched = matchLocalRoute({ request, embyPath, account })
  }
  if (!matched) return undefined
  const { route, context } = matched
  return route.handle(context)
}

function matchLocalRoute(context: LocalRouteContext): MatchedLocalRoute | undefined {
  const route = LOCAL_ROUTES.find(candidate => candidate.match(context))
  return route ? { route, context } : undefined
}
