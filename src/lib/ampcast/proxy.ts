import { createHash, randomBytes } from 'node:crypto'
import { getCurrentAccount } from '@/lib/session'
import { appliedKey, ownerKey, recentKey, serviceKeys } from './storage'
import { getEffectiveSettings } from '@/lib/db/settings'
import { createLocalAccessToken, localEmbyUserId } from '@/lib/emby/tokens'

const excludedUpstreamHeaders = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'authorization',
  'x-emby-authorization',
  'x-emby-token',
  'referer',
  'x-mediabrowser-token',
])

const decodedBodyHeaders = new Set([
  'content-encoding',
  'content-length',
])

const rewriteableContentTypes = [
  'text/html',
  'text/css',
  'application/javascript',
  'text/javascript',
  'application/json',
  'application/manifest+json',
]

const rootAssetPathPatterns = [
  /^\/v\d+(?:\.\d+)*(?:\/|$)/i,
  /^\/assets(?:\/|$)/i,
  /^\/icons(?:\/|$)/i,
  /^\/lib(?:\/|$)/i,
  /^\/manifest(?:\.webmanifest|\.json)?$/i,
  /^\/service-worker(?:-[^/]+)?\.js$/i,
  /^\/sw\.js$/i,
]

const ampcastInstalledVersion = '0.9.31'
const localServerId = 'x-music'
const localMusicLibraryId = 'x-music-music'
const localMusicLibraryTitle = 'XMusic'
const ampcastProxyTimeoutMs = 30000
const defaultHiddenServices = {
  'spotify/charts': true,
  'spotify/featured-playlists': true,
  'spotify/playlists-by-category': true,
  'spotify/new-albums': true,
  airsonic: true,
  ampache: true,
  gonic: true,
  ibroadcast: true,
  jellyfin: true,
  navidrome: true,
  plex: true,
}

type AmpcastAccount = {
  userId: string
  embyUsername: string
}

type PlayerService = 'subsonic' | 'emby'

export async function proxyToAmpcast(request: Request, playerPath: string): Promise<Response> {
  const settings = getEffectiveSettings()
  const incomingUrl = new URL(request.url)
  const upstreamBaseUrl = new URL(settings.player.ampcastUrl)
  const upstreamUrl = new URL(upstreamBaseUrl)
  upstreamUrl.pathname = joinPaths(upstreamBaseUrl.pathname, playerPath)
  upstreamUrl.search = incomingUrl.search
  for (const key of [...upstreamUrl.searchParams.keys()]) {
    if (/^(?:u|p|t|s|api_key|token|x-emby-token)$/i.test(key)) upstreamUrl.searchParams.delete(key)
  }

  const headers = new Headers()
  request.headers.forEach((value, key) => {
    if (!excludedUpstreamHeaders.has(key.toLowerCase())) headers.set(key, value)
  })
  headers.set('host', upstreamUrl.host)

  const method = request.method.toUpperCase()
  const body = method === 'GET' || method === 'HEAD' ? undefined : request.body ?? undefined
  let response: Response
  try {
    response = await fetch(upstreamUrl, {
      method,
      headers,
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(ampcastProxyTimeoutMs),
      duplex: body ? 'half' : undefined,
    } as RequestInit & { duplex?: 'half' })
  } catch (error) {
    return ampcastUnavailableResponse(request, upstreamBaseUrl, error)
  }

  if (isPlayerDocumentRequest(request, playerPath, method) && response.status >= 500) {
    return ampcastUnavailableResponse(request, upstreamBaseUrl, undefined, response.status)
  }

  const responseHeaders = responseHeadersForDecodedBody(response.headers)
  responseHeaders.delete('content-security-policy')
  responseHeaders.delete('content-security-policy-report-only')
  responseHeaders.delete('x-frame-options')
  responseHeaders.delete('set-cookie')

  if (!shouldRewriteBody(response, method)) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  }

  const bodyText = await response.text()
  let rewrittenBody = isAmpcastManifestPath(playerPath)
    ? rewriteAmpcastManifest(bodyText)
    : rewriteRootRelativeUrls(bodyText)
  if (response.headers.get('content-type')?.includes('text/html') && /<head[^>]*>/i.test(rewrittenBody)) {
    const account = await getCurrentAccount({ verifyQQ: false })
    const owner = account?.status === 'active' ? localUserId(account) : ''
    responseHeaders.set('cache-control', 'private, no-store')
    responseHeaders.set('content-security-policy', "frame-ancestors 'self'")
    responseHeaders.delete('etag')
    rewrittenBody = rewrittenBody.replace(/<head[^>]*>/i, head => head + playerGuard(owner))
  }
  return new Response(rewrittenBody, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  })
}

