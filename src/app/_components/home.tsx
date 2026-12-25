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
  accountRefresh,
  onOpenConfig,
  onRefreshQQAuthorization,
}: {
  account: AccountState
  connection: ConnectionInfo
  playerPath: string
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
          <h2>在浏览器里听歌</h2>
          <p>ampcast 默认通过 OpenSubsonic 连接当前账号。遇到兼容问题，可切换到 Emby。</p>
        </div>
        <div className="toolbar">
          <a className="primary-link" href={playerPath} target="_blank" rel="noreferrer"><ExternalLink size={16} />打开 ampcast</a>
          <a className="secondary-button" href={playerPath + '?service=emby'} target="_blank" rel="noreferrer">使用 Emby</a>
        </div>
      </section>
      <section className="connect-panel">
        <div className="section-head">
          <h3>连接其他客户端</h3>
          <button className="secondary-button compact-button" onClick={onOpenConfig}><Settings size={15} />管理</button>
        </div>
        <div className="connection-copy-grid">
          <InfoCard icon={Link2} title="服务器根地址" value={connection.server || '-'} copyValue={connection.server} />
          <InfoCard icon={UserRound} title="用户名" value={connection.username || '-'} copyValue={connection.username} />
          <InfoCard icon={KeyRound} title="播放器密码" value={maskedSecret(connection.password)} copyValue={connection.password} />
        </div>
        <p className="protocol-note">
          选择 <strong>OpenSubsonic</strong> 或 <strong>Subsonic</strong>，填写上面的根地址，无需追加 /rest。
          Emby 客户端使用同一地址和播放器密码。请通过 HTTPS 连接。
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
          <h3>客户端官网</h3>
        </div>
        <div className="player-support-grid">
          {playerRecommendations.map(player => (
            <a className="player-card" href={player.href} target="_blank" rel="noreferrer" key={player.name}>
              <span>{player.platform}</span>
              <strong>{player.name}</strong>
            </a>
          ))}
        </div>
      </section>
    </div>
  )
}
