import { KeyRound, MonitorPlay, Settings, Workflow, UserRound } from 'lucide-react'
import type { HealthStatus } from './api'
import { jobTypeLabel, formatDateTime, formatBytes } from './format'
import { MetricCard } from './shared'

export function HealthPanel({
  health,
  isAdmin,
  onAuthorize,
  onOpenConfig,
  onOpenJobs,
}: {
  health: HealthStatus
  isAdmin: boolean
  onAuthorize: () => void
  onOpenConfig: () => void
  onOpenJobs: () => void
}) {
  const expired = health.account.qqAuthState === 'expired'
  const needsAuth = health.account.qqAuthState !== 'active'
  const cacheEntries = Object.entries(health.resourceCache.byType)
  const hasJobPressure = health.jobs.failed > 0
  const hasQueuedJobs = health.jobs.queued > 0
  const accountLabel = health.account.qqNickname ?? (health.account.qqUin ? `QQ ${health.account.qqUin}` : '未登录')
  const pipelineTone = hasJobPressure ? 'bad' : hasQueuedJobs || health.jobs.warnings > 0 ? 'warn' : 'ok'
  return (
    <div className="ops-layout">
      <section className={health.ok && !needsAuth ? 'status-banner ok' : 'status-banner attention'}>
        <div>
          <h3>{expired ? 'QQ 音乐授权已冻结' : needsAuth ? '请绑定 QQ 音乐' : health.ok ? '运行正常' : '需要处理'}</h3>
          <p>更新于 {formatDateTime(health.checkedAt)}</p>
        </div>
        <div className="toolbar">
          {needsAuth && <button className="primary-button compact-button" onClick={onAuthorize}>{expired ? '重新授权' : '绑定 QQ 音乐'}</button>}
          {!health.account.webdavConfigured
            ? <button className="secondary-button compact-button" onClick={onOpenConfig}><Settings size={15} />配置</button>
            : null}
          {isAdmin && hasJobPressure ? <button className="secondary-button compact-button" onClick={onOpenJobs}><Workflow size={15} />任务</button> : null}
        </div>
      </section>

      <section className="metric-grid">
        <MetricCard icon={UserRound} label="QQ 授权" value={qqAuthLabel(health.account.qqAuthState)} detail={health.account.accessTokenExpiresAt ? formatDateTime(health.account.accessTokenExpiresAt) + ' 到期' : accountLabel} tone={health.account.qqAuthState === 'active' ? 'ok' : 'bad'} />
        <MetricCard icon={KeyRound} label="音源" value={health.config.missing.length ? '未配置' : '可用'} detail={health.config.missing.length ? '请检查设置' : undefined} tone={health.config.missing.length ? 'bad' : 'ok'} />
        <MetricCard icon={MonitorPlay} label="WebDAV 存储" value={health.account.webdavConfigured ? '已配置' : '未配置'} detail={health.account.webdavConfigured ? '歌曲、歌词和封面' : '未开启自动转存'} tone="ok" />
        <MetricCard icon={Workflow} label="任务" value={pipelineLabel(pipelineTone)} detail={`${health.jobs.queued} 等待 · ${health.jobs.failed} 失败 · ${health.jobs.warnings} 告警`} tone={pipelineTone} />
      </section>

      <section className="ops-grid">
        <article>
          <div className="section-head compact-head">
            <h3>帐号</h3>
            <button className="secondary-button compact-button" onClick={onOpenConfig}>
              <Settings size={15} />管理
            </button>
          </div>
          <div className="status-table">
            <div>
              <span>QQ 用户</span>
              <strong>{accountLabel}</strong>
            </div>
            <div>
              <span>播放器用户名</span>
              <strong>{health.account.embyGatewayUsername ?? '-'}</strong>
            </div>
            <div>
              <span>WebDAV</span>
              <strong>{health.account.webdavConfigured ? '已配置' : '未配置'}</strong>
            </div>
          </div>
        </article>

        <article>
          <div className="section-head compact-head">
            <h3>后台任务</h3>
            {isAdmin ? <button className="secondary-button compact-button" onClick={onOpenJobs}><Workflow size={15} />任务</button> : null}
          </div>
          <div className="status-table">
            {Object.entries(health.sync.jobs).map(([type, metrics]) =>
              <JobMetricRow key={type} label={jobTypeLabel(type)} metrics={metrics} />)}
          </div>
          {health.sync.recentFailures.length ? (
            <div className="failure-list">
              {health.sync.recentFailures.map(item => (
                <button key={item.id} className="failure-row" onClick={onOpenJobs}>
                  <span>#{item.id} {jobTypeLabel(item.type)}</span>
                  <small>{item.error || '未知错误'} · {formatDateTime(item.updatedAt)}</small>
                </button>
              ))}
            </div>
          ) : null}
        </article>

        <article>
          <h3>资源缓存</h3>
          <div className="status-table">
            <div>
              <span>全部资源</span>
              <strong>{health.resourceCache.total}</strong>
              <small>{formatBytes(health.resourceCache.totalBytes)}</small>
            </div>
            {cacheEntries.length ? cacheEntries.map(([type, item]) => (
              <div key={type}>
                <span>{resourceLabel(type)}</span>
                <strong>{item.count}</strong>
                <small>{formatBytes(item.bytes)}</small>
              </div>
            )) : <p>暂无缓存</p>}
          </div>
        </article>

        {isAdmin ? (
          <article>
            <h3>系统存储</h3>
            <div className="status-table">
              <div>
                <span>歌曲元数据</span>
                <strong>{String(health.database.tracks ?? 0)}</strong>
                <small>{health.database.playEvents ?? 0} 次播放</small>
              </div>
              {Object.entries(health.cache).map(([key, item]) => (
                <div key={key}>
                  <span>{cacheDirectoryLabel(key)}</span>
                  <strong>{item.writable ? '可写' : '异常'}</strong>
                  <small>{item.path}</small>
                </div>
              ))}
            </div>
          </article>
        ) : null}
      </section>
    </div>
  )
}

function JobMetricRow({
  label,
  metrics,
}: {
  label: string
  metrics: { total: number; queued: number; running: number; completed: number; failed: number }
}) {
  return (
    <div>
      <span>{label}</span>
      <strong>{metrics.total}</strong>
      <small>{metrics.queued} 等待 · {metrics.running} 运行 · {metrics.failed} 失败</small>
    </div>
  )
}

function qqAuthLabel(status: HealthStatus['account']['qqAuthState']): string {
  if (status === 'active') return '有效'
  if (status === 'expired') return '已冻结'
  return '未绑定'
}

function pipelineLabel(tone: 'ok' | 'warn' | 'bad'): string {
  if (tone === 'bad') return '有失败'
  if (tone === 'warn') return '有等待'
  return '正常'
}

function cacheDirectoryLabel(key: string): string {
  if (key === 'dataDir') return '数据目录'
  if (key === 'stagingDir') return '暂存目录'
  return key
}

function resourceLabel(type: string): string {
  if (type === 'image') return '图片'
  if (type === 'audio') return '音频'
  if (type === 'lyrics') return '歌词'
  return type
}