export function playerPathFromEmbyPath(embyPath: string): string | undefined {
  const lowerPath = embyPath.toLowerCase()
  if (lowerPath === '/@player/auto-init' || lowerPath === '/%40player/auto-init') return undefined
  if (lowerPath === '/@player') return '/'
  if (lowerPath.startsWith('/@player/')) return embyPath.slice('/@player'.length)
  if (lowerPath === '/%40player') return '/'
  if (lowerPath.startsWith('/%40player/')) return embyPath.slice('/%40player'.length)
  if (isAmpcastRootAssetPath(embyPath)) return embyPath
  return undefined
}

export function ampcastAutoConnectConfig(account: AmpcastAccount, host: string, service: 'emby'): ReturnType<typeof embyConfig>
export function ampcastAutoConnectConfig(account: AmpcastAccount & { embyPassword: string }, host: string, service?: 'subsonic'): ReturnType<typeof subsonicConfig>
export function ampcastAutoConnectConfig(account: AmpcastAccount & { embyPassword?: string }, host: string, service: PlayerService = 'subsonic') {
  return service === 'emby' ? embyConfig(account, host) : subsonicConfig(account, host, account.embyPassword)
}

function subsonicConfig(account: AmpcastAccount, host: string, password?: string) {
  if (!password) throw new Error('Missing player password')
  const s = randomBytes(16).toString('hex')
  const t = createHash('md5').update(password + s, 'utf8').digest('hex')
  const credentials = new URLSearchParams({ u: account.embyUsername, t, s, v: '1.16.1', c: 'ampcast', f: 'json' })
  return {
    service: 'subsonic' as const, host, userName: account.embyUsername, userId: localUserId(account),
    credentials: credentials.toString(), libraryId: '', libraries: [{ id: '1', title: 'XMusic' }],
  }
}

function embyConfig(account: AmpcastAccount, host: string) {
  return {
    service: 'emby' as const,
    host,
    userName: account.embyUsername,
    userId: localUserId(account),
    token: createLocalAccessToken(account),
    serverId: localServerId,
    libraryId: localMusicLibraryId,
    libraries: [
      { id: localMusicLibraryId, title: localMusicLibraryTitle, type: 'music' },
    ],
  }
}

// Run before ampcast reads its settings. Its Dexie databases otherwise share
// queues, pending mutations, pins and listens across every login on the origin.
function playerGuard(owner: string) {
  return `<script>
    (() => {
      const ownerKey = '${ownerKey}';
      const owner = '${owner}';
      let scope = localStorage.getItem(ownerKey);
      if ((scope || localStorage.getItem('${appliedKey}')) &&
          (!owner || ![owner + '/subsonic', owner + '/emby'].includes(scope))) {
        for (const service of ['subsonic', 'emby']) {
          const prefix = 'ampcast/' + service + '/';
          if (localStorage.getItem(prefix + 'host') !== location.origin) continue;
          for (const key of ${JSON.stringify(serviceKeys)}) localStorage.removeItem(prefix + key);
        }
        localStorage.removeItem('${recentKey}');
        localStorage.removeItem('${appliedKey}');
        localStorage.removeItem(ownerKey);
        scope = null;
      }
      const checkOwner = () => {
        if (localStorage.getItem(ownerKey) !== scope) location.replace('about:blank');
      };
      addEventListener('storage', checkOwner);
      addEventListener('pageshow', checkOwner);
      if (scope && window.indexedDB) {
        for (const method of ['open', 'deleteDatabase']) {
          const original = indexedDB[method].bind(indexedDB);
          indexedDB[method] = (name, ...args) => original(
            name.startsWith('ampcast/') ? 'x-music/' + scope + '/' + name : name, ...args);
        }
      }
    })();
  </script>`
}

