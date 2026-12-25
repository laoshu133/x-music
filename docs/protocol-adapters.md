# XMusic 协议适配与播放器接入

## 当前接入方式

客户端使用同一服务器根地址和播放器账号。保留 Emby 根路径及 `/emby`，保留 Subsonic 1.16.1 的 `/rest/{method}` 和 `.view`。内置 [ampcast 0.9.31](ampcast.md) 默认使用 OpenSubsonic，选择 Emby 可切换协议。第三方客户端见 [Subsonic 接入说明](subsonic.md)。

```text
ampcast / TrackFerry / 其他客户端
             ↓
协议注册表 → OpenSubsonic、Emby 适配器
             ↓
账号、资源 ID、曲库、搜索、播放、封面、歌词、收藏、历史、推荐
             ↓
QQ Music / LX 解析器、SQLite、本地缓存、WebDAV、后台任务
```

## 请求边界

- 路由先保留管理 API、静态资源和播放器代理，再匹配明确的协议路径，最后匹配 Emby 根路径。协议内的未知方法和鉴权错误由该协议返回，禁止失败后尝试其他协议。
- 适配器解析凭据、分页、格式和客户端特有参数，生成 XML、JSON、媒体响应与协议错误。适配器之间禁止相互调用或构造另一套协议的请求。核心不能依赖协议路由、客户端字段或协议序列化器。
- 沿用 AccountRecord、MusicInfo 和已有歌曲 ID 作为迁移边界。核心服务显式接收已验证账号，以 userId 隔离收藏、历史、推荐和 WebDAV。兼容旧播放器 ID 和会话，避免客户端重建歌单。
- 曲库合并本地文件和本账号的归档索引。空查询只分页本地与归档，关键词查询再合并 QQ 结果。WebDAV 只索引 XMusic 的归档记录。
- 播放服务接收歌曲、音质、请求方法和范围等媒体参数。仅传递必要请求头，禁止向存储和音乐源转发播放器凭据。保留原文件分段读取、在线重定向、解密及本地转码能力。播放进度与真正提交的播放事件要区分。
- 动态推荐和 QQ 歌单只读，私人歌单支持编辑。收藏和播放上报使用相同的账号隔离和归档规则，避免重复入队。

## 代码入口

| 职责 | 模块 |
| --- | --- |
| 协议匹配与分发 | `src/lib/protocols/registry.ts` |
| 认证和会话 | `src/lib/core/auth.ts`、`tokens.ts` |
| 本地文件和用户归档 | `src/lib/media-library.ts`、`src/lib/webdav/` |
| 资源解析与搜索 | `src/lib/core/virtual-ids.ts`、`track-mapping.ts`、`search.ts` |
| 拉流和媒体资源 | `src/lib/core/playback.ts`、`artwork.ts`、`lyrics.ts` |
| 私人内容 | `src/lib/core/playlists.ts`、`favorites.ts`、`history.ts`、`recommendations.ts` |
| 客户端适配 | `src/lib/subsonic/`、`src/lib/emby/` |

Subsonic 私人歌单支持编辑。Emby 可按原顺序只读浏览同一份歌单，重复曲目会保留。切换协议后播放器队列单独保存。Subsonic 在收到有效的 scrobble 提交时记录播放，仅发起拉流、下载和进度上报不会增加计数。

## 扩展方式

新增协议时先列出客户端实际发出的请求，再实现路径匹配、认证、参数解析、响应映射和错误处理。注册前为协议补充契约测试，验证已有路径优先级。Navidrome 客户端优先通过 OpenSubsonic 接入。仅使用 Navidrome 原生 API 的功能需要单独评估，不宣称已经兼容。

## 验收清单

1. 老 Emby token、Narjo 歌词请求、TrackFerry 盐值登录和密码登录有效。未授权、错误凭据和跨账号访问有负例。
2. 两种协议通过同一首歌的稳定 ID 完成检索、封面、歌词、播放、收藏和历史验证。使用模拟音源或本地测试文件，检查 HEAD、GET、Range、失效归档回退和凭据隔离。
3. 检查 ampcast 登录、刷新、切换账号、搜索、推荐、私人歌单编辑及播放。浏览器中不得保存明文播放器密码。用户可继续选择 Emby。
4. 运行类型检查、全量测试和生产构建。文档和页面只列已验证功能，标记需要实际客户端复测的部分。
