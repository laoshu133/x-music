import { changeSongFavorite, favoriteSongs } from '@/lib/core/favorites'
import { getCurrentAccount } from '@/lib/session'
import { qqMusicErrorResponse } from '@/lib/qq/http'

export async function GET(request: Request) {
  try {
    const account = await getCurrentAccount()
    if (!account) return Response.json({ error: 'Login required' }, { status: 401 })
    const params = new URL(request.url).searchParams
    const songs = await favoriteSongs(account)
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(params.get('limit'))) || 100))
    const page = Math.max(1, Math.trunc(Number(params.get('page'))) || 1)
    return Response.json({ source: 'qq', list: songs.slice((page - 1) * limit, page * limit), total: songs.length, page, limit })
  } catch (error) {
    return qqMusicErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const account = await getCurrentAccount()
    if (!account) return Response.json({ error: 'Login required' }, { status: 401 })
    const input = await request.json().catch(() => undefined)
    const favorite = input?.favorite ?? input?.favorited
    if (typeof input?.songmid !== 'string' || !input.songmid || typeof favorite !== 'boolean') {
      return Response.json({ error: 'Missing songmid or favorite' }, { status: 400 })
    }
    if (!await changeSongFavorite(account, input.songmid, favorite)) {
      return Response.json({ error: 'Song not found' }, { status: 404 })
    }
    return Response.json({ songmid: input.songmid, favorited: favorite, source: 'qq' })
  } catch (error) {
    return qqMusicErrorResponse(error)
  }
}
