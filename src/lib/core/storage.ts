import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { appConfig } from '@/lib/config'
import { QQAuthExpiredError } from '@/lib/qq/auth-state'
import type { AccountRecord } from '@/lib/db/accounts'
import type { MusicInfo } from '@/lib/types'
import { connected } from './account-scope'

export function mediaAccount(account?: AccountRecord) {
  if (!connected(account)) throw new QQAuthExpiredError()
  return account
}

export function storageTarget(account: AccountRecord) {
  return createHash('sha256')
    .update(JSON.stringify([account.userId, account.qqUin, account.webdavDsn]))
    .digest('hex')
}

export function safePathSegment(value: string | undefined, fallback: string): string {
  const normalized = value
    ?.normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
  return normalized || fallback
}

export function mediaPaths(song: Pick<MusicInfo, 'singer' | 'albumName' | 'name'>) {
  const artist = safePathSegment(song.singer, 'Unknown Artist')
  const album = safePathSegment(song.albumName, 'Unknown Album')
  const title = safePathSegment(song.name, '')
  if (!title) throw new Error('Missing track title')
  const directory = artist + '/' + album
  const base = directory + '/' + artist + ' - ' + title
  return {
    base,
    directory,
    flac: base + '.flac',
    mp3: base + '.mp3',
    ogg: base + '.ogg',
    lyrics: base + '.lrc',
    covers: ['jpg', 'jpeg', 'png'].map((ext) => directory + '/cover.' + ext),
  }
}

const root = path.join(appConfig.dataDir, 'archive-tmp')
const active = new Set<string>()

export async function withArchiveTemp<T>(task: (directory: string) => Promise<T>) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(path.join(root, 'job-'))
  active.add(dir)
  const heartbeat = setInterval(() => {
    const now = new Date()
    void utimes(dir, now, now).catch(() => undefined)
  }, 60_000)
  heartbeat.unref()
  try {
    return await task(dir)
  } finally {
    clearInterval(heartbeat)
    active.delete(dir)
    await rm(dir, { recursive: true, force: true })
  }
}

export async function cleanupArchiveTemp(maxAgeMs = 24 * 3600_000): Promise<number> {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error('Invalid cleanup age')
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^job-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
    const dir = path.join(root, entry.name)
    const info = await stat(dir).catch(() => undefined)
    if (!info || active.has(dir) || Date.now() - info.mtimeMs < maxAgeMs) continue
    await rm(dir, { recursive: true, force: true })
    removed++
  }
  return removed
}
