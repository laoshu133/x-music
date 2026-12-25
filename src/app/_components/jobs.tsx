import { useState } from 'react'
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
  const total = filter ? Object.values(summary.byType ?? {}).reduce((n, row) => n + (row[filter] ?? 0), 0) : summary.total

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
  return (
    <div className="jobs-layout">
      <section className="metric-grid">
        <MetricCard icon={RefreshCw} label="等待" value={String(summary.queued)} detail={`${summary.running} 进行中`} tone={summary.queued ? 'warn' : 'ok'} />
        <MetricCard icon={CheckCircle2} label="已完成" value={String(summary.completed)} detail={`共 ${summary.total} 条记录`} tone="ok" />
        <MetricCard icon={Activity} label="近 24 小时失败" value={String(summary.recentFailed)} detail={`更早失败 ${summary.failed - summary.recentFailed} 条`} tone={summary.recentFailed ? 'bad' : 'ok'} />
        <MetricCard icon={AlertTriangle} label="维护告警" value={String(summary.warnings)} detail={summary.warnings ? '本地已安装，更新未完成' : '暂无告警'} tone={summary.warnings ? 'warn' : 'ok'} />
      </section>
      <div className="toolbar job-tools">
        <select aria-label="按任务状态筛选" value={filter} disabled={busy} onChange={e => load(e.target.value, 0)}>
          <option value="">全部状态</option>
          {filters.map(status => <option key={status} value={status}>{statusLabel(status)}</option>)}
        </select>
        <label><input type="checkbox" disabled={!available.length || busy} checked={!!available.length && selected.length === available.length}
          onChange={e => setSelected(e.target.checked ? available : [])} /> 本页可处理项（已选 {selected.length}）</label>
        {controls(selected)}
      </div>
      {error && !job && <p role="alert">{error}</p>}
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
              <button className="job-row" onClick={() => setDetail(group)}>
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
        {!items.length && <p>暂无任务记录</p>}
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
              <details key={item.id} className="job-payload" open={detail.length === 1}>
                <summary>#{item.id} · {formatDateTime(item.updatedAt)} · 尝试 {item.attempts} 次</summary>
                <p>创建于 {formatDateTime(item.createdAt)}</p>
                <pre>{JSON.stringify(item.payload, null, 2)}</pre>
                {actionable(item) && <div className="toolbar job-tools">{controls([item.id])}</div>}
              </details>
            ))}
          </section>
        </div>
      )}
    </div>
  )
}
