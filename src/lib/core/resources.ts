import type { AccountRecord } from '@/lib/db/accounts'
import { beginSnapshot, clearSnapshots, readSnapshot, saveSnapshot, snapshotTime, updateSnapshots, type Snapshot } from '@/lib/db/music-snapshots'
import { PlaylistError, playlistScope } from './playlist-scope'
import { connected } from './account-scope'
import { requireQQLoginState } from '@/lib/qq/account'

export type Priority = 'foreground' | 'background'
type Task = { run: () => void; priority: () => Priority }
const queue: Task[] = []
let active = 0
function pump() {
  while (active < 4 && queue.length) {
    const i = queue.findIndex(t => t.priority() === 'foreground')
    if (i < 0 && active >= 3) break
    active++
    queue.splice(Math.max(0, i), 1)[0].run()
  }
}

// Schedule leaf requests only. A paginated loader must never hold a slot waiting for another slot.
export function schedule<T>(load: () => Promise<T>, priority: () => Priority = () => 'foreground') {
  return new Promise<T>((resolve, reject) => {
    queue.push({ priority, run() {
      Promise.resolve().then(load).then(resolve, reject).finally(() => { active--; pump() })
    } })
    pump()
  })
}

type Flight = { promise: Promise<unknown>; priority: Priority; expected?: number }
const flights = new Map<string, Flight>()
const hot = new Map<string, Snapshot<unknown>>()
const failures = new Map<string, { until: number; delay: number }>()
const writes = new Map<string, Promise<unknown>>()
function retain<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  if (map.size >= 128) map.delete(map.keys().next().value!)
  map.set(key, value)
}

export function peekResource<T>(account: AccountRecord, name: string, persistent = true) {
  const scope = playlistScope(account)
  const key = scope + ':' + name
  let hit = hot.get(key)
  if (persistent && (!hit || snapshotTime(account.userId, scope, name) !== hit.updatedAt)) {
    hot.delete(key)
    hit = readSnapshot<T>(account.userId, scope, name)
  }
  if (!hit) return
  retain(hot, key, hit)
  return hit as Snapshot<T>
}

const minute = 60_000
function freshness(name: string) {
  if (name === 'favorites') return 5 * minute
  if (name.startsWith('playlists:')) return 10 * minute
  if (name.startsWith('playlist:')) return 30 * minute
  if (name === 'recommendation:daily') return 24 * 60 * minute
  return 2 * minute
}

// QQ daily recommendations roll over at midnight in Asia/Shanghai, even on UTC workers.
const qqDay = (ms: number) => Math.floor((ms + 8 * 3600_000) / 86400_000)

export type RequestSlot = <T>(load: () => Promise<T>) => Promise<T>
export async function readResource<T>(account: AccountRecord, name: string, load: (request: RequestSlot, preview: (value: T) => void) => Promise<T>,
  { priority = 'foreground' as Priority, persistent = true, ttl = freshness(name), fresh = false } = {}): Promise<T> {
  const scope = playlistScope(account)
  const key = scope + ':' + name
  const hit = peekResource<T>(account, name, persistent)
  const sameDay = name !== 'recommendation:daily' || (hit && qqDay(hit.updatedAt) === qqDay(Date.now()))
  const stale = !fresh && sameDay && hit && Date.now() - hit.updatedAt < 86_400_000 ? hit : undefined
  if (stale && Date.now() - stale.updatedAt < ttl) return stale.value
  const previous = failures.get(key)
  if (previous && previous.until > Date.now()) {
    if (stale) return stale.value
    throw new Error('QQ resource temporarily unavailable')
  }
  let flight = flights.get(key)
  if (flight && persistent && flight.expected !== snapshotTime(account.userId, scope, name)) {
    flights.delete(key)
    flight = undefined
  }
  if (!flight) {
    const expected = persistent ? (hit?.updatedAt ?? beginSnapshot(account.userId, scope, name)) : undefined
    const current: Flight = { expected, priority: stale ? 'background' : priority, promise: Promise.resolve() }
    flights.set(key, current)
    const preview = (value: T) => {
      if (hit || current.expected === undefined || flights.get(key) !== current || playlistScope(account) !== scope) return
      const saved = saveSnapshot(account.userId, scope, name, value, current.expected)
      if (saved) {
        current.expected = saved.updatedAt
        retain(hot, key, saved)
      }
    }
    current.promise = Promise.resolve().then(() => load(fn => schedule(fn, () => current.priority), preview)).then(value => {
      // A mutation detaches the old promise. Its completion cannot publish or evict a newer read.
      if (flights.get(key) === current && playlistScope(account) === scope) {
        const snapshot = expected === undefined ? { value, updatedAt: Date.now() }
          : saveSnapshot(account.userId, scope, name, value, current.expected!)
        if (snapshot) retain(hot, key, snapshot)
        failures.delete(key)
      }
      return value
    }).catch(error => {
      if (flights.get(key) === current) {
        const delay = Math.min(60_000, (previous?.delay ?? 500) * 2)
        retain(failures, key, { delay, until: Date.now() + delay })
      }
      throw error
    }).finally(() => {
      if (flights.get(key) === current) flights.delete(key)
    })
    flight = current
  } else if (!stale && priority === 'foreground') {
    flight.priority = priority
    pump()
  }
  if (!stale || priority === 'background') return flight.promise as Promise<T>
  void flight.promise.catch(() => {})
  return stale.value
}

