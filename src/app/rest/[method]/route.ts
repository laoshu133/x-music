import { dispatchPlayerRequest } from '@/lib/protocols/registry'

export const dynamic = 'force-dynamic'
export const GET = (request: Request) => dispatchPlayerRequest(request)
export const POST = GET
export const HEAD = GET
export const OPTIONS = GET
