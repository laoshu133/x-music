import { parse, type Expression, type ObjectExpression } from 'acorn'

interface SourceScriptConfig {
  apiUrl: string
  headers: Record<string, string>
  qualities?: ReadonlyMap<string, ReadonlySet<string>>
  rawScript?: string
}

interface SourceScriptSettings {
  apiUrl?: string
  apiKey?: string
  userAgent?: string
  qualities?: SourceScriptConfig['qualities']
  rawScript?: string
}

const maxScriptBytes = 512_000
const scriptCacheMs = 5 * 60 * 1000
let cachedScript: { url: string; expiresAt: number; settings: Promise<SourceScriptSettings | undefined> } | undefined
const needleUserAgent = 'Needle/3.2.0 (Node.js ' + process.version + '; ' + process.platform + ' ' + process.arch + ')'

export function isLxScriptUrl(setting: string): boolean {
  const configured = httpUrl(setting)
  return Boolean(configured && /(?:\/script\/lxmusic\/?|\.js)$/i.test(configured.pathname))
}

export async function readLxSourceConfig(setting: string): Promise<SourceScriptConfig | undefined> {
  const configured = httpUrl(setting)
  if (!configured) return undefined

  const configuredKey = configured.searchParams.get('key') ?? configured.searchParams.get('apiKey')
  const isScript = /(?:\/script\/lxmusic\/?|\.js)$/i.test(configured.pathname)
  const script = isScript ? await loadSourceScript(configured) : undefined
  const endpoint = script?.apiUrl ? httpUrl(script.apiUrl, configured) : new URL(configured)
  if (!endpoint) return undefined

  const apiKey = (endpoint.origin === configured.origin ? configuredKey : undefined) || script?.apiKey
  if (!apiKey) return undefined

  const path = endpoint.pathname.replace(/\/+$/, '')
  endpoint.pathname = !path || path === '/script/lxmusic' || (isScript && !script?.apiUrl && /\.js$/i.test(path))
    ? '/music/url'
    : path.endsWith('/music/url') ? path : path + '/music/url'
  endpoint.search = ''
  endpoint.hash = ''
  return {
    apiUrl: endpoint.href,
    qualities: script?.qualities,
    rawScript: script?.rawScript,
    headers: {
      accept: '*/*',
      'content-type': 'application/json',
      'user-agent': script?.userAgent || needleUserAgent,
      'x-api-key': apiKey,
    },
  }
}

function loadSourceScript(url: URL): Promise<SourceScriptSettings | undefined> {
  if (cachedScript?.url === url.href && cachedScript.expiresAt > Date.now()) return cachedScript.settings
  const settings = fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  }).then(readScriptSettings).catch(() => undefined)
  const entry = { url: url.href, expiresAt: Date.now() + scriptCacheMs, settings }
  cachedScript = entry
  void settings.then(value => {
    if (!value && cachedScript === entry) entry.expiresAt = Date.now() + 30_000
  })
  return settings
}

async function readScriptSettings(response: Response): Promise<SourceScriptSettings | undefined> {
  if (!response.ok || !response.body) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let script = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > maxScriptBytes) {
      await reader.cancel()
      return undefined
    }
    script += decoder.decode(value, { stream: true })
  }
  script += decoder.decode()

  const settings: SourceScriptSettings = { rawScript: script }
  const program = parse(script, { ecmaVersion: 'latest', sourceType: 'script' })
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const { id, init } of statement.declarations) {
      if (id.type !== 'Identifier' || !init) continue
      if (id.name === 'API_URL') settings.apiUrl = stringLiteral(init)
      if (id.name === 'API_KEY') settings.apiKey = stringLiteral(init)
      if (id.name === 'USER_AGENT') settings.userAgent = stringLiteral(init)
      if (id.name === 'MUSIC_QUALITY' && init.type === 'ObjectExpression') settings.qualities = readQualities(init)
    }
  }
  return settings
}

function stringLiteral(node: Expression): string | undefined {
  return node.type === 'Literal' && typeof node.value === 'string' && /^[\x20-\x7e]+$/.test(node.value)
    ? node.value : undefined
}

function readQualities(node: ObjectExpression): SourceScriptConfig['qualities'] {
  const qualities = new Map<string, Set<string>>()
  for (const property of node.properties) {
    if (property.type !== 'Property' || property.computed || property.value.type !== 'ArrayExpression') continue
    const source = property.key.type === 'Identifier' ? property.key.name : stringLiteral(property.key)
    if (!source) continue
    const values = property.value.elements.flatMap(element => {
      const value = element && element.type !== 'SpreadElement' ? stringLiteral(element) : undefined
      return value ? [value] : []
    })
    if (values.length) qualities.set(source, new Set(values))
  }
  return qualities.size ? qualities : undefined
}

function httpUrl(value: string, base?: URL): URL | undefined {
  try {
    const url = new URL(value, base)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url
  } catch {
    return undefined
  }
}
