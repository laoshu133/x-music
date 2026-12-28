import type { describeJob } from '@/lib/core/job-report'
import { useState, useEffect } from 'react'
import { Activity, AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react'
import { fetchJson, type JobsResult, type JobItem } from './api'
import { jobRegistry, type JobType } from '@/lib/jobs/registry'
import { jobTypeLabel, formatDateTime } from './format'
import { MetricCard, StatusBadge, statusLabel } from './shared'

const actions = { retry: '重试', ignore: '忽略', archive: '归档记录' }
const actionable = (job: JobItem) => ['failed', 'warning', 'skipped'].includes(job.status)
const filters = ['failed', 'warning', 'queued', 'running', 'completed', 'skipped', 'recovered', 'ignored', 'archived']

function groupJobs(items: JobItem[]) {
  const groups = new Map<string, JobItem[]>()
  for (const job of items) {
    const key = job.error ? job.group : String(job.id)
    const group = groups.get(key) ?? []
    group.push(job)
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function JobsPanel({ jobs, filter, offset, load, onMessage }: {
  jobs: JobsResult
  filter: string
  offset: number
  load: (status: string, offset: number) => Promise<void>
  onMessage: (message: string) => void
}) {
  const [detail, setDetail] = useState<JobItem[]>([])
  const [selected, setSelected] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { summary, items } = jobs
  const available = items.filter(actionable).map(job => job.id)
  const total = filter === 'attention' ? summary.failed + summary.warnings - summary.authorizationAlerts.length
    : filter ? Object.values(summary.byType ?? {}).reduce((n, row) => n + (row[filter] ?? 0), 0) : summary.total

  async function submit(action: keyof typeof actions, ids: number[]) {
    if (busy || !ids.length || !window.confirm(`确定对 ${ids.length} 条记录执行「${actions[action]}」？`)) return
    setBusy(true)
    setError('')
    try {
      const result = await fetchJson<{ changed: number[]; skipped: { id: number; reason: string }[] }>('/api/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids }),
      })
      const skipped = result.skipped.length ? `，跳过 ${result.skipped.length} 条（${result.skipped[0].reason}）` : ''
      await load(action === 'retry' ? '' : filter, 0)
      setDetail([])
      onMessage(`${actions[action]}：已处理 ${result.changed.length} 条${skipped}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const controls = (ids: number[]) => (Object.keys(actions) as (keyof typeof actions)[]).map(action =>
    <button key={action} className="secondary-button compact-button" disabled={!ids.length || busy}
      onClick={() => submit(action, ids)}>{actions[action]}</button>)
  const job = detail[0]
  const [expanded, setExpanded] = useState<number[]>([])
  return (
    <div className="jobs-layout">
      <section className="metric-grid">
        <MetricCard icon={RefreshCw} label="等待" value={String(summary.queued)} detail={`${summary.running} 进行中`} tone={summary.queued ? 'warn' : 'ok'} />
        <MetricCard icon={CheckCircle2} label="近 24 小时完成" value={String(summary.recentCompleted)} detail={`共 ${summary.total} 条记录`} tone="ok" />
        <MetricCard icon={Activity} label="待处理失败" value={String(summary.failed)} detail={`近 24 小时新增 ${summary.recentFailed} 条`} tone={summary.failed ? 'bad' : 'ok'} />
        <MetricCard icon={AlertTriangle} label="当前告警" value={String(summary.warnings)} detail={summary.warnings ? '请查看待处理事项' : '暂无告警'} tone={summary.warnings ? 'warn' : 'ok'} />
      </section>
      <div className="toolbar job-tools">
        <select aria-label="按任务状态筛选" value={filter} disabled={busy} onChange={e => load(e.target.value, 0)}>
          <option value="attention">待处理</option>
          <option value="">全部状态</option>
          {filters.map(status => <option key={status} value={status}>{statusLabel(status)}</option>)}
        </select>
        <label><input type="checkbox" disabled={!available.length || busy} checked={!!available.length && selected.length === available.length}
          onChange={e => setSelected(e.target.checked ? available : [])} /> 本页可处理项（已选 {selected.length}）</label>
        {controls(selected)}
      </div>
      {error && !job && <p role="alert">{error}</p>}
      {(!filter || filter === 'attention') && summary.authorizationAlerts.map(({ username, frozen }) =>
        <div className="status" key={username}><strong>{username}</strong> · {frozen
          ? 'QQ 授权已冻结，播放与后台任务已暂停。请重新登录或授权。'
          : 'QQ 授权临近到期，尚未续期。请在首页重新授权。'}</div>)}
      <section className="jobs-table">
        <div className="job-row header">
          <span>编号</span><span>任务与说明</span><span>状态</span><span>尝试</span><span>更新时间</span>
        </div>
        {groupJobs(items).map(group => {
          const first = group[0]
          const ids = group.map(item => item.id)
          const checked = ids.every(id => selected.includes(id))
          return (
            <div className="job-line" key={first.id}>
              {actionable(first) && <input type="checkbox" aria-label={`选择任务 ${first.id} 等 ${ids.length} 条记录`} checked={checked} disabled={busy}
                onChange={() => setSelected(checked ? selected.filter(id => !ids.includes(id)) : [...selected, ...ids])} />}
              <button className="job-row" onClick={() => { setExpanded(group.length === 1 ? ids : []); setDetail(group) }}>
                <span>#{first.id}</span>
                <span>{jobTypeLabel(first.type)} {group.length > 1 && `× ${group.length}`}
                  {!first.error && <small>{jobRegistry[first.type as JobType]?.group ?? '历史记录'}</small>}
                  {first.error && <small title={first.error}>{first.error}</small>}</span>
                <span><StatusBadge status={first.status} /></span>
                <span>{first.attempts}</span>
                <span>{formatDateTime(first.updatedAt)}</span>
              </button>
            </div>
          )
        })}
        {!items.length && <p>{filter === 'attention' ? '暂无其他待处理任务' : '暂无任务记录'}</p>}
      </section>
      <div className="toolbar job-tools">
        <span>共 {total} 条 · 第 {offset / 100 + 1} 页</span>
        <button className="secondary-button compact-button" disabled={!offset || busy} onClick={() => load(filter, offset - 100)}>上一页</button>
        <button className="secondary-button compact-button" disabled={offset + items.length >= total || busy} onClick={() => load(filter, offset + 100)}>下一页</button>
      </div>
      {job && (
        <div className="dialog-backdrop" role="presentation" onClick={() => setDetail([])}>
          <section className="job-detail dialog-panel" role="dialog" aria-modal="true" aria-labelledby="job-detail-title" onClick={event => event.stopPropagation()}>
            <div className="section-head">
              <h3 id="job-detail-title">{jobTypeLabel(job.type)} · {statusLabel(job.status)}</h3>
              <button className="secondary-button compact-button" onClick={() => setDetail([])}>关闭</button>
            </div>
            {job.error && <p className={job.status === 'failed' ? 'status error' : 'status'}>{job.error}</p>}
            {error && <p role="alert">{error}</p>}
            {detail.map(item => (
              <details key={item.id} className="job-payload" open={expanded.includes(item.id)}
                onToggle={e => {
                  const open = e.currentTarget.open
                  setExpanded(ids => open ? [...new Set([...ids, item.id])] : ids.filter(id => id !== item.id))
                }}>
                <summary>#{item.id} · {formatDateTime(item.updatedAt)}{item.attempts > 0 && ' · 尝试 ' + item.attempts + ' 次'}</summary>
                {expanded.includes(item.id) && <ExecutionReport id={item.id} update={setDetail} />}
                {actionable(item) && <div className="toolbar job-tools">{controls([item.id])}</div>}
              </details>
            ))}
          </section>
        </div>
      )}
    </div>
  )
}

type Report = ReturnType<typeof describeJob>

function ExecutionReport({ id, update }: { id: number; update: React.Dispatch<React.SetStateAction<JobItem[]>> }) {
  const [data, setData] = useState<{item: JobItem; report: Report}>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    fetchJson<{item: JobItem; report: Report}>('/api/jobs?id=' + id).then(result => {
      if (!active) return
      setData(result)
      update(items => items.map(item => item.id === id ? result.item : item))
    }).catch(() => { if (active) setError('无法读取执行记录') })
    return () => { active = false }
  }, [id, refresh, update])
  const reload = <button className="secondary-button compact-button" onClick={() => setRefresh(n => n + 1)}>刷新详情</button>
  if (error) return <p role="alert">{error} {reload}</p>
  if (!data) return <p>正在读取执行记录…</p>
  const { item, report } = data
  const accounts = report.accounts
  const rows = accounts ?? report.current
  return <div className="job-report">
    <p>{report.description}</p>
    <dl>
      {Object.entries(report.fields).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
      {report.playedAt && <div><dt>播放时间</dt><dd>{formatDateTime(report.playedAt)}</dd></div>}
      <div><dt>创建时间</dt><dd>{formatDateTime(item.createdAt)}</dd></div>
      {item.nextRunAt && <div><dt>{report.waiting ? '下一账号' : '下次执行'}</dt><dd>{formatDateTime(item.nextRunAt)}</dd></div>}
    </dl>
    {report.historical && <p>此任务未保存执行明细。</p>}
    {accounts && <strong>执行时记录 · 已检查 {accounts.filter(a => a.result).length} / {accounts.length} 个账号</strong>}
    {report.current && <strong>当前待处理账号 · 仅供排查，非执行时记录</strong>}
    {report.current?.length === 0 && <p>目前没有过期或续期失败的账号。</p>}
    {rows?.map((row, i) => <div className="job-account" key={i}>
      <b>{row.username}</b>
      <span className={['已冻结', '已过期', '续期未完成', '需手动授权'].includes(row.result ?? '') ? 'attention' : ''}>{row.result ?? '等待检查'}</span>
      {'checkedAt' in row && row.checkedAt && <small>{formatDateTime(row.checkedAt)}</small>}
    </div>)}
    {['queued', 'running'].includes(item.status) && reload}
  </div>
}
