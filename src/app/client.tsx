'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentType } from 'react'
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Home,
  Menu,
  MonitorPlay,
  RefreshCw,
  Trash2,
  Settings,
  Workflow,
  UsersRound,
  X,
} from 'lucide-react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  type ApiState,
  emptyState,
  type AccountState,
  type AccountRefreshResult,
  type LoginQrState,
  type LoginQrPhase,
  type UserAvatarResult,
  type AdminConfig,
  type HealthStatus,
  type FavoriteStatusSummary,
  type FavoriteStatusSyncResult,
  type JobsResult,
  type UsersResult,
  type ConfigDraft,
  type AccountEmbyConfig,
  type IncrementalEmbySyncResult,
  type ConnectionInfo,
  ApiError,
  fetchJson,
} from './_components/api'
import { UsersPanel } from './_components/users'
import { AccountSummary, HomePanel } from './_components/home'
import { SystemLoginPage } from './_components/system-login'
import { QQAuthorizationView } from './_components/qq-authorization'
import { ConfigPanel } from './_components/config'
import { HealthPanel } from './_components/health'
import { JobsPanel } from './_components/jobs'
import { IconButton, Status } from './_components/shared'

type View = 'home' | 'player' | 'config' | 'status' | 'users' | 'jobs'

const AMPCAST_OFFICIAL_URL = 'https://ampcast.app/'

const EMBEDDED_PLAYER_AUTO_INIT_PATH = '/@player/auto-init'

const viewMeta: Record<View, { label: string; icon: ComponentType<{ size?: number }> }> = {
  home: { label: '首页', icon: Home },
  player: { label: '播放器', icon: MonitorPlay },
  config: { label: '设置', icon: Settings },
  status: { label: '状态', icon: Activity },
  users: { label: '用户', icon: UsersRound },
  jobs: { label: '任务', icon: Workflow },
}

const views = Object.keys(viewMeta) as View[]

const sidebarCollapsedStorageKey = 'xmusic.sidebarCollapsed'

function parseView(value: string | null): View {
  return value && views.includes(value as View) ? value as View : 'home'
}

function initialSidebarCollapsed() {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(sidebarCollapsedStorageKey) === '1'
  } catch {
    return false
  }
}

function persistSidebarCollapsed(collapsed: boolean) {
  try {
    window.localStorage.setItem(sidebarCollapsedStorageKey, collapsed ? '1' : '0')
  } catch {
    // Some mobile WebViews disable localStorage. Sidebar state is only a preference.
  }
}

