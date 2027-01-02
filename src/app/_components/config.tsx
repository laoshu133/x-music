import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { ApiState, AccountEmbyConfig, ConnectionInfo } from './api'
import { CopyButton, IconButton, Status } from './shared'

export function ConfigPanel({
  embyConfig,
  connection,
  passwordDraft,
  webdavDraft,
  onPasswordChange,
  onWebdavChange,
  onSave,
  loading,
}: {
  embyConfig: ApiState<AccountEmbyConfig>
  connection: ConnectionInfo
  passwordDraft: string
  webdavDraft: string
  onPasswordChange: (value: string) => void
  onWebdavChange: (value: string) => void
  onSave: () => void
  loading: boolean
}) {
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
            <dt>播放器密码</dt>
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
        <p className="protocol-note">Emby 和 Subsonic 共用这组凭据。修改密码后，请在各客户端更新密码。</p>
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
        <p className="protocol-note">播放过半后自动转存歌曲，补齐歌词和封面。已有 MP3 仅升级到 FLAC。留空可关闭转存，已有文件会保留。</p>
      </section>
      <div className="form-actions">
        <button onClick={onSave} disabled={loading}>保存配置</button>
      </div>
    </div>
  )
}
