export const jobRegistry = {
  'qq.auth.refresh': { group: '账号授权', label: '维护 QQ 授权', queue: 'account' },
  'library.refresh': { group: '音乐数据', label: '刷新曲库', queue: 'metadata' },
  'history.report': { group: '音乐数据', label: '同步播放记录', queue: 'metadata' },
  'archive.track': { group: '音乐转存', label: '转存到 WebDAV', queue: 'archive' },
  'storage.cleanup': { group: '存储清理', label: '清理临时文件和缓存', queue: 'maintenance' },
  'system.dependencies.refresh': { group: '系统维护', label: '更新音频处理依赖', queue: 'maintenance' },
} as const
export type JobType = keyof typeof jobRegistry
export const jobTypes = Object.keys(jobRegistry) as JobType[]
