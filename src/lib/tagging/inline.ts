import { claimNextJob, completeJob, failJob, requeueJob } from '@/lib/jobs'
import { enqueuePendingWebdavTrackSyncs } from '@/lib/webdav/sync'
import { processOneWebdavSyncJob } from '@/lib/webdav/sync-worker'
import { failTagTrackFile, tagTrackFile } from '@/lib/tagging/job'
import type { TagTrackFileJobPayload } from '@/lib/tagging/types'

let draining = false

export function triggerInlineTagging(): void {
  if (draining) return
  draining = true
  void drainTaggingJobs().finally(() => {
    draining = false
  })
}

async function drainTaggingJobs(): Promise<void> {
  for (;;) {
    const job = claimNextJob<TagTrackFileJobPayload>({ type: 'tag_track_file', maxAttempts: 3 })
    if (!job) return

    try {
      await tagTrackFile(job.payload)
      enqueuePendingWebdavTrackSyncs({
        source: job.payload.source,
        songmid: job.payload.songmid,
        name: job.payload.title ?? job.payload.songmid,
        singer: job.payload.artist ?? '',
        albumName: job.payload.album,
        albumId: job.payload.albumId,
      })
      completeJob(job.id)
      await processOneWebdavSyncJob().catch((error: unknown) => {
        console.warn('failed inline WebDAV sync', error)
      })
    } catch (error) {
      if (job.attempts >= 3) {
        failTagTrackFile(job.payload, error)
        failJob(job.id, error)
      } else {
        requeueJob(job.id, error, 3)
      }
    }
  }
}
