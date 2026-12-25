import { dispatchEmbyRequest } from '@/lib/emby/dispatch'
import { isReservedManagementPath } from './paths'
import { handleSubsonic } from '@/lib/subsonic'
import { playerCorsPreflight } from '@/lib/core/cors'

export interface ProtocolAdapter {
  readonly id: string
  matches(path: string): boolean
  handle(request: Request, path: string): Promise<Response>
}

// Specific namespaces precede the Emby root. A matched adapter owns its errors.
export const playerProtocols: readonly ProtocolAdapter[] = [
  { id: 'subsonic', matches: path => /^\/rest(?:\/|$)/i.test(path), handle: handleSubsonic },
  { id: 'emby', matches: path => path.startsWith('/'), handle: dispatchEmbyRequest },
]

export function resolveProtocol(path: string, adapters = playerProtocols) {
  if (isReservedManagementPath(path)) return undefined
  return adapters.find(adapter => adapter.matches(path))
}

export async function dispatchPlayerRequest(request: Request, path = new URL(request.url).pathname): Promise<Response> {
  const adapter = resolveProtocol(path)
  if (!adapter) return Response.json({ error: 'Unknown player route' }, { status: 404 })
  if (request.method === 'OPTIONS') return playerCorsPreflight()
  return adapter.handle(request, path)
}
