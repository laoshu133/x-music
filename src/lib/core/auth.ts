import { activateMusicAccount } from './activation'
import { getAccountByPlayerUsername, markAccountActive, type AccountRecord } from '@/lib/db/accounts'
import { findAccountByAccessToken } from './tokens'

const authorizedAccountByRequest = new WeakMap<Request, AccountRecord>()

export function authenticatePlayer(username: string, password: string): AccountRecord | undefined {
  const account = username.trim() && password ? getAccountByPlayerUsername(username.trim()) : undefined
  return account?.status === 'active' && password === account.embyPassword ? account : undefined
}

export async function authorizePlayerSession(request: Request, token: string | undefined): Promise<AccountRecord | undefined> {
  const cached = authorizedAccountByRequest.get(request)
  if (cached) return cached
  if (!token) return undefined
  const account = findAccountByAccessToken(token)
  if (account?.status !== 'active') return undefined
  return authorizePlayerRequest(request, account)
}

export async function authorizePlayerRequest(request: Request, account: AccountRecord) {
  if (account.status !== 'active') return
  activateMusicAccount(account)
  markAccountActive(account.userId)
  authorizedAccountByRequest.set(request, account)
  return account
}

export function authorizedLocalAccount(request: Request): AccountRecord | undefined {
  return authorizedAccountByRequest.get(request)
}