export default function MusicClient({ initialAccount }: { initialAccount: AccountState }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const routeView = parseView(searchParams.get('view'))
  const [view, setView] = useState<View>(() => isViewAllowed(routeView, initialAccount) ? routeView : 'home')
  const [cookieText, setCookieText] = useState('')
  const [systemUsername, setSystemUsername] = useState('')
  const [systemPassword, setSystemPassword] = useState('')
  const [systemAuthMode, setSystemAuthMode] = useState<'login' | 'register'>('login')
  const [mobileAuthUrl, setMobileAuthUrl] = useState('')
  const [account, setAccount] = useState<ApiState<AccountState>>({ loading: false, error: '', data: initialAccount })
  const [accountRefresh, setAccountRefresh] = useState<ApiState<AccountRefreshResult>>(emptyState)
  const [loginQr, setLoginQr] = useState<ApiState<LoginQrState>>(emptyState)
  const [loginQrPhase, setLoginQrPhase] = useState<LoginQrPhase>('idle')
  const [avatar, setAvatar] = useState<ApiState<UserAvatarResult>>(emptyState)
  const [accountEmbyConfig, setAccountEmbyConfig] = useState<ApiState<AccountEmbyConfig>>(emptyState)
  const [adminConfig, setAdminConfig] = useState<ApiState<AdminConfig>>(emptyState)
  const [health, setHealth] = useState<ApiState<HealthStatus>>(emptyState)
  const [favoriteStatus, setFavoriteStatus] = useState<ApiState<FavoriteStatusSummary>>(emptyState)
  const [jobs, setJobs] = useState<ApiState<JobsResult>>(emptyState)
  const [users, setUsers] = useState<ApiState<UsersResult>>(emptyState)
  const [message, setMessage] = useState(initialAccount.systemError ? initialAccount.actionable ?? '系统出错，请稍后重试。' : '')
  const [browserOrigin, setBrowserOrigin] = useState('')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed)
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false)
  const [embyPasswordDraft, setEmbyPasswordDraft] = useState('')
  const [embyDsnDraft, setEmbyDsnDraft] = useState('')
  const [embyWebdavDraft, setEmbyWebdavDraft] = useState('')
  const [embyProxyTimeoutDraft, setEmbyProxyTimeoutDraft] = useState('30000')
  const [embyIncrementalSync, setEmbyIncrementalSync] = useState<ApiState<IncrementalEmbySyncResult>>(emptyState)
  const [showEmbySyncPrompt, setShowEmbySyncPrompt] = useState(false)
  const loginQrCheckInFlightRef = useRef(false)
  const navigationRef = useRef<HTMLElement | null>(null)
  const [configDraft, setConfigDraft] = useState<ConfigDraft>({
    qqEnabled: true,
    qqSyncFavorites: true,
    qqSyncPlaylists: true,
    qqSyncPlayHistory: true,
  })

  const embyUrl = browserOrigin
  const mobileAuthorizeUrl = '/auth/mobile/start'
  const ampcastOfficialUrl = useMemo(() => new URL(AMPCAST_OFFICIAL_URL).toString(), [])
  const connectionInfo: ConnectionInfo = {
    server: embyUrl,
    username: accountEmbyConfig.data?.username ?? account.data?.emby?.username ?? '',
    password: accountEmbyConfig.data?.password ?? account.data?.emby?.generatedPassword ?? '',
  }

  const run = async <T,>(setter: (state: ApiState<T>) => void, task: () => Promise<T>) => {
    setter({ loading: true, error: '', data: null })
    try {
      setter({ loading: false, error: '', data: await task() })
    } catch (error) {
      setter({ loading: false, error: error instanceof Error ? error.message : String(error), data: null })
    }
  }

  const loadAccount = async () => {
    setAccount(current => ({ loading: true, error: '', data: current.data }))
    try {
      setAccount({ loading: false, error: '', data: await fetchJson<AccountState>('/api/account') })
    } catch (error) {
      if (error instanceof ApiError && error.code === 'QQ_AUTH_EXPIRED') {
        const actionable = error.actionable ?? '重新完成 QQ 授权登录后再继续使用 XMusic。'
        setMessage(actionable)
        setAccount({
          loading: false,
          error: '',
          data: {
            loggedIn: false,
            actionable,
          },
        })
        return
      }
      setAccount({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: { loggedIn: false },
      })
    }
  }
  const loadAccountEmbyConfig = () => run(s => setAccountEmbyConfig(s), async () => {
    const data = await fetchJson<AccountEmbyConfig>('/api/account/emby')
    setEmbyPasswordDraft(data.password)
    setEmbyDsnDraft(data.dsn ?? data.maskedDsn ?? '')
    setEmbyWebdavDraft(data.sourceWebdavDsn ?? '')
    setEmbyProxyTimeoutDraft(String(data.proxyTimeoutMs ?? 30000))
    return data
  })
  const loadHealth = () => run(s => setHealth(s), async () => {
    const response = await fetch('/api/health')
    const body = await response.json().catch(() => undefined) as HealthStatus | undefined
    if (!body) throw new Error(`Request failed: ${response.status}`)
    return body
  })
  const loadFavoriteStatus = () => run(s => setFavoriteStatus(s), () => fetchJson<FavoriteStatusSummary>('/api/favorites/status'))
  const syncFavoriteStatus = async () => {
    setMessage('')
    setFavoriteStatus({ loading: true, error: '', data: favoriteStatus.data })
    try {
      const result = await fetchJson<FavoriteStatusSyncResult>('/api/favorites/status', { method: 'POST' })
      setFavoriteStatus({ loading: false, error: '', data: { qqTotal: result.qqTotal, embyTotal: result.embyTotal } })
      setMessage(`同步收藏完成：新增 ${result.changed} 首；QQ 源收藏 ${result.qqTotal} 首，Emby 源收藏 ${result.embyTotal} 首`)
      loadHealth()
    } catch (error) {
      setFavoriteStatus({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: favoriteStatus.data,
      })
    }
  }
  const loadJobs = () => run(s => setJobs(s), () => fetchJson<JobsResult>('/api/jobs?limit=100'))
  const clearJobs = async (status: 'failed' | 'completed') => {
    setMessage('')
    setJobs({ loading: true, error: '', data: null })
    try {
      setJobs({
        loading: false,
        error: '',
        data: await fetchJson<JobsResult>(`/api/jobs?status=${status}`, { method: 'DELETE' }),
      })
      setMessage(status === 'failed' ? '已清空失败任务' : '已清空完成任务')
    } catch (error) {
      setJobs({ loading: false, error: error instanceof Error ? error.message : String(error), data: null })
    }
  }
  const loadUsers = () => run(s => setUsers(s), () => fetchJson<UsersResult>('/api/admin/users'))
  const loadAdminConfig = () => run(s => setAdminConfig(s), async () => {
    const data = await fetchJson<AdminConfig>('/api/admin/config')
    setConfigDraft({
      qqEnabled: data.qq.enabled,
      qqSyncFavorites: data.qq.syncFavorites,
      qqSyncPlaylists: data.qq.syncPlaylists,
      qqSyncPlayHistory: data.qq.syncPlayHistory,
    })
    return data
  })

  const login = async () => {
    setMessage('')
    setAccount(current => ({ loading: true, error: '', data: current.data }))
    try {
      const result = await fetchJson<AccountState>('/api/account/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cookie: cookieText, persist: true }),
      })
      setAccount({ loading: false, error: '', data: result })
      setCookieText('')
      await loadAdminConfig()
      await loadAccountEmbyConfig()
    } catch (error) {
      setAccount(current => ({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: current.data,
      }))
    }
  }

  const authenticateSystemAccount = async () => {
    setMessage('')
    const path = systemAuthMode === 'register' ? '/api/auth/register' : '/api/auth/login'
    await run(s => setAccount(s), () => fetchJson<AccountState>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: systemUsername, password: systemPassword }),
    }))
    setSystemPassword('')
  }

  const completeMobileAuthLogin = async () => {
    const value = mobileAuthUrl.trim()
    if (!value) return
    setMessage('')
    setAccount({ loading: true, error: '', data: account.data })
    try {
      const result = await fetchJson<{ isOk: true; message: string; account: AccountState }>('/api/account/mobile/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: value }),
      })
      setMobileAuthUrl('')
      setMessage(result.message)
      setAccount({ loading: false, error: '', data: result.account })
      await loadAdminConfig()
      await loadAccountEmbyConfig()
    } catch (error) {
      setAccount(current => ({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: current.data,
      }))
    }
  }

  const requestLoginQr = () => {
    setMessage('')
    loginQrCheckInFlightRef.current = false
    setLoginQrPhase('idle')
    run(s => setLoginQr(s), () => fetchJson<LoginQrState>('/api/account/qr'))
  }

  const checkLoginQr = async () => {
    const qr = loginQr.data
    if (!qr) return
    if (loginQrCheckInFlightRef.current) return
    loginQrCheckInFlightRef.current = true
    setLoginQrPhase('checking')
    setMessage('')
    try {
      const result = await fetchJson<
      | { isOk: false; refresh: boolean; status?: 'pending' | 'scanned' | 'expired'; message: string; transient?: boolean }
      | { isOk: true; message: string; account: AccountState }
    >('/api/account/qr/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId: qr.attemptId }),
    })

      if (!result.isOk) {
        setLoginQrPhase(result.transient
          ? 'retrying'
          : result.refresh || result.status === 'expired'
            ? 'expired'
            : result.status === 'scanned'
              ? 'scanned'
              : 'active')
        return
      }

      setLoginQr(emptyState())
      setLoginQrPhase('idle')
      setMessage(result.message)
      setAccount({ loading: false, error: '', data: result.account })
      await loadAdminConfig()
      await loadAccountEmbyConfig()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ApiError && error.status >= 500) {
        setMessage('')
        setLoginQrPhase('retrying')
        return
      }
      setMessage(message)
      setLoginQrPhase('error')
      setAccount(current => ({ ...current, loading: false, error: message }))
    } finally {
      loginQrCheckInFlightRef.current = false
    }
  }

  const logout = async () => {
    setMessage('')
    await run(s => setAccount(s), async () => {
      await fetchJson<{ loggedIn: false }>('/api/account', { method: 'DELETE' })
      return { loggedIn: false }
    })
  }

  const refreshQQAuthorization = async () => {
    setMessage('')
    setAccountRefresh({ loading: true, error: '', data: accountRefresh.data })
    try {
      const result = await fetchJson<AccountRefreshResult>('/api/account/refresh', { method: 'POST' })
      setAccountRefresh({ loading: false, error: '', data: result })
      if (result.account) setAccount({ loading: false, error: '', data: result.account })
      setMessage('QQ 授权已刷新')
    } catch (error) {
      setAccountRefresh({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: accountRefresh.data,
      })
    }
  }

  const openView = (next: View) => {
    setMessage('')
    setMobileNavigationOpen(false)
    setView(next)
    router.push(next === 'home' ? '/' : `/?view=${next}`)
    loadViewData(next)
  }

  const loadViewData = (next: View) => {
    if (!isViewAllowed(next, account.data)) return
    if (!account.data?.qq?.authorized && next === 'home') return
    if (next === 'home' || next === 'player' || next === 'config') loadAdminConfig()
    if (next === 'home' || next === 'player' || next === 'config') loadAccountEmbyConfig()
    if (next === 'status') {
      loadHealth()
      loadFavoriteStatus()
    }
    if (next === 'users' && account.data?.isAdmin) loadUsers()
    if (next === 'jobs' && account.data?.isAdmin) loadJobs()
  }

  const saveAdminConfig = async () => {
    setMessage('')
    const password = embyPasswordDraft.trim()
    if (!password) {
      setMessage('请输入播放器密码')
      return
    }
    const payload: Record<string, unknown> = {
      qqEnabled: configDraft.qqEnabled,
      qqSyncFavorites: configDraft.qqSyncFavorites,
      qqSyncPlaylists: configDraft.qqSyncPlaylists,
      qqSyncPlayHistory: configDraft.qqSyncPlayHistory,
    }
    await run(s => setAdminConfig(s), () => fetchJson<AdminConfig>('/api/admin/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))
    await run(s => setAccountEmbyConfig(s), async () => {
      const hadUpstream = Boolean(accountEmbyConfig.data?.dsn)
      const data = await fetchJson<AccountEmbyConfig>('/api/account/emby', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          password,
          dsn: embyDsnDraft,
          sourceWebdavDsn: embyWebdavDraft,
          proxyTimeoutMs: Number(embyProxyTimeoutDraft) || 30000,
        }),
      })
      setEmbyPasswordDraft(data.password)
      setEmbyDsnDraft(data.dsn ?? data.maskedDsn ?? '')
      setEmbyWebdavDraft(data.sourceWebdavDsn ?? '')
      setEmbyProxyTimeoutDraft(String(data.proxyTimeoutMs ?? 30000))
      if (data.syncRecommended || (!hadUpstream && data.dsn)) setShowEmbySyncPrompt(true)
      return data
    })
    setMessage('配置已保存')
  }

  const syncEmbyIncremental = async () => {
    setMessage('')
    setEmbyIncrementalSync({ loading: true, error: '', data: embyIncrementalSync.data })
    try {
      const result = await fetchJson<IncrementalEmbySyncResult>('/api/account/emby/sync', { method: 'POST' })
      setEmbyIncrementalSync({ loading: false, error: '', data: result })
      setShowEmbySyncPrompt(false)
      setMessage(`同步至 Emby 完成：收藏 ${result.favorites.synced}/${result.favorites.attempted}，歌单 ${result.playlists.synced}/${result.playlists.attempted}`)
      loadHealth()
    } catch (error) {
      setEmbyIncrementalSync({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: embyIncrementalSync.data,
      })
    }
  }

  useEffect(() => {
    setBrowserOrigin(window.location.origin)
    void loadAccount()
  }, [])

  useEffect(() => {
    persistSidebarCollapsed(sidebarCollapsed)
  }, [sidebarCollapsed])

  useEffect(() => {
    if (!message || !account.data?.loggedIn) return
    const timer = window.setTimeout(() => {
      setMessage(current => current === message ? '' : current)
    }, 4000)
    return () => window.clearTimeout(timer)
  }, [message, account.data?.loggedIn])

  useEffect(() => {
    const compactNavigation = window.matchMedia?.('(min-width: 641px) and (max-width: 980px)').matches
      ?? (window.innerWidth > 640 && window.innerWidth <= 980)
    if (!compactNavigation) return
    navigationRef.current?.querySelector<HTMLButtonElement>('button.active')?.scrollIntoView({
      block: 'nearest',
      inline: 'center',
    })
  }, [view])

  useEffect(() => {
    if (account.data?.loggedIn && !isViewAllowed(routeView, account.data)) {
      setView('home')
      if (routeView !== 'home') router.replace('/')
      return
    }
    setView(routeView)
    if (account.data?.loggedIn && isViewAllowed(routeView, account.data)) loadViewData(routeView)
  }, [routeView, account.data?.loggedIn, account.data?.qq?.authorized])

  useEffect(() => {
    if (!account.data?.loggedIn) return
    if (!isViewAllowed(view, account.data)) openView('home')
  }, [account.data?.loggedIn, account.data?.qq?.authorized, account.data?.isAdmin, view])

  useEffect(() => {
    if (account.data?.loggedIn && account.data.qq?.authorized) {
      void loadAccountEmbyConfig()
    }
  }, [account.data?.loggedIn, account.data?.qq?.authorized])

  useEffect(() => {
    if (!account.data?.loggedIn || !account.data.qq?.uin) {
      setAvatar(emptyState())
      return
    }
    void run(s => setAvatar(s), () => fetchJson<UserAvatarResult>('/api/user/avatar?size=100'))
  }, [account.data?.loggedIn, account.data?.qq?.uin])

  useEffect(() => {
    if (loginQr.data && loginQrPhase === 'idle') setLoginQrPhase('active')
  }, [loginQr.data, loginQrPhase])

  useEffect(() => {
    const shouldPollQr = loginQrPhase === 'active' || loginQrPhase === 'scanned' || loginQrPhase === 'retrying'
    if (!loginQr.data || !shouldPollQr || account.data?.qq?.authorized) return

    const timer = window.setInterval(() => {
      void checkLoginQr()
    }, 2500)

    return () => window.clearInterval(timer)
  }, [loginQr.data, loginQrPhase, account.data?.qq?.authorized])

  if (account.loading && !account.data) {
    return (
      <main className="login-screen">
        <div className="login-card compact loading-card">
          <div className="loading-mark"><RefreshCw className="spin" size={20} /></div>
          <p>正在检查登录状态...</p>
        </div>
      </main>
    )
  }

  if (!account.data?.loggedIn) {
    return (
      <main className="login-screen">
        <SystemLoginPage
          account={account}
          username={systemUsername}
          password={systemPassword}
          mode={systemAuthMode}
          onUsernameChange={setSystemUsername}
          onPasswordChange={setSystemPassword}
          onModeChange={setSystemAuthMode}
          onSubmit={authenticateSystemAccount}
          message={message}
        />
      </main>
    )
  }

  return (
    <main className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className={`sidebar ${mobileNavigationOpen ? 'mobile-nav-open' : ''}`}>
        <div className="brand-lockup">
          <div className="brand-mark">
            <img src="/public/logo.svg" alt="" />
          </div>
          <div className="brand-copy">
            <h1>XMusic</h1>
            <span>把音乐装进自己口袋</span>
          </div>
          <button className="collapse-button" onClick={() => setSidebarCollapsed(value => !value)} aria-label={sidebarCollapsed ? '展开导航' : '收起导航'} title={sidebarCollapsed ? '展开导航' : '收起导航'}>
            {sidebarCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </button>
        </div>
        <button
          type="button"
          className="mobile-navigation-button"
          onClick={() => setMobileNavigationOpen(value => !value)}
          aria-expanded={mobileNavigationOpen}
          aria-controls="main-navigation"
          aria-label={mobileNavigationOpen ? '收起导航' : '展开导航'}
          title={mobileNavigationOpen ? '收起导航' : '展开导航'}
        >
          {mobileNavigationOpen ? <X size={18} /> : <Menu size={18} />}
        </button>
        <nav id="main-navigation" className="tabs" aria-label="主导航" ref={navigationRef}>
          {views.filter(key => isViewVisible(key, account.data)).map(key => {
            const Icon = viewMeta[key].icon
            const available = isViewAllowed(key, account.data)
            return (
              <button
                key={key}
                className={view === key ? 'active' : ''}
                onClick={() => openView(key)}
                disabled={!available}
                title={available ? undefined : '绑定 QQ 音乐后可用'}
              >
                <Icon size={17} />
                <span>{viewMeta[key].label}</span>
              </button>
            )
          })}
        </nav>
        <AccountSummary account={account.data} avatarUrl={avatar.data?.avatarUrl} onLogout={logout} />
      </aside>

      <section className="content">
        {view !== 'home' || !account.data.qq?.authorized ? (
          <header className="content-header">
            <h2>{view === 'home' ? '绑定 QQ 音乐' : headingFor(view)}</h2>
            <div className="toolbar content-header-actions">
              {view === 'player' ? (
                <a className="secondary-button compact-button" href={EMBEDDED_PLAYER_AUTO_INIT_PATH} target="_blank" rel="noreferrer"><ExternalLink size={15} />新窗口打开</a>
              ) : null}
              {view === 'config' ? (
                <IconButton label="刷新" onClick={loadAdminConfig} disabled={adminConfig.loading}><RefreshCw size={16} /></IconButton>
              ) : null}
              {view === 'status' ? (
                <IconButton label="刷新" onClick={() => { loadHealth(); loadFavoriteStatus() }} disabled={health.loading || favoriteStatus.loading}><RefreshCw size={16} /></IconButton>
              ) : null}
              {view === 'jobs' ? (
                <>
                  <button className="secondary-button compact-button" onClick={() => clearJobs('failed')} disabled={jobs.loading || !jobs.data?.summary.failed}>
                    <Trash2 size={15} />清空已失败
                  </button>
                  <button className="secondary-button compact-button" onClick={() => clearJobs('completed')} disabled={jobs.loading || !jobs.data?.summary.completed}>
                    <Trash2 size={15} />清空已完成
                  </button>
                  <IconButton label="刷新" onClick={loadJobs} disabled={jobs.loading}><RefreshCw size={16} /></IconButton>
                </>
              ) : null}
              {view === 'users' ? (
                <IconButton label="刷新" onClick={loadUsers} disabled={users.loading}><RefreshCw size={16} /></IconButton>
              ) : null}
            </div>
          </header>
        ) : null}

        {message ? (
          <div className="toast-message" role="status" aria-live="polite">
            <span>{message}</span>
            <button type="button" className="toast-dismiss" onClick={() => setMessage('')} aria-label="关闭提示" title="关闭提示">
              <X size={15} />
            </button>
          </div>
        ) : null}

        {view === 'home' && (
          <section className="workspace">
            {account.data.qq?.authorized ? (
              <>
                <Status state={adminConfig} />
                <HomePanel
                  account={account.data}
                  connection={connectionInfo}
                  playerPath={EMBEDDED_PLAYER_AUTO_INIT_PATH}
                  ampcastOfficialUrl={ampcastOfficialUrl}
                  accountRefresh={accountRefresh}
                  onOpenConfig={() => openView('config')}
                  onRefreshQQAuthorization={refreshQQAuthorization}
                />
              </>
            ) : (
              <QQAuthorizationView
                account={account}
                cookieText={cookieText}
                mobileAuthorizeUrl={mobileAuthorizeUrl}
                mobileAuthUrl={mobileAuthUrl}
                onCookieTextChange={setCookieText}
                onMobileAuthUrlChange={setMobileAuthUrl}
                onLogin={login}
                onCompleteMobileAuth={completeMobileAuthLogin}
                loginQr={loginQr}
                loginQrPhase={loginQrPhase}
                onRequestLoginQr={requestLoginQr}
              />
            )}
          </section>
        )}

        {view === 'player' && (
          <section className="workspace">
            <Status state={adminConfig} />
            <PlayerPanel playerPath={EMBEDDED_PLAYER_AUTO_INIT_PATH} />
          </section>
        )}

        {view === 'config' && (
          <section className="workspace">
            <Status state={adminConfig} />
            <ConfigPanel
              draft={configDraft}
              embyConfig={accountEmbyConfig}
              connection={connectionInfo}
              passwordDraft={embyPasswordDraft}
              embyDsnDraft={embyDsnDraft}
              embyWebdavDraft={embyWebdavDraft}
              embyProxyTimeoutDraft={embyProxyTimeoutDraft}
              incrementalSync={embyIncrementalSync}
              showSyncPrompt={showEmbySyncPrompt}
              onChange={setConfigDraft}
              onPasswordChange={setEmbyPasswordDraft}
              onEmbyDsnChange={setEmbyDsnDraft}
              onEmbyWebdavChange={setEmbyWebdavDraft}
              onEmbyProxyTimeoutChange={setEmbyProxyTimeoutDraft}
              onSave={saveAdminConfig}
              onIncrementalSync={syncEmbyIncremental}
              onDismissSyncPrompt={() => setShowEmbySyncPrompt(false)}
              loading={adminConfig.loading || accountEmbyConfig.loading}
            />
          </section>
        )}

        {view === 'status' && (
          <section className="workspace">
            <Status state={health} />
            {health.data ? (
              <HealthPanel
                health={health.data}
                favoriteStatus={favoriteStatus}
                isAdmin={Boolean(account.data?.isAdmin)}
                onSyncFavorites={syncFavoriteStatus}
                onOpenConfig={() => openView('config')}
                onOpenJobs={() => openView('jobs')}
              />
            ) : null}
          </section>
        )}

        {view === 'jobs' && (
          <section className="workspace">
            <Status state={jobs} />
            {jobs.data ? <JobsPanel jobs={jobs.data} /> : null}
          </section>
        )}

        {view === 'users' && (
          <section className="workspace">
            <Status state={users} />
            {users.data ? <UsersPanel users={users.data} /> : null}
          </section>
        )}
      </section>
    </main>
  )
}

function isViewAllowed(view: View, account?: AccountState | null): boolean {
  if (!isViewVisible(view, account)) return false
  if (view === 'users' || view === 'jobs') return Boolean(account?.isAdmin)
  if (view === 'home') return true
  return Boolean(account?.qq?.authorized)
}

function isViewVisible(view: View, account?: AccountState | null): boolean {
  if (view === 'users' || view === 'jobs') return Boolean(account?.isAdmin)
  return true
}

function PlayerPanel({ playerPath }: { playerPath: string }) {
  return (
    <div className="player-layout">
      <section className="ampcast-panel">
        <iframe title="ampcast" src={playerPath} />
      </section>
    </div>
  )
}

function headingFor(view: View): string {
  if (view === 'home') return '首页'
  if (view === 'player') return '播放器'
  if (view === 'config') return '设置'
  if (view === 'users') return '用户'
  if (view === 'jobs') return '任务'
  return '状态'
}
