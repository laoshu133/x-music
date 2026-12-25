export function withPlayerCors(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS')
  headers.set('Access-Control-Allow-Headers', 'Range,Authorization,Content-Type,X-Emby-Authorization,X-Emby-Token,X-MediaBrowser-Token')
  headers.set('Access-Control-Expose-Headers', 'Content-Length,Content-Range,X-MediaBrowser-Token,X-Emby-Token,x-x-music-source')
  headers.set('Access-Control-Max-Age', '86400')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export function playerCorsPreflight(): Response {
  return withPlayerCors(new Response(null, { status: 204 }))
}
