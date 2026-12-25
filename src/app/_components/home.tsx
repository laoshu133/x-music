import { useEffect, useRef, useState } from 'react'
import { ExternalLink, KeyRound, Link2, LogOut, RefreshCw, Settings, UserRound } from 'lucide-react'
import type { ApiState, AccountState, AccountRefreshResult, ConnectionInfo } from './api'
import { formatDateTime, maskedSecret } from './format'
import { InfoCard, Status } from './shared'

const playerRecommendations = [
  { name: 'TrackFerry', platform: 'Subsonic · NAS', href: 'https://github.com/madrays/trackferry' },
  { name: 'Symfonium', platform: 'Subsonic · Android', href: 'https://symfonium.app/' },
  { name: 'Amperfy', platform: 'Subsonic · iOS / macOS', href: 'https://github.com/BLeeEZ/amperfy' },
  { name: 'Feishin', platform: 'Subsonic · Desktop', href: 'https://github.com/jeffvli/feishin' },
  { name: 'ampcast', platform: 'Web / Desktop', href: 'https://ampcast.app/' },
  { name: '箭头音乐', platform: 'iOS / Android', href: 'https://cn.amcfy.com/' },
  { name: '音流', platform: 'iOS / Android / Desktop', href: 'https://music.aqzscn.cn/' },
  { name: 'VutronMusic', platform: 'Windows / macOS / Linux', href: 'https://github.com/stark81/VutronMusic' },
]

export function AccountSummary({ account, avatarUrl, onLogout }: { account: AccountState; avatarUrl?: string; onLogout: () => void }) {
  const displayName = account.qq?.nickname ?? account.username ?? '-'
  const [menuOpen, setMenuOpen] = useState(false)
  const panelRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const closeMenu = (event: MouseEvent) => {
      if (panelRef.current?.contains(event.target as Node)) return
      setMenuOpen(false)
    }
    window.addEventListener('mousedown', closeMenu)
    return () => window.removeEventListener('mousedown', closeMenu)
  }, [menuOpen])

  return (
    <section className="account-panel" ref={panelRef}>
      <div className="section-head">
        <h3>帐号</h3>
        <button className="ghost-button" onClick={onLogout}><LogOut size={16} />登出</button>
      </div>
      <div className="account-summary">
        <button className="account-avatar-button" onClick={() => setMenuOpen(value => !value)} aria-label="帐号菜单" aria-expanded={menuOpen}>
          {avatarUrl ? <img src={avatarUrl} alt="" /> : <span className="avatar-placeholder">{account.username?.slice(0, 2).toUpperCase() ?? 'XM'}</span>}
        </button>
        <dl className="account-facts">
          <div><dt>用户名</dt><dd>{account.username ?? '-'}</dd></div>
          <div><dt>QQ</dt><dd>{account.qq?.uin ?? '-'}</dd></div>
        </dl>
      </div>
      {menuOpen ? (
        <div className="account-popover" role="menu">
          <dl>
            <div><dt>QQ 昵称</dt><dd>{displayName}</dd></div>
            <div><dt>QQ</dt><dd>{account.qq?.uin ?? '-'}</dd></div>
          </dl>
          <button className="ghost-button" onClick={onLogout} role="menuitem"><LogOut size={16} />登出</button>
        </div>
      ) : null}
    </section>
  )
}

export function HomePanel({
  account,
  connection,
  playerPath,
  ampcastOfficialUrl,
  accountRefresh,
  onOpenConfig,
  onRefreshQQAuthorization,
}: {
  account: AccountState
  connection: ConnectionInfo
  playerPath: string
  ampcastOfficialUrl: string
  accountRefresh: ApiState<AccountRefreshResult>
  onOpenConfig: () => void
  onRefreshQQAuthorization: () => void
}) {
  const accessTokenExpiresAt = accountRefresh.data?.accessTokenExpiresAt
    ?? accountRefresh.data?.account?.qq?.accessTokenExpiresAt
    ?? account.qq?.accessTokenExpiresAt
  const lastRefreshedAt = accountRefresh.data?.refreshedAt
    ?? accountRefresh.data?.account?.qq?.musickeyCreatedAt
    ?? account.qq?.musickeyCreatedAt

  return (
    <div className="home-layout">
      <section className="home-banner">
        <div className="home-banner-copy">
          <h2>一个曲库，连接 Emby 和 Subsonic</h2>
          <p>在常用播放器里浏览本地曲库，搜索 QQ 音乐，管理自己的歌单和收藏。</p>
        </div>
        <div className="toolbar">
          <a className="primary-link" href={playerPath} target="_blank" rel="noreferrer"><ExternalLink size={16} />打开播放器</a>
          <button className="secondary-button" onClick={onOpenConfig}><Settings size={16} />设置</button>
        </div>
      </section>
      <section className="connect-panel">
        <div className="section-head">
          <h3>连接播放器</h3>
          <button className="secondary-button compact-button" onClick={onOpenConfig}><Settings size={15} />管理</button>
        </div>
        <div className="connection-copy-grid">
          <InfoCard icon={Link2} title="Emby / Subsonic 服务器地址" value={connection.server || '-'} copyValue={connection.server} />
          <InfoCard icon={UserRound} title="用户名" value={connection.username || '-'} copyValue={connection.username} />
          <InfoCard icon={KeyRound} title="播放器密码" value={maskedSecret(connection.password)} copyValue={connection.password} />
        </div>
        <p className="protocol-note">
          在 TrackFerry、Symfonium、Amperfy 或 Feishin 中选择 <strong>Subsonic</strong>，填入上面的根地址、用户名和播放器密码。
          客户端自动生成盐值令牌，无需添加 /rest。
        </p>
      </section>
      <section className="connect-panel">
        <div className="section-head">
          <h3>QQ 授权</h3>
          <button className="secondary-button compact-button auth-refresh-button" onClick={onRefreshQQAuthorization} disabled={accountRefresh.loading}>
            <RefreshCw className={accountRefresh.loading ? 'spin' : undefined} size={15} />
            刷新授权
          </button>
        </div>
        <div className="status-table">
          <div>
            <span>上次刷新</span>
            <strong>{lastRefreshedAt ? formatDateTime(lastRefreshedAt) : '-'}</strong>
          </div>
          <div>
            <span>有效期</span>
            <strong>{accessTokenExpiresAt ? formatDateTime(accessTokenExpiresAt) : '未知'}</strong>
          </div>
        </div>
        <Status state={accountRefresh} />
      </section>
      <section className="connect-panel">
        <div className="section-head">
          <h3>其他播放器</h3>
        </div>
        <div className="player-support-grid">
          {playerRecommendations.map(player => (
            <a className="player-card" href={player.name === 'ampcast' ? ampcastOfficialUrl : player.href} target="_blank" rel="noreferrer" key={player.name}>
              <span>{player.platform}</span>
              <strong>{player.name}</strong>
            </a>
          ))}
        </div>
      </section>
    </div>
  )
}
