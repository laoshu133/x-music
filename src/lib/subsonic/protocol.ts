import { createHash, timingSafeEqual } from 'node:crypto'
import { getAccountByPlayerUsername } from '@/lib/db/accounts'
import { authenticatePlayer, authorizePlayerRequest, authorizePlayerSession } from '@/lib/core/auth'
import { readEmbyAccessToken } from '@/lib/protocols/session-header'

export class ProtocolError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

export async function authenticate(request: Request, params: URLSearchParams) {
  const user = params.get('u')?.trim() ?? ''
  const token = params.get('t')
  const salt = params.get('s')
  let password = params.get('p')
  if (token !== null || salt !== null) {
    if (!user || !salt || !token || !/^[a-f0-9]{32}$/i.test(token)) return
    const account = getAccountByPlayerUsername(user)
    if (account?.status !== 'active' || !account.embyPassword) return
    // Subsonic 1.13+ wire format. No hashes or salts are persisted.
    const expected = createHash('md5').update(account.embyPassword + salt, 'utf8').digest()
    if (timingSafeEqual(expected, Buffer.from(token, 'hex'))) return authorizePlayerRequest(request, account)
    return
  }
  if (password !== null) {
    if (password.startsWith('enc:')) {
      const hex = password.slice(4)
      if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return
      password = Buffer.from(hex, 'hex').toString('utf8')
    }
    const account = authenticatePlayer(user, password)
    if (account) return authorizePlayerRequest(request, account)
    return
  }
  // Narjo sends an Emby session header on its Subsonic metadata requests.
  if (request.headers.has('x-emby-authorization') || request.headers.has('x-emby-token')) {
    const account = await authorizePlayerSession(request, readEmbyAccessToken(request))
    if (account?.status === 'active' && (!user || account.embyUsername.toLowerCase() === user.toLowerCase())) return account
  }
}

const escapeXml = (value: unknown) => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;')

function xmlNode(key: string, value: unknown): string {
  if (Array.isArray(value)) return value.map(item => xmlNode(key, item)).join('')
  if (value == null) return ''
  if (typeof value !== 'object') return `<${key}>${escapeXml(value)}</${key}>`
  let attributes = ''
  let body = ''
  for (const [name, child] of Object.entries(value)) {
    if (child == null) continue
    if (name === 'value') body += escapeXml(child)
    else if (typeof child === 'object') body += xmlNode(name, child)
    else attributes += ` ${name}="${escapeXml(child)}"`
  }
  return `<${key}${attributes}>${body}</${key}>`
}

export function envelope(params: URLSearchParams, payload: Record<string, unknown>) {
  const result = {
    status: payload.error ? 'failed' : 'ok', version: '1.16.1', type: 'XMusic',
    serverVersion: '1.0.0', openSubsonic: true, ...payload,
  }
  if (params.get('f')?.toLowerCase() === 'json') return Response.json({ 'subsonic-response': result })
  const xml = xmlNode('subsonic-response', { xmlns: 'http://subsonic.org/restapi', ...result })
  return new Response('<?xml version="1.0" encoding="UTF-8"?>' + xml, {
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  })
}

export function integer(params: URLSearchParams, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const raw = params.get(name)
  return raw && /^\d+$/.test(raw) ? Math.min(Number(raw), max) : fallback
}
