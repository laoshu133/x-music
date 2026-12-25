import { getAccountByPlayerUsername, markAccountActive, type AccountRecord } from '@/lib/db/accounts'
import { requireActiveQQAccount } from '@/lib/qq/auth-state'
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
  markAccountActive(account.userId)
  const verified = await requireActiveQQAccount(account)
  if (verified) authorizedAccountByRequest.set(request, verified)
  return verified
}

export function authorizedLocalAccount(request: Request): AccountRecord | undefined {
  return authorizedAccountByRequest.get(request)
}
