export { isReservedManagementPath } from '@/lib/protocols/paths'

export function normalizeEmbyPath(path: string[]): string {
  const pathname = `/${path.map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/')}`
  return stripOptionalEmbyPrefix(pathname)
}

export function stripOptionalEmbyPrefix(pathname: string): string {
  if (pathname === '/emby') return '/'
  if (pathname.toLowerCase().startsWith('/emby/')) return pathname.slice('/emby'.length)
  return pathname
}
