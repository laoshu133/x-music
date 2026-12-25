import { accountScope } from './account-scope'
import type { AccountRecord } from '@/lib/db/accounts'

export class PlaylistError extends Error {
  constructor(readonly reason: 'missing' | 'authorization' | 'readonly') {
    super(reason === 'authorization' ? 'QQ authorization required'
      : reason === 'readonly' ? 'QQ playlists are read-only' : 'Playlist not found')
  }
}

export function playlistScope(account: AccountRecord) {
  if (account.status !== 'active' || account.qqAuthState !== 'active' || !account.qqCookie) {
    throw new PlaylistError('authorization')
  }
  return accountScope(account)
}
