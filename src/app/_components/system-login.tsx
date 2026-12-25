import { useState } from 'react'
import { Eye, EyeOff, KeyRound, LogIn, RefreshCw, UserRound } from 'lucide-react'
import type { ApiState, AccountState } from './api'
import { Status } from './shared'

export function SystemLoginPage({ account, username, password, mode, onUsernameChange, onPasswordChange, onModeChange, onSubmit, message }: {
  account: ApiState<AccountState>
  username: string
  password: string
  mode: 'login' | 'register'
  onUsernameChange: (value: string) => void
  onPasswordChange: (value: string) => void
  onModeChange: (value: 'login' | 'register') => void
  onSubmit: () => void
  message: string
}) {
  const [showPassword, setShowPassword] = useState(false)

  return (
    <section className="login-card system-login-card">
      <div className="brand-lockup login-brand">
        <div className="brand-mark"><img src="/public/logo.svg" alt="" /></div>
        <div><h1>XMusic</h1><span>Emby 与 Subsonic 私人音乐网关</span></div>
      </div>
      <div className="login-tabs" role="tablist" aria-label="帐号操作">
        <button type="button" className={mode === 'login' ? 'active' : ''} aria-selected={mode === 'login'} onClick={() => onModeChange('login')}><LogIn size={16} /><span>登录</span></button>
        <button type="button" className={mode === 'register' ? 'active' : ''} aria-selected={mode === 'register'} onClick={() => onModeChange('register')}><UserRound size={16} /><span>注册</span></button>
      </div>
      <form className="system-auth-form" onSubmit={(event) => { event.preventDefault(); onSubmit() }}>
        <label htmlFor="system-username">用户名</label>
        <div className="auth-input-shell">
          <UserRound size={17} />
          <input id="system-username" autoComplete="username" value={username} onChange={event => onUsernameChange(event.target.value)} placeholder="请输入用户名" />
        </div>
        <label htmlFor="system-password">密码</label>
        <div className="auth-input-shell">
          <KeyRound size={17} />
          <input id="system-password" type={showPassword ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={event => onPasswordChange(event.target.value)} placeholder="请输入密码" />
          <button type="button" className="auth-input-action" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? '隐藏密码' : '显示密码'} title={showPassword ? '隐藏密码' : '显示密码'}>
            {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
          </button>
        </div>
        <button className="auth-submit" type="submit" disabled={account.loading || !username.trim() || password.length < 8}>
          {account.loading ? <RefreshCw className="spin" size={16} /> : mode === 'register' ? <UserRound size={16} /> : <LogIn size={16} />}
          {mode === 'register' ? '创建帐号' : '登录'}
        </button>
      </form>
      {message ? <p className="status notice auth-status">{message}</p> : null}
      <div className="auth-status"><Status state={account} /></div>
    </section>
  )
}
