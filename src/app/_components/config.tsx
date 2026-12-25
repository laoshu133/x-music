import { useState } from 'react'
import { Eye, EyeOff, Workflow } from 'lucide-react'
import type { ApiState, ConfigDraft, AccountEmbyConfig, IncrementalEmbySyncResult, ConnectionInfo } from './api'
import { CopyButton, IconButton, Status } from './shared'

export function ConfigPanel({
  draft,
  embyConfig,
  connection,
  passwordDraft,
  embyDsnDraft,
  embyWebdavDraft,
  embyProxyTimeoutDraft,
  incrementalSync,
  showSyncPrompt,
  onChange,
  onPasswordChange,
  onEmbyDsnChange,
  onEmbyWebdavChange,
  onEmbyProxyTimeoutChange,
  onSave,
  onIncrementalSync,
  onDismissSyncPrompt,
  loading,
}: {
  draft: ConfigDraft
  embyConfig: ApiState<AccountEmbyConfig>
  connection: ConnectionInfo
  passwordDraft: string
  embyDsnDraft: string
  embyWebdavDraft: string
  embyProxyTimeoutDraft: string
  incrementalSync: ApiState<IncrementalEmbySyncResult>
  showSyncPrompt: boolean
  onChange: (value: ConfigDraft) => void
  onPasswordChange: (value: string) => void
  onEmbyDsnChange: (value: string) => void
  onEmbyWebdavChange: (value: string) => void
  onEmbyProxyTimeoutChange: (value: string) => void
  onSave: () => void
  onIncrementalSync: () => void
  onDismissSyncPrompt: () => void
  loading: boolean
}) {
  const patch = (value: Partial<ConfigDraft>) => onChange({ ...draft, ...value })
  const [showPassword, setShowPassword] = useState(false)
  return (
    <div className="config-grid">
      <section>
        <h3>Emby / Subsonic 连接信息</h3>
        <dl className="connection-list">
          <div>
            <dt>服务器根地址</dt>
            <dd><span>{connection.server || '-'}</span><CopyButton value={connection.server} label="复制地址" iconOnly /></dd>
          </div>
          <div>
            <dt>用户名</dt>
            <dd><span>{connection.username || '-'}</span><CopyButton value={connection.username} label="复制用户名" iconOnly /></dd>
          </div>
          <div>
            <dt>共用播放器密码</dt>
            <dd>
              <input
                type={showPassword ? 'text' : 'password'}
                value={passwordDraft}
                onChange={event => onPasswordChange(event.target.value)}
                placeholder="请输入密码"
              />
              <span className="inline-actions">
                <IconButton label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword(value => !value)} disabled={!passwordDraft}>
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </IconButton>
                <CopyButton value={passwordDraft} label="复制密码" iconOnly />
              </span>
            </dd>
          </div>
        </dl>
        <p className="protocol-note">Subsonic 1.16.1 支持盐值令牌和密码登录。更改后，请在两种协议的客户端更新密码。</p>
        <Status state={embyConfig} />
      </section>
      <section>
        <h3>Emby</h3>
        <dl className="connection-list">
          <div>
            <dt>服务器地址</dt>
            <dd>
              <input
                type="url"
                value={embyDsnDraft}
                onChange={event => onEmbyDsnChange(event.target.value)}
                placeholder="请输入 Emby 服务器地址"
              />
            </dd>
          </div>
          <div>
            <dt>WebDAV 存储</dt>
            <dd>
              <input
                type="url"
                value={embyWebdavDraft}
                onChange={event => onEmbyWebdavChange(event.target.value)}
                placeholder="请输入 WebDAV 地址"
              />
            </dd>
          </div>
          <div>
            <dt>连接超时</dt>
            <dd>
              <input
                type="number"
                min="1000"
                step="1000"
                value={embyProxyTimeoutDraft}
                onChange={event => onEmbyProxyTimeoutChange(event.target.value)}
              />
            </dd>
          </div>
        </dl>
      </section>
      <section>
        <h3>QQ 音乐</h3>
        <label className="check-row">
          <input type="checkbox" checked={draft.qqEnabled} onChange={event => patch({ qqEnabled: event.target.checked })} />
          <span>启用 QQ 音乐</span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={draft.qqSyncFavorites} onChange={event => patch({ qqSyncFavorites: event.target.checked })} />
          <span>同步我的收藏</span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={draft.qqSyncPlaylists} onChange={event => patch({ qqSyncPlaylists: event.target.checked })} />
          <span>同步歌单</span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={draft.qqSyncPlayHistory} onChange={event => patch({ qqSyncPlayHistory: event.target.checked })} />
          <span>同步播放历史</span>
        </label>
        {showSyncPrompt ? (
          <div className="sync-prompt">
            <p>Emby 已连接，可以开始同步。</p>
            <div className="toolbar">
              <button className="secondary-button compact-button" onClick={onDismissSyncPrompt}>稍后</button>
              <button className="compact-button" onClick={onIncrementalSync} disabled={incrementalSync.loading}><Workflow size={15} />立即同步</button>
            </div>
          </div>
        ) : null}
        <div className="toolbar">
          <button className="secondary-button compact-button" onClick={onIncrementalSync} disabled={incrementalSync.loading || !embyDsnDraft.trim()}>
            <Workflow size={15} />立即同步
          </button>
        </div>
        <Status state={incrementalSync} />
      </section>
      <div className="form-actions">
        <button onClick={onSave} disabled={loading}>保存配置</button>
      </div>
    </div>
  )
}
