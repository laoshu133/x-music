import crypto from 'node:crypto'
export { createLocalAccessToken, findAccountByAccessToken } from '@/lib/core/tokens'
export { readEmbyAccessToken } from '@/lib/protocols/session-header'

export function localEmbyUserId(userId: string): string {
  return crypto.createHash('sha256').update(`x-music:emby-user:${userId}`).digest('hex').slice(0, 32)
}
