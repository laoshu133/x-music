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
    items: ['管理台 UI', 'OpenSubsonic / Emby 适配器', '同源播放器代理', '账号与配置 API'],
  },
  {
    title: '领域层',
    items: ['QQ Music 适配', 'WebDAV 读写', '播放地址解析', '虚拟媒体映射'],
  },
  {
    title: '后台层',
    items: ['SQLite 任务队列', '缓存写入与清理', '标签整理', 'WebDAV 归档'],
  },
  {
    title: '存储层',
    items: ['账号与会话', '收藏与播放记录', '缓存文件', '最终音乐库'],
  },
]

const flows = [
  ['登录', '两种协议共用播放器密码。ampcast 通过随机盐值令牌登录 Subsonic。Emby 还需有效的 QQ 授权。'],
  ['浏览', 'Emby 和 Subsonic 共享本地曲库与当前账号的 WebDAV 归档。关键词搜索还会查询 QQ 音乐。'],
  ['播放', '本地文件和支持 Range 的 WebDAV 文件可分段读取。播放尚未归档的 QQ 歌曲前，服务端会校验 QQ 授权。'],
  ['归档', '配置 WebDAV 后，后台任务整理歌曲、歌词和封面，上传到当前账号的音乐目录并记录相对路径。'],
]

const guarantees = [
  '设置页隐藏已保存的 WebDAV 密码，播放器只需使用 XMusic 凭据。',
  '第三方 LX 源脚本运行在无网络、只读根文件系统的 lx-obscura 隔离容器中，所有出网请求均经宿主 UDS 同源白名单中继。',
  '请使用 HTTPS。反向代理日志应隐藏 p、t、s、api_key 和鉴权请求头。',
  'WebDAV 归档按用户隔离。清空存储地址后，远端文件仍然保留。',
  'QQ 虚拟 ID 在收藏、歌单、专辑等入口保持稳定，减少客户端重复曲目。',
]

export default function ArchitecturePage() {
  return (
    <main className="architecture-page">
      <section className="architecture-shell">
        <header className="architecture-hero">
          <div>
            <p className="eyebrow">XMusic Architecture</p>
            <h1>OpenSubsonic 与 Emby 共用一个曲库</h1>
            <p>
              ampcast 默认选择 Subsonic 服务，通过 /rest 访问 Subsonic 1.16.1 接口并查询 OpenSubsonic 扩展。Emby 可从根路径或 /emby 接入。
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
            <span>OpenSubsonic · Emby</span>
          </div>

          <div className="architecture-lane app">
            <h2>Next.js 应用</h2>
            <div className="architecture-stack">
              <div className="architecture-node primary wide">
                <ServerCog size={24} />
                <strong>路由与网关层</strong>
                <span>管理 API、播放器代理、协议路由与鉴权</span>
              </div>
              <div className="architecture-node wide">
                <Boxes size={24} />
                <strong>领域服务层</strong>
                <span>账号、曲库、搜索、播放、收藏、历史与推荐</span>
              </div>
              <div className="architecture-node wide">
                <Workflow size={24} />
                <strong>后台任务层</strong>
                <span>缓存完成、标签整理、资源清理、WebDAV 归档</span>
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
              <strong>WebDAV 存储</strong>
              <span>歌曲、歌词和封面归档，音频分段读取</span>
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
              连接第三方客户端时填写首页的服务器根地址和播放器凭据。仅支持 Navidrome 原生 API 的功能需要单独验证。
            </p>
            <KeyRound size={22} />
          </div>
        </section>
      </section>
    </main>
  )
}
