import type { Metadata } from 'next'
import Link from 'next/link'
import {
  ArrowLeft,
  Boxes,
  Cloud,
  Database,
  Disc3,
  FolderKanban,
  Headphones,
  KeyRound,
  Music2,
  RadioTower,
  Repeat2,
  ServerCog,
  ShieldCheck,
  Workflow,
} from 'lucide-react'

export const metadata: Metadata = {
  title: '架构说明 | XMusic',
  description: 'XMusic 当前架构图、核心模块和基础数据流说明。',
}

const moduleGroups = [
  {
    title: '入口层',
    items: ['管理台 UI', 'Emby / Subsonic 双协议网关', '同源播放器代理', '账号与配置 API'],
  },
  {
    title: '领域层',
    items: ['QQ Music 适配', 'Emby 上游代理', '播放地址解析', '虚拟媒体映射'],
  },
  {
    title: '后台层',
    items: ['SQLite 任务队列', '缓存写入与清理', '标签整理', 'Emby 增量同步'],
  },
  {
    title: '存储层',
    items: ['账号与会话', '收藏与播放记录', '缓存文件', '最终音乐库'],
  },
]

const flows = [
  ['登录', 'Emby 和 Subsonic 共用播放器密码。Subsonic 客户端可用随机盐值生成令牌，服务端用现有加密凭据核验。'],
  ['浏览', 'Emby 合并上游曲库和 QQ 内容。Subsonic 的 search3 用空查询分页同步本地曲库，输入关键词后合并实时 QQ 搜索结果。'],
  ['播放', '本地原文件支持分段读取，FFmpeg 按需转成 MP3。虚拟歌曲共用 Obscura 取址链路，普通音频返回 302，加密音频由服务端流式解密。'],
  ['归档', '后台任务完成下载、标签、封面、歌词和路径整理后，可触发上游 Emby 扫描并建立远端映射。'],
]

const guarantees = [
  '浏览器不会接触 LX 源脚本地址、上游 Emby API Key 等服务端凭据。',
  '第三方 LX 源脚本运行在无网络、只读根文件系统的 lx-obscura 隔离容器中，所有出网请求均经宿主 UDS 同源白名单中继。',
  '请使用 HTTPS，并在反向代理日志中隐藏 Subsonic 的 p、t 和 s 参数。',
  '上游 Emby 账号默认限制在音乐库内，关闭频道、远程控制和共享设备控制。',
  'QQ 虚拟 ID 在收藏、歌单、专辑等入口保持稳定，减少客户端重复曲目。',
]

export default function ArchitecturePage() {
  return (
    <main className="architecture-page">
      <section className="architecture-shell">
        <header className="architecture-hero">
          <div>
            <p className="eyebrow">XMusic Architecture</p>
            <h1>Emby 与 Subsonic 双协议音乐网关</h1>
            <p>
              两个协议使用同一服务器根地址。Emby 客户端访问根路径，OpenSubsonic 客户端通过 /rest 调用 1.16.1 接口。
            </p>
          </div>
          <Link className="secondary-button" href="/">
            <ArrowLeft size={16} />
            返回首页
          </Link>
        </header>

        <section className="architecture-map" aria-label="XMusic 架构图">
          <div className="architecture-lane clients">
            <h2>客户端</h2>
            <div className="architecture-node primary">
              <Headphones size={24} />
              <strong>ampcast / TrackFerry / Feishin</strong>
              <span>浏览、搜索、播放、收藏</span>
            </div>
            <div className="architecture-node">
              <FolderKanban size={24} />
              <strong>管理台</strong>
              <span>登录、配置、任务、状态</span>
            </div>
          </div>

          <div className="architecture-connector" aria-hidden="true">
            <span>Emby · Subsonic</span>
          </div>

          <div className="architecture-lane app">
            <h2>Next.js 应用</h2>
            <div className="architecture-stack">
              <div className="architecture-node primary wide">
                <ServerCog size={24} />
                <strong>路由与网关层</strong>
                <span>管理页面、Emby 根路由、Subsonic /rest</span>
              </div>
              <div className="architecture-node wide">
                <Boxes size={24} />
                <strong>领域服务层</strong>
                <span>QQ、Emby、播放解析、缓存、账号、收藏、历史</span>
              </div>
              <div className="architecture-node wide">
                <Workflow size={24} />
                <strong>后台任务层</strong>
                <span>缓存完成、标签整理、资源清理、Emby 同步</span>
              </div>
            </div>
          </div>

          <div className="architecture-connector split" aria-hidden="true">
            <span>私有 API / 文件 / 队列</span>
          </div>

          <div className="architecture-lane dependencies">
            <h2>依赖与存储</h2>
            <div className="architecture-node">
              <Music2 size={24} />
              <strong>QQ Music</strong>
              <span>登录态、歌单、收藏、历史、元数据</span>
            </div>
            <div className="architecture-node">
              <RadioTower size={24} />
              <strong>LX 源 / lx-obscura</strong>
              <span>无网隔离运行器 + UDS 同源白名单解析</span>
            </div>
            <div className="architecture-node">
              <Cloud size={24} />
              <strong>上游 Emby</strong>
              <span>真实曲库、受限用户、扫描与映射</span>
            </div>
            <div className="architecture-node">
              <Database size={24} />
              <strong>SQLite + data/</strong>
              <span>账号、任务、缓存、资源、最终音乐库</span>
            </div>
          </div>
        </section>

        <section className="architecture-section">
          <div className="section-head">
            <h2>模块边界</h2>
          </div>
          <div className="architecture-module-grid">
            {moduleGroups.map(group => (
              <article className="architecture-card" key={group.title}>
                <h3>{group.title}</h3>
                <ul>
                  {group.items.map(item => <li key={item}>{item}</li>)}
                </ul>
              </article>
            ))}
          </div>
        </section>

        <section className="architecture-section">
          <div className="section-head">
            <h2>核心数据流</h2>
          </div>
          <div className="architecture-flow-list">
            {flows.map(([title, text], index) => (
              <article className="architecture-flow" key={title}>
                <span>{String(index + 1).padStart(2, '0')}</span>
                <div>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="architecture-section two-column">
          <article className="architecture-card">
            <div className="architecture-card-title">
              <ShieldCheck size={22} />
              <h2>安全边界</h2>
            </div>
            <ul>
              {guarantees.map(item => <li key={item}>{item}</li>)}
            </ul>
          </article>
          <article className="architecture-card">
            <div className="architecture-card-title">
              <Repeat2 size={22} />
              <h2>运行模型</h2>
            </div>
            <p>
              Web 服务负责同步请求、网关响应和管理 UI；worker 负责轮询 SQLite 任务队列与缓存/候选记录清理；
              lx-obscura 作为无网只读 sidecar 容器，通过共享 Unix Socket 为 Web 与 worker 提供隔离的 LX 脚本解析能力。
              Web 与 worker 共享数据库和 data 目录，Docker Compose 与本地开发保持一致的数据布局。
            </p>
          </article>
        </section>

        <section className="architecture-section">
          <div className="architecture-callout">
            <Disc3 size={22} />
            <p>
              在 TrackFerry、Symfonium、Amperfy 或 Feishin 中选择 Subsonic，复制首页的服务器根地址，使用同一组播放器凭据连接。
            </p>
            <KeyRound size={22} />
          </div>
        </section>
      </section>
    </main>
  )
}
