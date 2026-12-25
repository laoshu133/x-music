import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { ApiState, ConfigDraft, AccountEmbyConfig, ConnectionInfo } from './api'
import { CopyButton, IconButton, Status } from './shared'

export function ConfigPanel({
  isAdmin,
  draft,
  embyConfig,
  connection,
  passwordDraft,
  webdavDraft,
  onChange,
  onPasswordChange,
  onWebdavChange,
  onSave,
  loading,
}: {
  isAdmin: boolean
  draft: ConfigDraft
  embyConfig: ApiState<AccountEmbyConfig>
  connection: ConnectionInfo
  passwordDraft: string
  webdavDraft: string
  onChange: (value: ConfigDraft) => void
  onPasswordChange: (value: string) => void
  onWebdavChange: (value: string) => void
  onSave: () => void
  loading: boolean
}) {
  const patch = (value: Partial<ConfigDraft>) => onChange({ ...draft, ...value })
  const [showPassword, setShowPassword] = useState(false)
  return (
    <div className="config-grid">
      <section>
        <h3>OpenSubsonic / Emby 连接信息</h3>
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
        <p className="protocol-note">两种协议共用根地址和播放器密码。OpenSubsonic 可直接访问本地曲库，Emby 和未归档的 QQ 歌曲需要有效的 QQ 授权。改密后请重新连接播放器。</p>
        <Status state={embyConfig} />
      </section>
      <section>
        <h3>WebDAV 存储</h3>
        <dl className="connection-list">
          <div>
            <dt>音乐目录地址</dt>
            <dd>
              <input
                type="url"
                value={webdavDraft}
                onChange={event => onWebdavChange(event.target.value)}
                placeholder="https://user:password@host/dav/music"
              />
            </dd>
          </div>
        </dl>
        <p className="protocol-note">填写可写的 WebDAV 目录。归档后的歌曲、歌词和封面会存入此目录。留空可关闭远端存储。</p>
      </section>
      {isAdmin && <section>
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
      </section>}
      <div className="form-actions">
        <button onClick={onSave} disabled={loading}>保存配置</button>
      </div>
    </div>
  )
}