export function ampcastAutoInitHtml(config: ReturnType<typeof subsonicConfig> | ReturnType<typeof embyConfig>): string {
  const configJson = escapeScriptJson(JSON.stringify(config))
  const hiddenServicesJson = escapeScriptJson(JSON.stringify({
    ...defaultHiddenServices,
    emby: config.service !== 'emby',
    subsonic: config.service !== 'subsonic',
  }))
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>正在打开播放器 | XMusic</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f8fa;color:#15181d;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    main{width:min(520px,calc(100vw - 40px));text-align:left}
    h1{margin:0 0 12px;font-size:26px}
    p{margin:0;color:#59616d;line-height:1.6}
  </style>
</head>
<body>
  <main>
    <h1>正在打开播放器</h1>
    <p>正在连接 ${config.service === 'emby' ? 'Emby' : 'OpenSubsonic'}，请稍候。</p>
    <a href="/">返回首页</a>
  </main>
  <script>
    (() => {
      const config = ${configJson};
      const hiddenServices = ${hiddenServicesJson};
      const prefix = 'ampcast/' + config.service + '/';
      const currentHost = window.location.origin;
      const scope = config.userId + '/' + config.service;
      try {
        const now = String(Date.now());
        if (localStorage.getItem('${ownerKey}') !== scope) localStorage.removeItem('${recentKey}');
        for (const service of ['subsonic', 'emby']) {
          const previous = 'ampcast/' + service + '/';
          if (previous !== prefix && localStorage.getItem(previous + 'host') !== currentHost) continue;
          for (const key of ${JSON.stringify(serviceKeys)}) localStorage.removeItem(previous + key);
        }
        localStorage.setItem('${ownerKey}', scope);
        localStorage.setItem('${appliedKey}', now);
        localStorage.setItem(prefix + 'host', currentHost);
        localStorage.setItem(prefix + 'userName', config.userName);
        localStorage.setItem(prefix + 'connectedAt', now);
        localStorage.setItem(prefix + 'useManualLogin', 'true');
        localStorage.setItem(prefix + 'libraryId', config.libraryId);
        localStorage.setItem(prefix + 'libraries', JSON.stringify(config.libraries));
        localStorage.setItem('ampcast/installed-version', '${ampcastInstalledVersion}');
        localStorage.setItem('ampcast/services/hidden', JSON.stringify(hiddenServices));
        localStorage.setItem('ampcast/sources/selectedId', config.service);
        if (config.service === 'emby') {
          const deviceId = localStorage.getItem(prefix + 'deviceId') || crypto.getRandomValues(new Uint32Array(4)).join('-');
          localStorage.setItem(prefix + 'deviceId', deviceId);
          localStorage.setItem(prefix + 'serverId', config.serverId);
          localStorage.setItem(prefix + 'userId', config.userId);
          localStorage.setItem(prefix + 'isLocal', 'true');
          localStorage.setItem(prefix + 'token', config.token);
        } else {
          localStorage.setItem(prefix + 'credentials', config.credentials);
        }
        window.location.replace('/@player');
      } catch {
        document.querySelector('p').textContent = '无法保存连接信息。请允许本站使用本地存储后重试。';
      }
    })();
  </script>
</body>
</html>`
}

function localUserId(account: AmpcastAccount): string {
  return localEmbyUserId(account.userId)
}

function shouldRewriteBody(response: Response, method: string): boolean {
  if (method === 'HEAD') return false
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  return rewriteableContentTypes.some(type => contentType.includes(type))
}

function responseHeadersForDecodedBody(headers: Headers): Headers {
  const result = new Headers(headers)
  for (const header of decodedBodyHeaders) {
    result.delete(header)
  }
  return result
}

function rewriteRootRelativeUrls(value: string): string {
  return value
    .replace(/\b(href|src|action)=(["'])\/(?!\/|@player\/)/gi, '$1=$2/@player/')
    .replace(/url\((["']?)\/(?!\/|@player\/)/gi, 'url($1/@player/')
    .replace(/(["'`])\/(?!\/|@player\/)(v\d+(?:\.\d+)*(?:\/[^"'`]*)?|assets\/[^"'`]*|icons\/[^"'`]*|lib\/[^"'`]*|manifest(?:\.webmanifest|\.json)?|service-worker(?:-[^"'`/]*)?\.js|sw\.js)/gi, '$1/@player/$2')
}

function rewriteAmpcastManifest(value: string): string {
  try {
    const manifest = JSON.parse(value) as Record<string, unknown>
    // Preserve the implicit identity of Ampcast's previous start_url so existing installs can update in place.
    manifest.id = '/'
    manifest.start_url = '/@player/auto-init'
    manifest.scope = '/@player'
    rewriteManifestImageSources(manifest.icons)
    rewriteManifestImageSources(manifest.screenshots)
    if (Array.isArray(manifest.shortcuts)) {
      for (const shortcut of manifest.shortcuts) {
        if (!shortcut || typeof shortcut !== 'object') continue
        const item = shortcut as Record<string, unknown>
        if (typeof item.url === 'string') item.url = playerScopedUrl(item.url)
        rewriteManifestImageSources(item.icons)
      }
    }
    const shareTarget = manifest.share_target
    if (shareTarget && typeof shareTarget === 'object') {
      const target = shareTarget as Record<string, unknown>
      if (typeof target.action === 'string') target.action = playerScopedUrl(target.action)
    }
    return JSON.stringify(manifest)
  } catch {
    return rewriteRootRelativeUrls(value)
  }
}

function rewriteManifestImageSources(value: unknown): void {
  if (!Array.isArray(value)) return
  for (const image of value) {
    if (!image || typeof image !== 'object') continue
    const item = image as Record<string, unknown>
    if (typeof item.src === 'string') item.src = playerScopedUrl(item.src)
  }
}

function playerScopedUrl(value: string): string {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|data:|blob:)/i.test(value)) return value
  if (value.startsWith('/@player/')) return value
  return `/@player/${value.replace(/^\.\//, '').replace(/^\//, '')}`
}

function isAmpcastManifestPath(pathname: string): boolean {
  return /^\/manifest(?:\.webmanifest|\.json)?$/i.test(pathname)
}

function isAmpcastRootAssetPath(pathname: string): boolean {
  return rootAssetPathPatterns.some(pattern => pattern.test(pathname))
}

function isPlayerDocumentRequest(request: Request, playerPath: string, method: string): boolean {
  if (method !== 'GET') return false
  if (playerPath !== '/' && playerPath !== '') return false
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  const mode = request.headers.get('sec-fetch-mode')?.toLowerCase()
  return !accept || accept.includes('text/html') || mode === 'navigate'
}

function ampcastUnavailableResponse(request: Request, upstreamBaseUrl: URL, error?: unknown, upstreamStatus?: number): Response {
  const status = 502
  if (!isBrowserDocumentRequest(request)) {
    return new Response('Ampcast upstream is unavailable', {
      status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  const detail = upstreamStatus
    ? `上游返回了 ${upstreamStatus} 状态。`
    : error instanceof Error && error.name === 'TimeoutError'
      ? '连接上游超时。'
      : '无法连接到上游服务。'

  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>播放器暂时不可用 | XMusic</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f8fa;color:#15181d;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    main{width:min(620px,calc(100vw - 40px));text-align:left}
    h1{margin:0 0 12px;font-size:28px}
    p{margin:0 0 18px;color:#59616d;line-height:1.6}
    code{padding:2px 6px;border-radius:6px;background:#eceff3;word-break:break-all}
    a{color:#0f62fe;text-decoration:none;font-weight:600}
  </style>
</head>
<body>
  <main>
    <h1>播放器暂时不可用</h1>
    <p>${escapeHtml(detail)}请检查上游 ampcast 服务状态。</p>
    <p>当前上游：<code>${escapeHtml(upstreamBaseUrl.toString())}</code></p>
    <a href="/">返回 XMusic 首页</a>
  </main>
</body>
</html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function isBrowserDocumentRequest(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  const mode = request.headers.get('sec-fetch-mode')?.toLowerCase()
  return accept.includes('text/html') || mode === 'navigate'
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeScriptJson(value: string): string {
  return value
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function joinPaths(basePath: string, childPath: string): string {
  const base = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
  const child = childPath.startsWith('/') ? childPath : `/${childPath}`
  return `${base}${child}` || '/'
}
