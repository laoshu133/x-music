import crypto from 'node:crypto'
import {
  parseQQCookieText,
  replaceQQCookieValues,
  requireQQLoginState,
  type QQLoginState,
} from './account'
import { QQMusicError, qqPost } from './http'

type RefreshMusickeyResponse = {
  code?: number
  message?: string
  msg?: string
  QQRefreshKey?: {
    message?: string
    msg?: string
    code?: number
    data?: {
      musickey?: string
      access_token?: string
      refresh_token?: string
      refresh_key?: string
      openid?: string
      unionid?: string
      encryptUin?: string
      musicid?: number
      expired_at?: number
      musickeyCreateTime?: number
      keyExpiresIn?: number
      needRefreshKeyIn?: number
      errMsg?: string
      errtip?: string
    }
    traceid?: string
  }
}

export interface QQMusickeyRefreshResult {
  uin: string
  cookie: string
  musickey?: string
  keyRefreshed: boolean
  tokenRefreshed: boolean
  changed: boolean
  refreshedAt: string
  upstreamCode?: number
  traceid?: string
  accessTokenExpiresAt?: string
  noRefreshNeeded?: boolean
  keyExpiresIn?: number
  needRefreshKeyIn?: number
}

export async function refreshQQMusickey(input: { cookie?: string } = {}): Promise<QQMusickeyRefreshResult> {
  const login = requireQQLoginState(input)
  const musickey = login.qqmusicKey
  if (!musickey) {
    throw new QQMusicError('QQ Music key is required to refresh authorization', 409, {
      actionable: '重新完成 QQ 授权登录，或导入包含 qm_keyst/qqmusic_key 的 Cookie。',
    })
  }

  const cookies = parseQQCookieText(login.cookie)
  const accessToken = cookies.get('psrf_qqaccess_token')
  const refreshToken = cookies.get('psrf_qqrefresh_token')
  const openid = cookies.get('psrf_qqopenid')
  const unionid = cookies.get('psrf_qqunionid')
  if (!accessToken || !refreshToken || !openid) {
    throw new QQMusicError('QQ Music refresh credentials are incomplete', 409, {
      code: 'QQ_REFRESH_INCOMPLETE',
      actionable: '重新完成 QQ 授权登录，以取得 access token、refresh token 和 openid。',
      hasAccessToken: Boolean(accessToken),
      hasRefreshToken: Boolean(refreshToken),
      hasOpenid: Boolean(openid),
    })
  }

  const loginType = parseLoginType(cookies.get('tmeLoginType'))
  const nowSeconds = Math.floor(Date.now() / 1000)
  const accessTokenExpiresAt = parsePositiveInteger(cookies.get('psrf_access_token_expiresAt')) ?? 0
  const expiredIn = accessTokenExpiresAt > nowSeconds
    ? accessTokenExpiresAt - nowSeconds
    : 0
  const refreshKey = firstCookieValue(cookies, ['psrf_qqrefreshkey', 'psrf_qqrefresh_key']) ?? ''
  const guid = crypto.randomBytes(16).toString('hex').toUpperCase()
  const wid = BigInt(`0x${crypto.randomBytes(8).toString('hex')}`).toString()
  const payload = {
    QQRefreshKey: {
      module: 'music.login.LoginServer',
      method: 'Login',
      param: {
        access_token: accessToken,
        appid: 100497308,
        deviceName: `DESKTOP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
        deviceType: 'Windows',
        expired_in: expiredIn,
        forceRefreshToken: accessTokenExpiresAt && expiredIn <= 86400 ? 1 : 0,
        musicid: Number(login.uin),
        musickey,
        onlyNeedAccessToken: 0,
        openid,
        refresh_key: refreshKey,
        refresh_token: refreshToken,
      },
    },
    comm: {
      _channelid: '0',
      _os_version: '6.2.9200-2',
      authst: musickey,
      ct: '19',
      cv: '2192',
      guid,
      patch: '118',
      psrf_access_token_expiresAt: accessTokenExpiresAt,
      psrf_qqaccess_token: accessToken,
      psrf_qqopenid: openid,
      psrf_qqunionid: unionid ?? '',
      tmeAppID: 'qqmusic',
      tmeLoginType: loginType,
      uin: login.uin,
      wid,
    },
  }

  const data = await qqPost<RefreshMusickeyResponse>('https://u.y.qq.com/cgi-bin/musicu.fcg', payload, {
    signal: AbortSignal.timeout(10000),
    headers: {
      accept: '*/*',
      cookie: login.cookie,
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)',
    },
  })
  const refreshData = data.QQRefreshKey?.data
  const nextMusickey = nonEmpty(refreshData?.musickey)
  const nextAccessToken = nonEmpty(refreshData?.access_token)
  const nextRefreshToken = nonEmpty(refreshData?.refresh_token)
  const upstreamCode = data.QQRefreshKey?.code ?? data.code
  const returnedMusicId = refreshData?.musicid === undefined ? undefined : String(refreshData.musicid)
  // QQ returns musicid=0 when the refresh response omits the account id.
  // Treat that sentinel like an omitted value; it is not an account mismatch.
  const accountMatches = !returnedMusicId || returnedMusicId === '0' || returnedMusicId === login.uin
  const noRefreshNeeded = data.code === 0
    && upstreamCode === 1000
    && Boolean(refreshData)
    && accountMatches
    && !refreshData?.errMsg
    && !refreshData?.errtip
    && Boolean(
      refreshData?.needRefreshKeyIn === 0
      || refreshData?.keyExpiresIn === 0
      || nextAccessToken
      || nextRefreshToken
      || refreshData?.refresh_key,
    )
  if (!accountMatches || data.code !== 0 || (data.QQRefreshKey?.code !== 0 && !noRefreshNeeded) || (!nextMusickey && !noRefreshNeeded)) {
    // An unknown business code or a partial response does not prove revocation.
    const messages = [data.message, data.msg, data.QQRefreshKey?.message, data.QQRefreshKey?.msg,
      refreshData?.errMsg, refreshData?.errtip]
    const rejected = accountMatches && (data.code === 401 || upstreamCode === 401 || messages.some(isLoginRejection))
    throw new QQMusicError('QQ Music key refresh failed', rejected ? 401 : 502, {
      code: rejected ? 'QQ_AUTH_EXPIRED' : 'QQ_REFRESH_FAILED',
      reason: !accountMatches ? '账号不匹配' : rejected ? 'QQ 明确拒绝授权'
        : data.code === 0 && (upstreamCode === 0 || upstreamCode === 1000) ? '未返回有效密钥' : 'QQ 续期接口异常',
      upstreamCode: Number.isSafeInteger(data.code) ? data.code : undefined,
      upstreamRequestCode: Number.isSafeInteger(data.QQRefreshKey?.code) ? data.QQRefreshKey?.code : undefined,
    })
  }

  const nextExpiresAt = normalizeAccessTokenExpiry(refreshData?.expired_at, nowSeconds)
  const cookie = replaceQQCookieValues(login.cookie, {
    qm_keyst: nextMusickey,
    qqmusic_key: nextMusickey,
    psrf_musickey_createtime: nextMusickey
      ? String(refreshData?.musickeyCreateTime ?? nowSeconds)
      : undefined,
    psrf_qqaccess_token: nextAccessToken,
    psrf_qqrefresh_token: nextRefreshToken,
    psrf_access_token_expiresAt: nextExpiresAt ? String(nextExpiresAt) : undefined,
    psrf_qqopenid: nonEmpty(refreshData?.openid),
    psrf_qqunionid: nonEmpty(refreshData?.unionid),
    psrf_qqrefreshkey: nonEmpty(refreshData?.refresh_key),
    euin: nonEmpty(refreshData?.encryptUin),
  })

  return {
    uin: login.uin,
    cookie,
    musickey: nextMusickey,
    keyRefreshed: Boolean(nextMusickey && nextMusickey !== musickey),
    tokenRefreshed: Boolean((nextAccessToken && nextAccessToken !== accessToken) || (nextRefreshToken && nextRefreshToken !== refreshToken)),
    changed: Boolean(
      (nextMusickey && nextMusickey !== musickey)
      || (nextAccessToken && nextAccessToken !== accessToken)
      || (nextRefreshToken && nextRefreshToken !== refreshToken)
      || refreshData?.refresh_key
      || refreshData?.encryptUin,
    ),
    refreshedAt: new Date().toISOString(),
    upstreamCode,
    traceid: data.QQRefreshKey?.traceid,
    accessTokenExpiresAt: nextExpiresAt ? new Date(nextExpiresAt * 1000).toISOString() : undefined,
    noRefreshNeeded,
    keyExpiresIn: refreshData?.keyExpiresIn,
    needRefreshKeyIn: refreshData?.needRefreshKeyIn,
  }
}

function isLoginRejection(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return /^请(?:重新|先)?登录[。！!]?$/.test(text)
    || /^(?:登录态|登录凭证|授权|凭证|令牌|access_token|refresh_token)(?:已)?(?:失效|过期|被撤销)(?:[，,。！!].*)?$/i.test(text)
}

function normalizeAccessTokenExpiry(value: number | undefined, nowSeconds: number): number | undefined {
  if (!value || !Number.isFinite(value) || value <= 0) return undefined
  // QQ may return a TTL or an absolute Unix timestamp, including one already in the past.
  return value >= 1_000_000_000 ? Math.trunc(value) : nowSeconds + Math.trunc(value)
}

function parseLoginType(value: string | undefined) {
  const parsed = Number(value)
  return parsed === 1 || parsed === 2 ? parsed : 2
}

function parsePositiveInteger(value: string | undefined) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined
}

function firstCookieValue(cookies: Map<string, string>, keys: string[]) {
  for (const key of keys) {
    const value = cookies.get(key)
    if (value) return value
  }
  return undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}
