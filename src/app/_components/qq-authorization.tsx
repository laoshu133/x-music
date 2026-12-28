import { useEffect, useState } from 'react'
import { ExternalLink, KeyRound, QrCode, RefreshCw, Smartphone, ShieldAlert, ShieldCheck, Clock3 } from 'lucide-react'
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

  const qq = account.data?.qq
  const expired = qq?.status === 'expired'
  const warning = qq?.renewalWarning
  const [expanded, setExpanded] = useState(false)
  const showMethods = !warning || expanded || !!loginQr.data
  const Icon = expired ? ShieldAlert : warning ? Clock3 : ShieldCheck
  const deadline = qq?.accessTokenExpiresAt && formatDateTime(qq.accessTokenExpiresAt)

  return (
    <section className={`qq-auth-layout ${expired ? 'expired' : warning ? 'warning' : ''}`} aria-label="QQ 音乐授权">
      <div className="qq-auth-notice" role={expired || warning ? 'alert' : undefined}>
        <span className="qq-auth-symbol"><Icon size={22} /></span>
        <div>
          <h3>{expired ? 'QQ 音乐授权已冻结' : warning ? 'QQ 音乐授权即将到期' : '绑定 QQ 音乐'}</h3>
          <p>{expired
            ? (deadline && Date.parse(qq.accessTokenExpiresAt!) <= Date.now() ? '已于 ' + deadline + ' 到期。' : '') + '播放和后台任务已暂停。请重新授权，或重新登录后尝试恢复。'
            : warning
            ? (warning === 'manual' ? '当前授权无法自动续期。' : '自动续期尚未成功。') + '请在 ' + deadline + ' 前重新授权，以免播放中断。'
            : '连接你的 QQ 音乐账号，使用收藏、歌单和每日推荐。'}</p>
        </div>
        {warning && !showMethods && <button className="primary-link" onClick={() => setExpanded(true)}>重新授权</button>}
      </div>
      {showMethods && <div className="qq-auth-content">
        <div className="qq-auth-tabs" role="tablist" aria-label="QQ 绑定方式">
          {([
            ['qr', '扫码授权', QrCode], ['mobile', '手机授权', Smartphone], ['cookie', 'Cookie', KeyRound],
          ] as const).map(([key, label, TabIcon]) => (
            <button key={key} type="button" role="tab" aria-selected={loginMethod === key}
              className={loginMethod === key ? 'active' : ''} onClick={() => setLoginMethod(key)}>
              <TabIcon size={16} /><span>{label}</span>
            </button>
          ))}
        </div>
        <div className="qq-auth-body">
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
                  <div className="qq-qr-start">
                    <p>使用手机 QQ 扫码，在手机上确认授权。</p>
                    <button onClick={onRequestLoginQr} disabled={loginQr.loading}><QrCode size={17} />获取二维码</button>
                  </div>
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
      </div>}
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
