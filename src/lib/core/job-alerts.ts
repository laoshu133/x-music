import { db } from '@/lib/db'
import { listAccounts, type AccountRecord } from '@/lib/db/accounts'
import { accountScope } from './account-scope'
import { renewalWarning } from './renewal'

const resources: Record<string, string[]> = {
  '收藏': ['favorites'],
  '歌单': ['playlists:created', 'playlists:collected'],
  '每日推荐': ['recommendation:daily'],
  '猜你喜欢': ['recommendation:guess'],
}

function available(account: AccountRecord, label: string, since = 0) {
  const now = Date.now()
  return resources[label]?.some(key => {
    const updated = db.prepare(`SELECT updated_at FROM music_snapshots
      WHERE user_id=? AND scope=? AND resource=? AND value_json!='null'`)
      .pluck().get(account.userId, accountScope(account), key)
    if (typeof updated !== 'number' || updated < since || now - updated >= 86400000) return false
    return label !== '每日推荐' || Math.floor((now + 28800000) / 86400000) === Math.floor((updated + 28800000) / 86400000)
  })
}

// Optional recommendations only warrant an alert after two consecutive cold failures.
export function preloadIssues(account: AccountRecord, failed: string[]) {
  if (!failed.length) return { cold: [], issues: [] }
  const previous = db.prepare(`SELECT r.result_json FROM jobs j JOIN job_reports r ON r.job_id=j.id
    WHERE j.type='library.refresh' AND j.user_id=? AND j.dedupe_key=? AND j.status!='running'
    ORDER BY j.id DESC LIMIT 1`).pluck().get(account.userId, account.qqUin)
  const last: string[] = typeof previous === 'string' ? JSON.parse(previous).coldFailures ?? [] : []
  const cold = failed.filter(label => !available(account, label))
  const issues = cold.filter(label => label === '收藏' || label === '歌单' || last.includes(label))
  return { cold, issues }
}

export function authorizationAlerts() {
  return listAccounts().filter(a => a.status === 'active' && (a.qqAuthState === 'expired'
    || (a.qqAuthState === 'active' && renewalWarning(a.qqCookie, !!a.qqRenewalFailed) === 'pending')))
    .map(a => ({ username: a.username, frozen: a.qqAuthState === 'expired' }))
}

// Successful foreground reads may repair a background preload in another process.
export function reconcilePreloads() {
  const rows = db.prepare(`SELECT j.id, j.user_id, j.dedupe_key, unixepoch(j.created_at)*1000 started,
      r.result_json FROM jobs j JOIN job_reports r ON r.job_id=j.id
      WHERE j.type='library.refresh' AND j.status='warning'`).all() as
    {id:number; user_id:string; dedupe_key:string; started:number; result_json:string}[]
  if (!rows.length) return
  const accounts = new Map(listAccounts().map(account => [account.userId, account]))
  for (const row of rows) {
    const account = accounts.get(row.user_id)
    const report = JSON.parse(row.result_json)
    if (!account || account.qqUin !== row.dedupe_key || report.warning?.includes('最近播放')) continue
    const labels: string[] = report.issues ?? report.fields?.['预载失败']?.split('、') ?? []
    if (labels.length && labels.every(label => available(account, label, row.started))) {
      db.prepare("UPDATE jobs SET status='recovered' WHERE id=? AND status='warning'").run(row.id)
    }
  }
}
