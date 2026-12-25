import type { Metadata } from 'next'
import './styles.css'

export const metadata: Metadata = {
  title: 'XMusic | 把 QQ 音乐装进自己口袋',
  description: '通过 Emby 和 OpenSubsonic 浏览本地曲库、搜索 QQ 音乐并同步收藏。',
  icons: {
    icon: '/favicon.ico',
    shortcut: '/favicon.ico',
    apple: '/public/logo.png',
  },
}

const analyticsScriptCode = readAnalyticsScriptCode()

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        {children}
        {analyticsScriptCode ? <div dangerouslySetInnerHTML={{ __html: analyticsScriptCode }} /> : null}
      </body>
    </html>
  )
}

function readAnalyticsScriptCode(): string | undefined {
  if (process.env.NODE_ENV !== 'production') return undefined
  return process.env.ANALYTICS_SCRIPT_CODE || undefined
}
