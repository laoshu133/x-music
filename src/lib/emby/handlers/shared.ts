import { MUSIC_LIBRARY_ID } from './constants'
export * from '@/lib/core/shared'

export function emptyItemsResponse(): Response {
  return Response.json({ Items: [], TotalRecordCount: 0 })
}

export function isMusicLibraryId(value: string): boolean {
  return value === MUSIC_LIBRARY_ID
}

export function pathEquals(path: string, expected: string): boolean {
  return path.toLowerCase() === expected.toLowerCase()
}
