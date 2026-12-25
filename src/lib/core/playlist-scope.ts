import { accountScope, connected } from './account-scope'
import type { AccountRecord } from '@/lib/db/accounts'

export class PlaylistError extends Error {
  constructor(readonly reason: 'missing' | 'authorization' | 'readonly' | 'unsupported') {
    super(reason === 'authorization' ? 'QQ authorization required'
      : reason === 'unsupported' ? 'Unsupported QQ playlist operation'
      : reason === 'readonly' ? 'QQ playlists are read-only' : 'Playlist not found')
  }
}

export function playlistScope(account: AccountRecord) {
  if (!connected(account)) {
    throw new PlaylistError('authorization')
  }
  return accountScope(account)
}
