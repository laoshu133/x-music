import { useState } from 'react'
import { Activity, CheckCircle2, RefreshCw, Workflow } from 'lucide-react'
import type { JobsResult, JobItem } from './api'
import { jobTypeLabel, formatDateTime } from './format'
import { MetricCard, StatusBadge, statusLabel } from './shared'

export function JobsPanel({ jobs }: { jobs: JobsResult }) {
  const [selectedJob, setSelectedJob] = useState<JobItem | null>(null)
  return (
    <div className="jobs-layout">
      <section className="metric-grid">
        <MetricCard icon={Workflow} label="全部" value={String(jobs.summary.total)} tone="ok" />
        <MetricCard icon={RefreshCw} label="等待" value={String(jobs.summary.queued)} detail={`${jobs.summary.running} 进行中`} tone={jobs.summary.queued ? 'warn' : 'ok'} />
        <MetricCard icon={CheckCircle2} label="已完成" value={String(jobs.summary.completed)} tone="ok" />
        <MetricCard icon={Activity} label="失败" value={String(jobs.summary.failed)} detail={jobs.summary.failed ? '需要处理' : undefined} tone={jobs.summary.failed ? 'bad' : 'ok'} />
      </section>

      <section className="jobs-table">
        <div className="job-row header">
          <span>编号</span>
          <span>类型</span>
          <span>状态</span>
          <span>尝试</span>
          <span>更新时间</span>
        </div>
        {jobs.items.map(job => (
          <button className={`job-row ${selectedJob?.id === job.id ? 'active' : ''}`} key={job.id} onClick={() => setSelectedJob(job)}>
            <span>#{job.id}</span>
            <span>{jobTypeLabel(job.type)}</span>
            <span><StatusBadge status={job.status} /></span>
            <span>{job.attempts}</span>
            <span>{formatDateTime(job.updatedAt)}</span>
          </button>
        ))}
        {!jobs.items.length ? <p>暂无任务记录</p> : null}
      </section>
      {selectedJob ? <JobDetailDialog job={selectedJob} onClose={() => setSelectedJob(null)} /> : null}
    </div>
  )
}

function JobDetailDialog({ job, onClose }: { job: JobItem; onClose: () => void }) {
  return (
    <div className="dialog-backdrop" role="presentation" onClick={onClose}>
      <section className="job-detail dialog-panel" role="dialog" aria-modal="true" aria-labelledby="job-detail-title" onClick={event => event.stopPropagation()}>
        <div className="section-head">
          <h3 id="job-detail-title">任务 #{job.id}</h3>
          <button className="secondary-button compact-button" onClick={onClose}>关闭</button>
        </div>
        <dl className="connection-list">
          <div><dt>类型</dt><dd><span>{jobTypeLabel(job.type)}</span></dd></div>
          <div><dt>状态</dt><dd><span>{statusLabel(job.status)}</span></dd></div>
          <div><dt>尝试次数</dt><dd><span>{job.attempts}</span></dd></div>
          <div><dt>创建时间</dt><dd><span>{formatDateTime(job.createdAt)}</span></dd></div>
          <div><dt>更新时间</dt><dd><span>{formatDateTime(job.updatedAt)}</span></dd></div>
        </dl>
        {job.error ? <p className="status error">{job.error}</p> : null}
        <details className="job-payload">
          <summary>详细信息</summary>
          <pre>{JSON.stringify(job.payload, null, 2)}</pre>
        </details>
      </section>
    </div>
  )
}
