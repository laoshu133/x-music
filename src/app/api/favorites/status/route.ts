import { readFavorites } from '@/lib/core/favorites'
import { getCurrentAccount } from '@/lib/session'
import { qqMusicErrorResponse } from '@/lib/qq/http'

export async function GET(request: Request) {
  try {
    const account = await getCurrentAccount()
    if (!account) return Response.json({ error: 'Login required' }, { status: 401 })
    const songmid = new URL(request.url).searchParams.get('songmid')
    const songs = await readFavorites(account)
    return Response.json({ qqTotal: songs.length, favorited: songmid ? songs.some(song => song.songmid === songmid) : undefined })
  } catch (error) {
    return qqMusicErrorResponse(error)
  }
}
