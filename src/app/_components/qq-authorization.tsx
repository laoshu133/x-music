import { useEffect, useState } from 'react'
import { ExternalLink, KeyRound, LogIn, RefreshCw, Smartphone } from 'lucide-react'
import type { ApiState, AccountState, LoginQrState, LoginQrPhase } from './api'
import { formatDateTime } from './format'
import { Status } from './shared'

export function QQAuthorizationView({
  account,
  cookieText,
  mobileAuthorizeUrl,
  mobileAuthUrl,
  onCookieTextChange,
  onMobileAuthUrlChange,
  onLogin,
  onCompleteMobileAuth,
  loginQr,
  loginQrPhase,
  onRequestLoginQr,
}: {
  account: ApiState<AccountState>
  cookieText: string
  mobileAuthorizeUrl: string
  mobileAuthUrl: string
  onCookieTextChange: (value: string) => void
  onMobileAuthUrlChange: (value: string) => void
  onLogin: () => void
  onCompleteMobileAuth: () => void
  loginQr: ApiState<LoginQrState>
  loginQrPhase: LoginQrPhase
  onRequestLoginQr: () => void
}) {
  const [loginMethod, setLoginMethod] = useState<'qr' | 'mobile' | 'cookie'>('qr')
  const qrDisabled = loginQrPhase === 'expired' || loginQrPhase === 'error'
  const qrStatusText = loginQrPhase === 'checking'
    ? '检查中'
    : loginQrPhase === 'scanned'
      ? '待确认'
    : loginQrPhase === 'retrying'
      ? '网络波动，重试中'
    : loginQrPhase === 'expired'
      ? '已失效'
      : loginQrPhase === 'error'
        ? '授权异常'
        : loginQr.data
          ? '等待扫码'
          : ''

  useEffect(() => {
    if (isMobileLoginDevice()) setLoginMethod('mobile')
  }, [])

  return (
    <section className="qq-auth-layout">
      <div className="qq-auth-content">
        {account.data?.qq?.status === 'expired' && <div role="alert">
          <h3>QQ 音乐授权已过期</h3>
          <p className="qq-auth-intro">{account.data.qq.accessTokenExpiresAt && Date.parse(account.data.qq.accessTokenExpiresAt) <= Date.now()
            ? formatDateTime(account.data.qq.accessTokenExpiresAt) + ' 到期。' : ''}重新授权后，播放器和已连接的客户端即可继续使用。</p>
        </div>}
        <div className="qq-auth-tabs" role="tablist" aria-label="QQ 绑定方式">
          <button
            type="button"
            className={loginMethod === 'qr' ? 'active' : ''}
            role="tab"
            aria-selected={loginMethod === 'qr'}
            title="扫码授权"
            aria-label="扫码授权"
            onClick={() => setLoginMethod('qr')}
          >
            <LogIn size={16} />
            <span>扫码授权</span>
          </button>
          <button
            type="button"
            className={loginMethod === 'mobile' ? 'active' : ''}
            role="tab"
            aria-selected={loginMethod === 'mobile'}
            title="手机授权"
            aria-label="手机授权"
            onClick={() => setLoginMethod('mobile')}
          >
            <Smartphone size={16} />
            <span>手机授权</span>
          </button>
          <button
            type="button"
            className={loginMethod === 'cookie' ? 'active' : ''}
            role="tab"
            aria-selected={loginMethod === 'cookie'}
            title="Cookie"
            aria-label="Cookie"
            onClick={() => setLoginMethod('cookie')}
          >
            <KeyRound size={16} />
            <span>Cookie</span>
          </button>
        </div>
        <div className="qq-auth-body">
          {account.data?.qq?.status !== 'expired' && <p className="qq-auth-intro">绑定 QQ 音乐，在线听歌，发现每日推荐。</p>}
          <div className="login-methods">
            {loginMethod === 'qr' ? (
              <section className="qq-auth-method" role="tabpanel">
                {loginQr.data ? (
                  <div className="qr-login large">
                    <div className="qr-visual">
                      <div className={`qr-code ${qrDisabled ? 'disabled' : ''}`}>
                        <img src={loginQr.data.img} alt="QQ 授权二维码" />
                      </div>
                    </div>
                    <div className="qr-copy">
                      {qrStatusText ? <p className={`qr-status ${qrDisabled ? 'attention' : ''}`}>{qrStatusText}</p> : null}
                      <p className="qr-hint">打开手机 QQ 扫描二维码</p>
                      <div className="qr-actions">
                        <button onClick={onRequestLoginQr} disabled={loginQr.loading || account.loading}><RefreshCw size={16} />刷新二维码</button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <button onClick={onRequestLoginQr} disabled={loginQr.loading}><LogIn size={16} />获取二维码</button>
                )}
                <Status state={loginQr} />
              </section>
            ) : loginMethod === 'mobile' ? (
              <section className="qq-auth-method" role="tabpanel">
                <p className="login-help">授权后如果没有自动返回，请粘贴当前页面地址。</p>
                <div className="mobile-auth-actions">
                  <a className="primary-link" href={mobileAuthorizeUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={16} />
                    打开 QQ 授权
                  </a>
                </div>
                <form
                  className="mobile-auth-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    onCompleteMobileAuth()
                  }}
                >
                  <label htmlFor="login-mobile-auth-url">授权页面地址</label>
                  <textarea
                    id="login-mobile-auth-url"
                    name="url"
                    value={mobileAuthUrl}
                    onChange={event => onMobileAuthUrlChange(event.target.value)}
                    placeholder="粘贴授权后的页面地址"
                  />
                  <button type="submit" disabled={account.loading || !mobileAuthUrl.trim()}><KeyRound size={16} />完成绑定</button>
                </form>
              </section>
            ) : (
              <section className="qq-auth-method" role="tabpanel">
                <textarea value={cookieText} onChange={event => onCookieTextChange(event.target.value)} placeholder="粘贴 QQ 音乐 Cookie" />
                <button onClick={onLogin} disabled={account.loading || !cookieText.trim()}><KeyRound size={16} />保存 Cookie</button>
              </section>
            )}
          </div>
          <Status state={account} />
        </div>
      </div>
    </section>
  )
}

function isMobileLoginDevice(): boolean {
  if (typeof window === 'undefined') return false
  const userAgent = window.navigator.userAgent
  const mobileUserAgent = /Android|iPhone|iPod|Mobile|Windows Phone/i.test(userAgent)
  const coarsePointer = window.matchMedia?.('(pointer: coarse)').matches ?? false
  const narrowViewport = window.matchMedia?.('(max-width: 640px)').matches ?? window.innerWidth <= 640
  return mobileUserAgent || (coarsePointer && narrowViewport)
}
