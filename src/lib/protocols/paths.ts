const reservedPrefixes = ['/@player', '/%40player', '/api', '/_next', '/public', '/x-music']

export function isReservedManagementPath(pathname: string): boolean {
  const lower = pathname.toLowerCase()
  return lower === '/favicon.ico' || reservedPrefixes.some(prefix => lower === prefix || lower.startsWith(`${prefix}/`))
}
