import { maskedWebdavUrl, updateAccountEmbyConfig, type AccountRecord } from '@/lib/db/accounts'
import { getCurrentAccount } from '@/lib/session'

function settings(account: AccountRecord) {
  return Response.json({
    username: account.embyUsername,
    password: account.embyPassword,
    hasPassword: Boolean(account.embyPassword),
    sourceWebdavDsn: account.webdavDsn ? maskedWebdavUrl(account.webdavDsn) : undefined,
    hasSourceWebdavDsn: Boolean(account.webdavDsn),
  }, { headers: { 'cache-control': 'private, no-store' } })
}

export async function GET() {
  const account = await getCurrentAccount({ verifyQQ: false })
  return account ? settings(account) : Response.json({ error: 'Login required' }, { status: 401 })
}

export async function POST(request: Request) {
  const account = await getCurrentAccount({ verifyQQ: false })
  if (!account) return Response.json({ error: 'Login required' }, { status: 401 })
  const body = await request.json().catch(() => undefined)
  if (!body || Object.keys(body).some(key => key !== 'password' && key !== 'sourceWebdavDsn')) {
    return Response.json({ error: 'Unsupported player or storage setting' }, { status: 400 })
  }
  const password = typeof body?.password === 'string' ? body.password.trim() : ''
  if (!password) return Response.json({ error: 'Missing password' }, { status: 400 })
  let dsn = body.sourceWebdavDsn
  if (typeof dsn === 'string') dsn = dsn.trim()
  if (account.webdavDsn && dsn === maskedWebdavUrl(account.webdavDsn)) dsn = undefined
  if (dsn != null && dsn !== '') {
    if (typeof dsn !== 'string' || !URL.canParse(dsn) || !/^https?:\/\//i.test(dsn) || dsn.includes('********')) {
      return Response.json({ error: '请填写完整的 HTTP(S) WebDAV 地址和凭据' }, { status: 400 })
    }
  }
  const updated = updateAccountEmbyConfig(account.userId, { password, sourceWebdavDsn: dsn })
  return updated ? settings(updated) : Response.json({ error: 'Account not found' }, { status: 404 })
}
