# 推荐与播放记录

歌单前两项为每日推荐和猜你喜欢。推荐内容与当前 QQ 绑定隔离，只读。其余歌单并行读取 QQ 自建与收藏列表。收藏歌曲和播放记录组成曲库。歌单详情、推荐、搜索结果与 WebDAV 文件不会自动加入曲库。

播放历史长期保留在 SQLite。用户激活后，后台只拉取 QQ 最近 100 条，以绑定、曲目和时间去重合并。上游汇总播放次数不展开为虚构记录。导入记录不会回报 QQ，也不触发转存。

Emby 使用 Playing、Progress 与 Stopped，OpenSubsonic 使用 playbackReport 扩展的 reportPlayback，旧客户端使用 scrobble 提交。最高已知位置严格超过一半、明确完成或有效提交时记账，写入一条历史并入队同步 QQ。WebDAV 回退播放照常记账，跳过转存。单次 HEAD、Range、预加载、下载和收藏不计播放。播放器只发零进度停止且没有此前有效进度时，服务端无法确认已经听过半首。

参考 [任务运行与恢复](task-operations.md) 和 [协议适配](protocol-adapters.md)。
