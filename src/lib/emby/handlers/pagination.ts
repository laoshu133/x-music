import { MAX_EMBY_LIST_LIMIT } from './constants'

export type PageParams = {
  startIndex: number
  limit?: number
}

export type WindowResult<T> = {
  items: T[]
  total: number
  totalReliable?: boolean
  rawCount?: number
  complete?: boolean
}

function numberParam(url: URL, key: string, fallback: number): number {
  const value = url.searchParams.get(key) ?? url.searchParams.get(key.toLowerCase())
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), MAX_EMBY_LIST_LIMIT) : fallback
}

function optionalNumberParam(url: URL, key: string): number | undefined {
  const value = url.searchParams.get(key) ?? url.searchParams.get(key.toLowerCase())
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), MAX_EMBY_LIST_LIMIT) : undefined
}

function startIndexParam(url: URL): number {
  const value = url.searchParams.get('StartIndex') ?? url.searchParams.get('startIndex')
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

export function requestPageParams(url: URL): PageParams {
  return {
    startIndex: startIndexParam(url),
    limit: optionalNumberParam(url, 'Limit'),
  }
}

export function desiredFetchCount(page: PageParams): number {
  return page.limit === undefined
    ? Number.POSITIVE_INFINITY
    : page.startIndex + page.limit
}

export function finiteFetchCount(limit: number, fallback = MAX_EMBY_LIST_LIMIT): number {
  return Number.isFinite(limit) ? limit : fallback
}

export function cappedPageParams(page: PageParams, maxLimit: number): PageParams {
  return {
    startIndex: page.startIndex,
    limit: Math.min(page.limit ?? maxLimit, maxLimit),
  }
}

export function reachedFetchLimit(count: number, limit: number): boolean {
  return Number.isFinite(limit) && count >= limit
}

export function sliceToFetchLimit<T>(items: T[], limit: number): T[] {
  return Number.isFinite(limit) ? items.slice(0, limit) : items
}

export function pagedItemsResponse(items: any[], page: PageParams, totalRecordCount = items.length): Response {
  const end = page.limit === undefined ? undefined : page.startIndex + page.limit
  return Response.json({
    Items: items.slice(page.startIndex, end),
    TotalRecordCount: totalRecordCount,
  })
}
