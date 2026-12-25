import { listPlayHistory } from '@/lib/cache/store'
import { qqMusicErrorResponse } from '@/lib/qq/http'
import { getCurrentAccount } from '@/lib/session'
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const account = await getCurrentAccount().catch(qqMusicErrorResponse)
  if (account instanceof Response) return account
  if (!account) return Response.json({ error: 'Login required', code: 'AUTH_REQUIRED' }, { status: 401 })
  const url = new URL(request.url)
  const limit = Number(url.searchParams.get('limit') ?? 50)
  return Response.json({ source: 'local', list: listPlayHistory(account.userId, limit) })
}
