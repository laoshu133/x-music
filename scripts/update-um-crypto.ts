import { setTimeout as delay } from 'node:timers/promises'
import { enqueueRefreshUmCryptoJob, processRefreshUmCryptoJobById } from '@/lib/cache/um-crypto-job'
import { getJob, serializeJobError } from '@/lib/jobs'

async function main() {
  const id = enqueueRefreshUmCryptoJob({ reason: 'manual' })
  if (!id) throw Error('无法创建依赖更新任务')
  console.log('音频处理依赖更新任务 #' + id)
  // A running worker can claim this job between enqueue and manual execution.
  await processRefreshUmCryptoJobById(id)
  const deadline = Date.now() + 60_000
  let job = getJob(id)
  while (job?.status === 'running' && Date.now() < deadline) {
    await delay(500)
    job = getJob(id)
  }
  if (job?.status !== 'completed') {
    throw Error('任务状态 ' + (job?.status ?? '未知') + '，请在任务页查看结果')
  }
  console.log('依赖检查完成，已是最新版本或已安装更新。')
}

main().catch(error => {
  console.error(serializeJobError(error))
  process.exitCode = 1
})
