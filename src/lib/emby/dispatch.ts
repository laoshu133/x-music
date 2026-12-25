import { authorizeLocalRequest } from './handlers/auth'
import { handleLocalEmbyRequest } from './local-handlers'
import { withEmbyCors } from './cors'
import { logCompletedRequest, logFailedRequest } from '@/lib/request-log'
import { QQAuthExpiredError, qqAuthExpiredResponse } from '@/lib/qq/auth-state'
import { QQRecommendationAuthError } from '@/lib/qq/recommendations'
import { qqMusicErrorResponse } from '@/lib/qq/http'

export async function dispatchEmbyRequest(request: Request, embyPath: string): Promise<Response> {
  const startedAt = Date.now()
  try {
    const local = await handleLocalEmbyRequest(request, embyPath)
    if (local?.status !== 428) await authorizeLocalRequest(request)
    const response = withEmbyCors(local ?? localOnlyNotFoundResponse(embyPath))
    return logCompletedRequest(request, response, startedAt, { embyPath })
  } catch (error) {
    if (error instanceof QQAuthExpiredError) {
      const response = withEmbyCors(qqAuthExpiredResponse(error))
      return logCompletedRequest(request, response, startedAt, { embyPath })
    }
    if (error instanceof QQRecommendationAuthError) {
      const response = withEmbyCors(qqMusicErrorResponse(error))
      return logCompletedRequest(request, response, startedAt, { embyPath })
    }
    logFailedRequest(request, startedAt, error, { embyPath })
    return withEmbyCors(Response.json({
      error: '系统出错，请稍后重试。',
      code: 'SYSTEM_ERROR',
      actionable: '系统暂时无法完成请求，后台已记录错误。',
    }, { status: 503 }))
  }
}

function localOnlyNotFoundResponse(embyPath: string): Response {
  return Response.json({
    error: 'Not found',
    message: 'Unsupported Emby gateway path.',
    path: embyPath,
  }, { status: 404 })
}
