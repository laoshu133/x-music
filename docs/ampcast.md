# XMusic 内置 ampcast 0.9.31

## 打开播放器

- 绑定 QQ 音乐后，通过「播放器」或「打开播放器」使用默认的 OpenSubsonic 连接。未授权时仍可登录管理台、恢复授权和配置 WebDAV。
- 播放优先走 LX Music，取址失败时使用 WebDAV。两个协议共用这套规则。
- 第三方播放器填写服务器根地址、用户名和播放器密码。客户端自行拼接 `/rest`，不要把播放器页面地址用作服务器地址。
- 默认入口和 PWA 启动地址是 `/@player/auto-init`，显式回退用 `/@player/auto-init?service=emby`。旧账号缺少播放器密码时也走 Emby。没有有效 XMusic 会话时跳转到公开的 `/@player`，保留手动连接能力。初始化不触发 QQ 授权刷新。

## 与上游的约定

已对照 [v0.9.31 源码](https://github.com/rekkyrosso/ampcast/tree/v0.9.31/src/services/subsonic/factory) 的 SubsonicSettings、SubsonicAuth、SubsonicApi，以及 LiteStorage、embySettings、servicesSettings、TreeView 和 Dexie 存储实现。升级镜像时需要重新核对。

| 位置 | 写入内容 |
| --- | --- |
| `ampcast/subsonic/` | `host` 取浏览器 origin，`userName` 为播放器用户名，`credentials` 是 URLSearchParams 字符串，另有 `connectedAt`、`useManualLogin`、`libraryId`、`libraries` |
| `ampcast/emby/` | 使用 `token`、`serverId`、`userId`、`deviceId`、`isLocal` 及通用连接字段，库 ID 为 `x-music-music` |
| `ampcast/services/hidden` | 显示选中的协议，隐藏另一协议。保留布局字段 `fields2` |
| `ampcast/sources/selectedId` | `subsonic` 或 `emby` |

服务端用随机盐值生成 Subsonic 标准的 `t = MD5(password + s)`，只将 `u,t,s,v=1.16.1,c=ampcast,f=json` 交给客户端。启动时 ampcast 并行请求 `ping` 和 `getMusicFolders`，再按服务器声明查询 `getOpenSubsonicExtensions`。空的 `libraryId` 表示所有文件夹。Emby 使用独立的本地访问令牌。

## 账号与安全

- 自动连接不写入明文密码。盐值和摘要组合可重放，应按密码保护。使用 HTTPS，在日志中隐藏查询参数和鉴权头。更改播放器密码后重新打开默认入口可生成新凭据。
- 登录、退出、修改密码或切换协议时清理相应的同源自动凭据。播放器 HTML 在上游脚本运行前核对 XMusic 账号，清理失效配置。其他标签页发现账号或协议改变后停止并转为空白页。匿名手动配置仍可用，自动连接会覆盖所选服务的同名配置。
- 自动连接时对 ampcast 的 IndexedDB 数据库名添加账号和协议前缀，隔离播放队列、私人列表、待提交操作等。旧版共享队列不自动迁移。退出不会删除这些数据库，也不会撤销已经复制出去的协议凭据。共享设备建议使用独立浏览器配置文件。
- 代理不向上游转发 XMusic Cookie 和鉴权头。ampcast 脚本与管理台同源，仅使用可信的固定版本镜像。

## 验证范围

`node --test --import tsx --import ./tests/setup-env.mjs tests/ampcast.test.ts` 覆盖实际初始化脚本、特殊字符、凭据校验、改密失效、切换协议、代理和匿名清理。

使用隔离数据库、合成的 40 秒 FLAC、模拟 QQ、LX 与 WebDAV 验证 Chromium 中的 0.9.31。两种协议短播不入库，过半并收到进度或正常结束后只记一次，WebDAV 回退只记历史。普通停止可能只上报零进度，服务端保留已知最高进度。
