import { packageMetadataUrl, packageRoot, refreshUmCrypto } from '@/lib/cache/um-crypto'

function advice(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  const status = message.match(/failed with (\d{3})$/)?.[1]
  if (status === '401' || status === '403') {
    return `HTTP ${status}，仓库拒绝访问。`
  }
  if (status === '404') return 'HTTP 404，未找到发布文件。'
  if (status) return `HTTP ${status}，请检查仓库服务状态和网络连接。`
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOSPC') return '磁盘空间不足。请检查数据卷和临时目录的可用空间。'
  if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') return '请检查数据卷和临时目录的读写权限。'
  if (message.includes('mismatch')) return '更新包校验失败。请勿使用该文件。'
  if (error instanceof SyntaxError || message.includes('metadata') || message.includes('Invalid package version')) {
    return '仓库返回的版本信息无效。请确认仓库服务正常且账号有权访问。'
  }
  if (message.includes('fetch failed') || (error instanceof Error && error.name === 'TimeoutError')) {
    return '网络连接失败或超时。请检查容器的 DNS 和 HTTPS 连接。'
  }
  return '请检查发布包、tar 命令和数据卷权限。'
}

let step = '启动'
try {
  const result = await refreshUmCrypto(message => {
    step = message.replace(/[\x00-\x1f\x7f]/g, '')
    console.log('[UM Crypto]', step)
  })
  console.log(result.downloaded
    ? `已安装 ${result.version}。请重启 Web 和 Worker，使新版本生效。`
    : '当前版本已是最新，无需更新。')
} catch (error) {
  console.error(`[UM Crypto] ${step}失败。${advice(error)}`)
  console.error('仓库地址', packageMetadataUrl)
  console.error('本地安装目录', packageRoot())
  console.error('1. 在运行命令的环境中打开仓库地址，检查 HTTP 状态和返回的版本信息。')
  console.error('2. 若仓库响应正常，检查安装目录的写入权限，并用 df -h 查看剩余空间。')
  console.error('3. 处理后请手动重试 npm run update:um-crypto。不会自动重试。')
  process.exitCode = 1
}
