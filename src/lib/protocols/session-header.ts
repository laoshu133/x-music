// Also accepted on Narjo metadata requests under /rest.
export function readEmbyAccessToken(request: Request): string | undefined {
  const url = new URL(request.url)
  return request.headers.get('X-Emby-Token')
    ?? request.headers.get('X-MediaBrowser-Token')
    ?? tokenFromAuthorizationHeader(request.headers.get('X-Emby-Authorization'))
    ?? tokenFromAuthorizationHeader(request.headers.get('Authorization'))
    ?? url.searchParams.get('api_key')
    ?? url.searchParams.get('ApiKey')
    ?? url.searchParams.get('X-Emby-Token')
    ?? url.searchParams.get('X-MediaBrowser-Token')
    ?? url.searchParams.get('Token')
    ?? url.searchParams.get('token')
    ?? undefined
}

function tokenFromAuthorizationHeader(value: string | null): string | undefined {
  if (!value) return undefined
  return value.match(/\bToken="([^"]+)"/i)?.[1] ?? value.match(/\bToken=([^,\s]+)/i)?.[1]
}