// A family dependency covers all parameterized children, including cold snapshots.
const dependencies: Record<string, string[]> = {
  playlists: ['favorites', 'playlist'],
  playlist: ['favorites'],
  playlistSearch: ['playlist'],
  recommendation: ['favorites'],
}
export function invalidateResource(account: AccountRecord, name: string) {
  updateSnapshots(() => invalidate(account, name))
}

function invalidate(account: AccountRecord, name: string, seen = new Set<string>()) {
  if (seen.has(name)) return
  seen.add(name)
  const scope = playlistScope(account)
  const key = scope + ':' + name
  for (const cache of [hot, flights, failures]) {
    for (const k of cache.keys()) if (k === key || k.startsWith(key + ':')) cache.delete(k)
  }
  clearSnapshots(account.userId, scope, name)
  for (const [child, parents] of Object.entries(dependencies)) {
    if (parents.includes(name.split(':')[0])) invalidate(account, child, seen)
  }
}

export function patchResource<T>(account: AccountRecord, name: string, patch: (value: T) => T) {
  updateSnapshots(() => {
    const hit = peekResource<T>(account, name)
    invalidate(account, name)
    if (!hit) return
    const scope = playlistScope(account)
    const expected = snapshotTime(account.userId, scope, name)!
    const snapshot = saveSnapshot(account.userId, scope, name, patch(hit.value), expected)
    if (snapshot) retain(hot, scope + ':' + name, snapshot)
  })
}

export async function serializeWrite<T>(account: AccountRecord, fn: () => Promise<T>) {
  const key = playlistScope(account)
  const task = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(() => {
    if (playlistScope(account) !== key || requireQQLoginState({ cookie: account.qqCookie }).uin !== account.qqUin) {
      throw new PlaylistError('authorization')
    }
    return fn()
  })
  writes.set(key, task)
  try { return await task } finally { if (writes.get(key) === task) writes.delete(key) }
}

export async function preloadMusicResources(account: AccountRecord) {
  if (!connected(account)) return
  const [favorites, playlists] = await Promise.all([import('./favorites'), import('./playlist-source')])
  const results = await Promise.allSettled([
    favorites.readFavorites(account, 'background'),
    playlists.remotePlaylist(account, 'daily', 'background'),
    playlists.remotePlaylist(account, 'guess', 'background'),
    playlists.userLists(account, 'background'),
  ])
  const labels = ['收藏', '每日推荐', '猜你喜欢', '歌单']
  return {
    loaded: labels.filter((_, i) => results[i].status === 'fulfilled'),
    failed: labels.filter((_, i) => results[i].status === 'rejected'),
  }
}
