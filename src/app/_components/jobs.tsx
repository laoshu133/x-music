import type { describeJob } from '@/lib/core/job-report'
import { useState, useEffect, useRef } from 'react'
import { Activity, AlertTriangle, Archive, CheckCircle2, ChevronDown, CircleMinus, ListFilter, RefreshCw, RotateCw, ShieldAlert, Trash2, X } from 'lucide-react'
import { fetchJson, type JobsResult, type JobItem } from './api'
import { clearableStatuses, isClearableStatus, jobRegistry, type ClearableStatus, type JobType } from '@/lib/jobs/registry'
import { jobTypeLabel, formatDateTime } from './format'
import { MetricCard, StatusBadge, statusLabel } from './shared'

const actions = { retry: '重试', ignore: '忽略', archive: '归档', clear: '删除' }
const actionIcons = { retry: RotateCw, ignore: CircleMinus, archive: Archive, clear: Trash2 }
const actionable = (job: JobItem) => ['failed', 'warning', 'skipped'].includes(job.status)
const filters = { attention: '待处理', active: '执行中', failed: '失败', warning: '告警', '': '全部状态' }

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
  const cleanup = useRef<HTMLDialogElement>(null)
  const [targets, setTargets] = useState<ClearableStatus[]>([])
  const selectable = (item: JobItem) => isClearableStatus(item.status)
  const available = items.filter(selectable).map(job => job.id)
  const count = (status: string) => Object.values(summary.byType ?? {}).reduce((n, row) => n + (row[status] ?? 0), 0)
  const allChecked = !!available.length && available.every(id => selected.includes(id))
  const total = filter === 'attention' ? summary.failed + summary.warnings - summary.authorizationAlerts.length
    : filter === 'active' ? summary.queued + summary.running
    : filter ? count(filter) : summary.total
  const choices = clearableStatuses.filter(count)
  const chosen = choices.filter(s => targets.includes(s))
  const selectedCount = chosen.reduce((n, s) => n + count(s), 0)

  async function clearStatus() {
    if (busy || !selectedCount) return
    setBusy(true)
    setError('')
    try {
      const params = new URLSearchParams()
      chosen.forEach(status => params.append('status', status))
      const { deleted } = await fetchJson<{ deleted: number }>('/api/jobs?' + params, { method: 'DELETE' })
      cleanup.current?.close()
      onMessage(`已清理 ${deleted} 条任务记录`)
      await load(filter, 0)
    } catch (err) {
      cleanup.current?.close()
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function submit(action: keyof typeof actions, ids: number[]) {
    const question = action === 'clear'
      ? `确定永久删除选中的 ${ids.length} 条任务记录及其执行明细？此操作无法撤销。`
      : `确定对 ${ids.length} 条记录执行「${actions[action]}」？`
    if (busy || !ids.length || !window.confirm(question)) return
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
  const controls = (records: JobItem[]) => (Object.keys(actions) as (keyof typeof actions)[]).map(action => {
    const Icon = actionIcons[action]
    const ids = records.filter(item => action === 'clear' ? isClearableStatus(item.status) : actionable(item)).map(item => item.id)
    if (!ids.length) return null
    return <button key={action} className={'job-action ' + action} disabled={busy} onClick={() => submit(action, ids)}>
      <Icon size={14} />{actions[action]}{ids.length !== records.length && ` (${ids.length})`}
    </button>
  })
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
      {(!filter || filter === 'attention') && summary.authorizationAlerts.map(({ username, frozen, count, first, last }) =>
        <aside className="job-notice" key={username}>
          <ShieldAlert size={18} aria-hidden="true" />
          <div><strong>{username} 的 QQ 授权{frozen ? '已冻结' : '即将到期'}</strong>
            <span>{frozen ? '播放和后台任务已暂停，请该用户重新登录或授权。' : '自动续期尚未成功，请该用户在首页重新授权。'}</span>
            {count > 0 && first && last && <span>连续异常 {count} 次 · 首次 {formatDateTime(first)} · 最近 {formatDateTime(last)}</span>}
          </div>
        </aside>)}
      {error && !job && <p role="alert">{error}</p>}
      <section className="job-panel">
        <div className="job-bar">
          <label className="job-filter">
            <ListFilter size={16} aria-hidden="true" />
            <select aria-label="按任务状态筛选" value={filter} disabled={busy} onChange={e => load(e.target.value, 0)}>
              {Object.entries(filters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>
          <button className="secondary-button compact-button job-clean" disabled={busy || !choices.length}
            onClick={() => { setTargets(isClearableStatus(filter) && count(filter) ? [filter] : []); cleanup.current?.showModal() }}>
            <Trash2 size={15} />清理记录
          </button>
          {!!selected.length && <div className="job-selection">
            <strong>已选 {selected.length} 条</strong>
            {controls(items.filter(item => selected.includes(item.id)))}
            <button className="job-action" aria-label="取消选择" onClick={() => setSelected([])}><X size={15} /></button>
          </div>}
        </div>
        <div className="jobs-table">
          <div className="job-row header">
            {!!available.length && <input type="checkbox" aria-label="全选本页可处理记录" disabled={busy} checked={allChecked}
              ref={el => { if (el) el.indeterminate = selected.length > 0 && !allChecked }}
              onChange={() => setSelected(allChecked ? [] : available)} />}
            <span>编号</span><span>任务与说明</span><span>状态</span><span>尝试</span><span>更新时间</span>
          </div>
          {groupJobs(items).map(group => {
            const first = group[0]
            const ids = group.map(item => item.id)
            const checked = ids.every(id => selected.includes(id))
            return (
              <div className={checked ? 'job-line checked' : 'job-line'} key={first.id}>
                {selectable(first) && <input type="checkbox" aria-label={`选择任务 ${first.id} 等 ${ids.length} 条记录`} checked={checked} disabled={busy}
                  onChange={() => setSelected(checked ? selected.filter(id => !ids.includes(id)) : [...selected, ...ids])} />}
                <button className="job-row" onClick={() => { setExpanded(group.length === 1 ? ids : []); setDetail(group) }}>
                  <span>#{first.id}</span>
                  <span>{jobTypeLabel(first.type)} {group.length > 1 && `× ${group.length}`}
                    {!first.error && <small>{jobRegistry[first.type as JobType]?.group ?? '其他任务'}</small>}
                    {first.error && <small title={first.error}>{first.error}</small>}</span>
                  <span><StatusBadge status={first.status} /></span>
                  <span>{first.attempts}</span>
                  <span>{formatDateTime(first.updatedAt)}</span>
                </button>
              </div>
            )
          })}
          {!items.length && <p>{filter === 'attention' ? '暂无其他待处理任务' : '暂无任务记录'}</p>}
        </div>
        <div className="toolbar job-tools job-pages">
          <span>共 {total} 条 · 第 {offset / 100 + 1} 页</span>
          <button className="secondary-button compact-button" disabled={!offset || busy} onClick={() => load(filter, offset - 100)}>上一页</button>
          <button className="secondary-button compact-button" disabled={offset + items.length >= total || busy} onClick={() => load(filter, offset + 100)}>下一页</button>
        </div>
      </section>
      <dialog className="job-clean-dialog" aria-labelledby="job-clean-title" ref={cleanup}>
        <div className="section-head">
          <h3 id="job-clean-title">清理任务记录</h3>
          <button className="job-action" disabled={busy} aria-label="关闭清理窗口" onClick={() => cleanup.current?.close()}><X size={17} /></button>
        </div>
        <p>可多选。将永久删除所有页面中所选状态的记录和执行明细，不影响音乐文件或账号授权。</p>
        <label>
          <input type="checkbox" disabled={busy} checked={!!choices.length && chosen.length === choices.length}
            ref={el => { if (el) el.indeterminate = chosen.length > 0 && chosen.length < choices.length }}
            onChange={e => setTargets(e.target.checked ? choices : [])} />
          全选<span>已选 {chosen.length} 项</span>
        </label>
        {choices.map(status => <label key={status}>
          <input name="cleanup-status" type="checkbox" value={status} disabled={busy}
            checked={targets.includes(status)} onChange={e => setTargets(e.target.checked ? [...targets, status] : targets.filter(s => s !== status))} />
          {statusLabel(status)}<span>{count(status)} 条</span>
        </label>)}
        <footer>
          <button className="secondary-button" disabled={busy} onClick={() => cleanup.current?.close()}>取消</button>
          <button className="job-confirm" disabled={busy || !selectedCount} onClick={clearStatus}>
            {busy ? '清理中…' : selectedCount ? `永久清理 ${selectedCount} 条` : '永久清理'}
          </button>
        </footer>
      </dialog>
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
                <div className="toolbar job-tools">{controls([item])}</div>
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
    {report.sources.map(source => <details key={source.label}>
      <summary>{source.label} · {source.quality.toUpperCase()}</summary>
      <dl>
        <div><dt>音频地址</dt><dd>{source.url}</dd></div>
        {source.ekey && <div><dt>解密信息</dt><dd>{source.ekey}</dd></div>}
      </dl>
    </details>)}
    {report.historical && <p>此任务未保存执行明细。</p>}
    {accounts && <strong>执行时记录 · 已检查 {accounts.filter(a => a.result).length} / {accounts.length} 个账号</strong>}
    {report.current && <strong>当前待处理账号 · 仅供排查，非执行时记录</strong>}
    {report.current?.length === 0 && <p>目前没有过期或续期失败的账号。</p>}
    {rows?.map((row, i) => <div className="job-account" key={i}>
      <b>{row.username}</b>
      <span className={['已冻结', '已过期', '续期未完成', '需手动授权'].includes(row.result ?? '') ? 'attention' : ''}>
        {row.result ?? '等待检查'}
        {'detail' in row && row.detail && <small><br />{row.detail}</small>}
      </span>
      {'checkedAt' in row && row.checkedAt && <small>{formatDateTime(row.checkedAt)}</small>}
    </div>)}
    {['queued', 'running'].includes(item.status) && reload}
  </div>
}
