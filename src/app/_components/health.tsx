import { KeyRound, MonitorPlay, Heart, Settings, Workflow, UserRound } from 'lucide-react'
import type { ApiState, HealthStatus, FavoriteStatusSummary } from './api'
import { jobTypeLabel, formatDateTime, formatBytes } from './format'
import { MetricCard, Status } from './shared'

export function HealthPanel({
  health,
  favoriteStatus,
  isAdmin,
  onSyncFavorites,
  onOpenConfig,
  onOpenJobs,
}: {
  health: HealthStatus
  favoriteStatus: ApiState<FavoriteStatusSummary>
  isAdmin: boolean
  onSyncFavorites: () => void
  onOpenConfig: () => void
  onOpenJobs: () => void
}) {
  const cacheEntries = Object.entries(health.resourceCache.byType)
  const archiveJob = health.sync.jobs.archive_track ?? emptyJobMetrics()
  const embySyncJob = health.sync.jobs.sync_emby_track ?? emptyJobMetrics()
  const tagJob = health.sync.jobs.tag_track_file ?? emptyJobMetrics()
  const hasJobPressure = archiveJob.failed + embySyncJob.failed + tagJob.failed > 0
  const hasQueuedJobs = archiveJob.queued + embySyncJob.queued + tagJob.queued > 0
  const accountLabel = health.account.qqNickname ?? (health.account.qqUin ? `QQ ${health.account.qqUin}` : '未登录')
  const pipelineTone = hasJobPressure ? 'bad' : hasQueuedJobs ? 'warn' : 'ok'
  return (
    <div className="ops-layout">
      <section className={health.ok ? 'status-banner ok' : 'status-banner attention'}>
        <div>
          <h3>{health.ok ? '运行正常' : '需要处理'}</h3>
          <p>更新于 {formatDateTime(health.checkedAt)}</p>
        </div>
        <div className="toolbar">
          {!health.account.embyConfigured || !health.account.webdavConfigured || health.account.qqAuthState !== 'active'
            ? <button className="secondary-button compact-button" onClick={onOpenConfig}><Settings size={15} />配置</button>
            : null}
          {isAdmin && hasJobPressure ? <button className="secondary-button compact-button" onClick={onOpenJobs}><Workflow size={15} />任务</button> : null}
        </div>
      </section>

      <section className="metric-grid">
        <MetricCard icon={UserRound} label="QQ 授权" value={qqAuthLabel(health.account.qqAuthState)} detail={accountLabel} tone={health.account.qqAuthState === 'active' ? 'ok' : 'bad'} />
        <MetricCard icon={KeyRound} label="音源" value={health.config.missing.length ? '未配置' : '可用'} detail={health.config.missing.length ? '请检查设置' : undefined} tone={health.config.missing.length ? 'bad' : 'ok'} />
        <MetricCard icon={MonitorPlay} label="Emby" value={health.account.embyConfigured ? '已连接' : '未连接'} detail={health.account.webdavConfigured ? '存储已连接' : undefined} tone={health.account.embyConfigured ? health.account.webdavConfigured ? 'ok' : 'warn' : 'warn'} />
        <MetricCard icon={Workflow} label="任务" value={pipelineLabel(pipelineTone)} detail={`${archiveJob.queued + embySyncJob.queued + tagJob.queued} 等待 · ${archiveJob.failed + embySyncJob.failed + tagJob.failed} 失败`} tone={pipelineTone} />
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
              <span>Emby</span>
              <strong>{health.account.embyConfigured ? '已连接' : '未连接'}</strong>
            </div>
            <div>
              <span>WebDAV</span>
              <strong>{health.account.webdavConfigured ? '已连接' : '未连接'}</strong>
            </div>
          </div>
        </article>

        <article>
          <div className="section-head compact-head">
            <h3>同步任务</h3>
            {isAdmin ? <button className="secondary-button compact-button" onClick={onOpenJobs}><Workflow size={15} />任务</button> : null}
          </div>
          <div className="status-table">
            <JobMetricRow label="歌曲归档" metrics={archiveJob} />
            <JobMetricRow label="Emby 同步" metrics={embySyncJob} />
            <JobMetricRow label="标签整理" metrics={tagJob} />
            <div>
              <span>近 7 天上传</span>
              <strong>{health.sync.webdav.uploaded + health.sync.webdav.skippedExisting}</strong>
              <small>{health.sync.webdav.uploaded} 上传 · {health.sync.webdav.skippedExisting} 已存在</small>
            </div>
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
          <div className="section-head compact-head">
            <h3>收藏同步</h3>
            <button className="secondary-button compact-button" onClick={onSyncFavorites} disabled={favoriteStatus.loading}>
              <Heart size={15} />同步收藏
            </button>
          </div>
          <Status state={favoriteStatus} />
          <div className="status-table">
            <div>
              <span>QQ 收藏</span>
              <strong>{favoriteStatus.data?.qqTotal ?? '-'}</strong>
            </div>
            <div>
              <span>Emby 收藏</span>
              <strong>{health.account.embyConfigured ? favoriteStatus.data?.embyTotal ?? '-' : '不适用'}</strong>
            </div>
            <div>
              <span>等待同步</span>
              <strong>{health.favorites.pendingCount}</strong>
            </div>
            <div>
              <span>同步失败</span>
              <strong>{health.favorites.failedCount}</strong>
              <small>{health.favorites.failedCount ? '请查看任务' : '无需处理'}</small>
            </div>
          </div>
        </article>

        <article>
          <h3>音频缓存</h3>
          <div className="status-table">
            <div>
              <span>全部音频</span>
              <strong>{health.audioCache.total}</strong>
              <small>{formatBytes(health.audioCache.totalBytes)}</small>
            </div>
            {['flac', '320k', '128k'].map(quality => {
              const item = health.audioCache.byQuality[quality]
              return (
                <div key={quality}>
                  <span>{qualityLabel(quality)}</span>
                  <strong>{item?.total ?? 0}</strong>
                  <small>{formatBytes(item?.bytes ?? 0)} · 可用 {item?.byStatus.ready ?? 0} · 失败 {item?.byStatus.failed ?? 0}</small>
                </div>
              )
            })}
            <div>
              <span>歌词 / 封面</span>
              <strong>{health.audioCache.lyrics + health.audioCache.covers}</strong>
              <small>{health.audioCache.lyrics} 份歌词 · {health.audioCache.covers} 张封面</small>
            </div>
            <div>
              <span>异常缓存</span>
              <strong>{health.audioCache.failed + health.audioCache.missing}</strong>
              <small>{health.audioCache.failed} 失败 · {health.audioCache.missing} 丢失</small>
            </div>
          </div>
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
                <span>曲库</span>
                <strong>{String(health.database.tracks ?? 0)}</strong>
                <small>{health.database.trackFiles ?? 0} 个文件 · {health.database.playEvents ?? 0} 次播放</small>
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

function emptyJobMetrics() {
  return { total: 0, queued: 0, running: 0, completed: 0, failed: 0 }
}

function qqAuthLabel(status: HealthStatus['account']['qqAuthState']): string {
  if (status === 'active') return '有效'
  if (status === 'expired') return '已过期'
  return '未登录'
}

function pipelineLabel(tone: 'ok' | 'warn' | 'bad'): string {
  if (tone === 'bad') return '有失败'
  if (tone === 'warn') return '有等待'
  return '正常'
}

function qualityLabel(quality: string): string {
  if (quality === 'flac') return '无损 FLAC'
  if (quality === '320k') return '高品质 320k'
  if (quality === '128k') return '标准 128k'
  return quality
}

function cacheDirectoryLabel(key: string): string {
  if (key === 'dataDir') return '数据目录'
  if (key === 'stagingDir') return '暂存目录'
  if (key === 'inboxDir') return '入库目录'
  if (key === 'musicDir') return '音乐目录'
  return key
}

function resourceLabel(type: string): string {
  if (type === 'image') return '图片'
  if (type === 'audio') return '音频'
  if (type === 'lyrics') return '歌词'
  return type
}
