import type { AccountRecord } from '@/lib/db/accounts'
import { getQQDailyRecommendations, getQQRecommendationsForAccount } from '@/lib/qq'
import { dedupeSongs } from './shared'

export async function recommendationSongs(account: AccountRecord, kind: 'daily' | 'guess', limit = 30) {
  if (account.qqAuthState !== 'active' || !account.qqCookie) return []
  const result = kind === 'daily'
    ? await getQQDailyRecommendations({ cookie: account.qqCookie, limit })
    : await getQQRecommendationsForAccount(account, { limit })
  return dedupeSongs(result.list).slice(0, limit)
}
