
export function jobTypeLabel(type: string): string {
  if (type === 'archive_track') return '歌曲归档'
  if (type === 'sync_webdav_track') return 'WebDAV 归档'
  if (type === 'tag_track_file') return '标签整理'
  if (type === 'refresh_um_crypto') return 'UM Crypto 更新'
  if (type === 'cleanup_track_cache') return '音频缓存清理'
  if (type === 'cleanup_resource_cache') return '资源缓存清理'
  return type
}

export function formatOptionalDateTime(value?: string): string {
  return value ? formatDateTime(value) : '-'
}

export function formatDateTime(value: string): string {
  const date = new Date(normalizeDateTimeInput(value))
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function normalizeDateTimeInput(value: string): string {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}Z`
  }
  return value
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let next = value
  let unit = 0
  while (next >= 1024 && unit < units.length - 1) {
    next /= 1024
    unit += 1
  }
  return `${next.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export function maskedSecret(value: string): string {
  return value ? '*'.repeat(Math.min(Math.max(value.length, 6), 12)) : '-'
}
