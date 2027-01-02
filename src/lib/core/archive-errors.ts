// Only emit controlled labels and numbers. Upstream errors can contain signed URLs.
export class ArchiveFailure extends Error {
  constructor(message: string, readonly retryable: boolean, readonly fields: Record<string, string> = {}, readonly delaySeconds?: number) {
    super(message)
    this.name = '转存'
  }
}

export function archiveFailure(stage: string, cause: unknown) {
  if (cause instanceof ArchiveFailure) return cause
  const message = cause instanceof Error ? cause.message : ''
  const http = /^(?:WebDAV (?:[A-Z]+|read)|Audio download) failed: (\d{3})$/.exec(message)
  if (http) {
    const status = Number(http[1])
    const retryable = status >= 500 || [408, 423, 429].includes(status)
    return new ArchiveFailure(stage + (message.startsWith('WebDAV ') ? ' ' + message.split(' ')[1] : '') + ' · HTTP ' + status, retryable, {}, status === 429 ? 900 : undefined)
  }
  if (/^(Archive target changed|Archive authorization changed|Concurrent archive|Conflicting|Unknown existing|Unverifiable|Existing audio changed|Unsafe WebDAV|WebDAV destination changed|Missing WebDAV)/.test(message)) {
    return new ArchiveFailure(stage + ' · 目标或已有文件校验未通过，已停止操作', false)
  }
  if (/^WebDAV (size|content) mismatch$/.test(message)) {
    return new ArchiveFailure(stage + ' · 回读文件与上传内容不符', true)
  }
  if (message === 'Unrecognized audio format') return new ArchiveFailure('格式识别 · 无法识别音频容器', false)
  if (message === 'Audio too large') return new ArchiveFailure('完整性检查 · 超过文件大小限制', false)
  if (message === 'Incomplete audio') return new ArchiveFailure('完整性检查 · 文件为空或长度不符', true)
  if (message === 'Missing audio') return new ArchiveFailure('下载 · 未收到音频内容', true)
  if (cause instanceof Error && cause.name === 'TimeoutError') return new ArchiveFailure(stage + ' · 请求超时', true)
  return new ArchiveFailure(stage + '失败', true, {}, stage === '音源取址' ? 900 : undefined)
}
