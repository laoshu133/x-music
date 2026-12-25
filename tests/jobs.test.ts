import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { db } from '@/lib/db'
import { appConfig } from '@/lib/config'
import { ensureTrack, upsertTrackFileStatus } from '@/lib/cache/store'
import { hasWebdavSyncableCachedMedia, processOneWebdavSyncJob } from '@/lib/webdav/sync-worker'
import { processOneArchiveTrackJob } from '@/lib/archive/track'
import { enqueueRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
import { cleanupTrackCache } from '@/lib/cache/track-cache-cleanup'
import { getRemoteMapping, getRemoteMappingByRemote, upsertRemoteMapping } from '@/lib/db/remote-mappings'
import {
  claimJobById,
  claimNextJob,
  clearJobsByStatus,
  clearStaleRunningJobs,
  completeJob,
  createJob,
  failJob,
  failExhaustedQueuedJobs,
  getJob,
  requeueJob,
  serializeJobError,
} from '@/lib/jobs'
import { getJobSummary, listJobs } from '@/lib/jobs/status'
import { processWorkerTick } from '@/worker/index'
import { saveQQLoginCookie } from '@/lib/db/qq-session'

import {
  enqueuePendingWebdavTrackSyncs,
  reconcilePendingWebdavTrackSyncs,
  replayFailedWebdavTrackSyncs,
  requestUserTrackSync,
} from '@/lib/webdav/sync'

const TEST_QQ_UIN = '998001'
const TEST_WEBDAV_DSN = 'https://webdav-user:webdav-pass@webdav.example/dav/music'

function configureTestAccountWebdavOnly(): void {
  saveQQLoginCookie(`uin=o${TEST_QQ_UIN}; qm_keyst=test-key`)
  db.prepare(`
    UPDATE accounts
    SET emby_source_webdav_dsn = @sourceWebdavDsn WHERE qq_uin = @qqUin
  `).run({
    qqUin: TEST_QQ_UIN,
    sourceWebdavDsn: TEST_WEBDAV_DSN,
  })
}

function mockExistingWebdav(paths: string[]): typeof fetch {
  return async (url, init) => {
    const target = new URL(String(url))
    assert.equal(target.hostname, 'webdav.example')
    assert.equal(init?.method, 'HEAD')
    paths.push(target.pathname)
    return new Response(null, { status: 200 })
  }
}

test('job lifecycle claim complete and retry states', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'tag_track_file'").run()

  const created = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/example.flac' },
  })

  const claimed = claimNextJob<{ trackFileId: number }>({ type: 'tag_track_file' })
  assert.equal(claimed?.id, created.id)
  assert.equal(claimed?.status, 'running')
  assert.equal(claimed?.attempts, 1)

  requeueJob(created.id, 'transient')
  const requeued = getJob(created.id)
  assert.equal(requeued?.status, 'queued')
  assert.equal(requeued?.error, 'transient')
  assert.ok(requeued?.nextRunAt)

  assert.equal(claimNextJob({ type: 'tag_track_file' }), null)
  db.prepare("UPDATE jobs SET next_run_at = datetime('now', '-1 second') WHERE id = ?").run(created.id)
  const claimedAgain = claimNextJob({ type: 'tag_track_file' })
  assert.equal(claimedAgain?.id, created.id)
  assert.equal(claimedAgain?.attempts, 2)
  assert.equal(claimedAgain?.nextRunAt, null)

  failJob(created.id, new Error('terminal'))
  assert.equal(getJob(created.id)?.status, 'failed')
  assert.equal(getJob(created.id)?.error, 'terminal')

  completeJob(created.id)
  assert.equal(getJob(created.id)?.status, 'completed')
  assert.equal(getJob(created.id)?.error, null)
})

test('job errors preserve fetch failure causes for diagnostics', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'tag_track_file'").run()
  const created = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/cause.flac' },
  })
  const cause = Object.assign(new Error('connect ECONNREFUSED 172.16.3.1:5243'), {
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '172.16.3.1',
    port: 5243,
  })
  const error = new Error('fetch failed', { cause })

  const serialized = serializeJobError(error)
  failJob(created.id, error)

  assert.match(serialized, /fetch failed/)
  assert.match(serialized, /connect ECONNREFUSED 172\.16\.3\.1:5243/)
  assert.match(serialized, /code=ECONNREFUSED/)
  assert.equal(getJob(created.id)?.error, serialized)
})

test('pending WebDAV sync requests are removed once their job is enqueued', () => {
  const songmid = `REQUEST_LIFECYCLE_${Date.now()}`
  configureTestAccountWebdavOnly()
  const musicInfo = { source: 'tx' as const, songmid, name: 'Request Lifecycle', singer: 'Tester' }
  const track = ensureTrack(musicInfo)
  const userId = TEST_QQ_UIN
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
  db.prepare('DELETE FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?').run(userId, track.id)

  assert.equal(requestUserTrackSync(userId, track.id, 'playback'), true)
  assert.ok(db.prepare('SELECT 1 FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?').get(userId, track.id))

  enqueuePendingWebdavTrackSyncs(musicInfo)

  assert.equal(db.prepare('SELECT 1 FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?').get(userId, track.id), undefined)
  assert.ok(db.prepare("SELECT 1 FROM jobs WHERE type = 'sync_webdav_track' AND user_id = ? AND json_extract(payload_json, '$.songmid') = ?").get(userId, songmid))
})

test('legacy WebDAV sync requests are reconciled once and deduplicated', () => {
  const songmid = `REQUEST_RECONCILE_${Date.now()}`
  configureTestAccountWebdavOnly()
  const userId = TEST_QQ_UIN
  const musicInfo = { source: 'tx' as const, songmid, name: 'Reconcile', singer: 'Tester' }
  const track = ensureTrack(musicInfo)
  const filePath = path.join(appConfig.musicDir, 'Reconcile', `${songmid}.mp3`)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, 'audio')
  upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: filePath })
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
  db.prepare(`
    INSERT INTO user_track_sync_requests (user_id, track_id, reason, status, updated_at)
    VALUES (?, ?, 'playback', 'queued', CURRENT_TIMESTAMP)
  `).run(userId, track.id)

  try {
    const dryRun = reconcilePendingWebdavTrackSyncs({ dryRun: true })
    assert.ok(dryRun.total >= 1)
    assert.ok(dryRun.enqueued >= 1)
    assert.ok(db.prepare('SELECT 1 FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?').get(userId, track.id))

    const applied = reconcilePendingWebdavTrackSyncs()
    assert.ok(applied.total >= 1)
    assert.ok(applied.enqueued >= 1)
    assert.equal(db.prepare('SELECT 1 FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?').get(userId, track.id), undefined)
    const jobs = db.prepare(`
      SELECT COUNT(*) AS count
      FROM jobs
      WHERE type = 'sync_webdav_track'
        AND user_id = ?
        AND json_extract(payload_json, '$.songmid') = ?
        AND status IN ('queued', 'running')
    `).get(userId, songmid) as { count: number }
    assert.equal(jobs.count, 1)

    reconcilePendingWebdavTrackSyncs()
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM user_track_sync_requests WHERE user_id = ? AND track_id = ?')
      .get(userId, track.id) as { count: number }).count, 0)
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare('DELETE FROM tracks WHERE id = ?').run(track.id)
    rmSync(path.dirname(filePath), { recursive: true, force: true })
  }
})

test('failed WebDAV sync combinations are dry-run and replayed without duplicates', () => {
  const readySongmid = `FAILED_REPLAY_READY_${Date.now()}`
  const missingSongmid = `FAILED_REPLAY_MISSING_${Date.now()}`
  const remoteSongmid = `FAILED_REPLAY_REMOTE_${Date.now()}`
  const userId = TEST_QQ_UIN
  configureTestAccountWebdavOnly()
  const readySong = { source: 'tx' as const, songmid: readySongmid, name: 'Replay Ready', singer: 'Tester' }
  const missingSong = { source: 'tx' as const, songmid: missingSongmid, name: 'Replay Missing', singer: 'Tester' }
  const remoteSong = { source: 'tx' as const, songmid: remoteSongmid, name: 'Replay Remote', singer: 'Tester' }
  const readyTrack = ensureTrack(readySong)
  const missingTrack = ensureTrack(missingSong)
  const remoteTrack = ensureTrack(remoteSong)
  const filePath = path.join(appConfig.musicDir, 'Replay', `${readySongmid}.mp3`)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, 'audio')
  upsertTrackFileStatus(readyTrack.id, '320k', 'ready', { finalPath: filePath })

  const createFailed = (song: typeof readySong) => {
    const job = createJob({
      type: 'sync_webdav_track',
      userId,
      payload: { source: 'tx', songmid: song.songmid, musicInfo: song },
    })
    failJob(job.id, 'old WebDAV endpoint failed')
    return job
  }

  try {
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') IN (?, ?)")
      .run(readySongmid, missingSongmid)
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?")
      .run(remoteSongmid)
    db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?")
      .run(remoteSongmid)
    createFailed(readySong)
    createFailed(readySong)
    createFailed(missingSong)
    createFailed(remoteSong)
    db.prepare(`
      INSERT INTO sync_events (user_id, type, status, payload_json, updated_at)
      VALUES (?, 'webdav', 'uploaded', ?, CURRENT_TIMESTAMP)
    `).run(userId, JSON.stringify({
      source: 'tx',
      songmid: remoteSongmid,
      embyPath: 'Replay/Tester - Replay Remote.mp3',
      uploadedPaths: ['Replay/Tester - Replay Remote.mp3'],
    }))

    const dryRun = replayFailedWebdavTrackSyncs({ userId, dryRun: true, limit: 50 })
    assert.ok(dryRun.eligible >= 2)
    assert.ok(dryRun.skippedNoCache >= 1)
    assert.equal(dryRun.enqueued, 0)
    assert.equal((db.prepare(`
      SELECT COUNT(*) AS count
      FROM jobs
      WHERE type = 'sync_webdav_track'
        AND user_id = ?
        AND json_extract(payload_json, '$.songmid') = ?
    `).get(userId, readySongmid) as { count: number }).count, 2)

    const applied = replayFailedWebdavTrackSyncs({ userId, dryRun: false, limit: 50 })
    assert.ok(applied.eligible >= 2)
    assert.ok(applied.enqueued >= 2)
    const replayed = db.prepare(`
      SELECT id, status
      FROM jobs
      WHERE type = 'sync_webdav_track'
        AND user_id = ?
        AND json_extract(payload_json, '$.songmid') = ?
      ORDER BY id ASC
    `).all(userId, readySongmid) as Array<{ id: number; status: string }>
    assert.equal(replayed.length, 3)
    assert.deepEqual(replayed.slice(0, 2).map(job => job.status), ['failed', 'failed'])
    assert.equal(replayed[2]?.status, 'queued')

    const repeated = replayFailedWebdavTrackSyncs({ userId, dryRun: false, limit: 50 })
    assert.equal(repeated.enqueued, 0)
    assert.equal((db.prepare(`
      SELECT COUNT(*) AS count
      FROM jobs
      WHERE type = 'sync_webdav_track'
        AND user_id = ?
        AND json_extract(payload_json, '$.songmid') = ?
    `).get(userId, readySongmid) as { count: number }).count, 3)
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') IN (?, ?)")
      .run(readySongmid, missingSongmid)
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?")
      .run(remoteSongmid)
    db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?")
      .run(remoteSongmid)
    db.prepare('DELETE FROM tracks WHERE id IN (?, ?, ?)').run(readyTrack.id, missingTrack.id, remoteTrack.id)
    rmSync(path.dirname(filePath), { recursive: true, force: true })
  }
})

test('job retry helpers do not leave exhausted queued jobs claimable', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'tag_track_file'").run()

  const created = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/exhausted.flac' },
  })
  db.prepare("UPDATE jobs SET attempts = 3 WHERE id = ?").run(created.id)

  assert.equal(claimNextJob({ type: 'tag_track_file', maxAttempts: 3 }), null)
  assert.equal(claimNextJob({ type: 'tag_track_file', maxAttempts: 4 })?.id, created.id)

  requeueJob(created.id, 'exhausted', 4)
  const exhausted = getJob(created.id)
  assert.equal(exhausted?.status, 'failed')
  assert.equal(exhausted?.error, 'exhausted')

  const manual = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/manual-exhausted.flac' },
  })
  db.prepare("UPDATE jobs SET attempts = 3 WHERE id = ?").run(manual.id)
  assert.equal(claimNextJob({ type: 'tag_track_file', maxAttempts: 3 }), null)
  assert.equal(claimJobById({ id: manual.id, type: 'tag_track_file', maxAttempts: 3 }), null)
  db.prepare("DELETE FROM jobs WHERE type = 'tag_track_file'").run()
})

test('exhausted queued jobs are failed during queue maintenance', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()

  const exhausted = createJob({
    type: 'sync_webdav_track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `EXHAUSTED_QUEUED_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const retryable = createJob({
    type: 'sync_webdav_track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `RETRYABLE_QUEUED_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'b', name: 'B', singer: 'C' } },
  })
  db.prepare("UPDATE jobs SET attempts = 3, next_run_at = datetime('now', '-1 minute'), error = 'Recovered stale running job' WHERE id = ?").run(exhausted.id)
  db.prepare("UPDATE jobs SET attempts = 2, next_run_at = datetime('now', '-1 minute') WHERE id = ?").run(retryable.id)

  assert.deepEqual(failExhaustedQueuedJobs(3), { failed: 1 })
  assert.equal(getJob(exhausted.id)?.status, 'failed')
  assert.equal(getJob(exhausted.id)?.error, 'Recovered stale running job')
  assert.equal(getJob(exhausted.id)?.nextRunAt, null)
  assert.equal(getJob(retryable.id)?.status, 'queued')
})

test('remote emby mappings are isolated by XMusic user id', () => {
  const songmid = `REMOTE_MAPPING_USER_${Date.now()}`
  const localKey = `tx:${songmid}`
  db.prepare("DELETE FROM remote_mappings WHERE local_type = 'track' AND local_key = ? AND remote = 'emby'").run(localKey)
  try {
    upsertRemoteMapping({
      userId: 'user-a',
      localType: 'track',
      localKey,
      remote: 'emby',
      remoteId: 'emby-user-a-track',
    })
    upsertRemoteMapping({
      userId: 'user-b',
      localType: 'track',
      localKey,
      remote: 'emby',
      remoteId: 'emby-user-b-track',
    })

    assert.equal(getRemoteMapping({ userId: 'user-a', localType: 'track', localKey, remote: 'emby' })?.remoteId, 'emby-user-a-track')
    assert.equal(getRemoteMapping({ userId: 'user-b', localType: 'track', localKey, remote: 'emby' })?.remoteId, 'emby-user-b-track')
    assert.equal(getRemoteMappingByRemote({ userId: 'user-a', remote: 'emby', remoteId: 'emby-user-b-track' })?.localKey, undefined)
    assert.equal(getRemoteMappingByRemote({ userId: 'user-b', remote: 'emby', remoteId: 'emby-user-b-track' })?.localKey, localKey)
  } finally {
    db.prepare("DELETE FROM remote_mappings WHERE local_type = 'track' AND local_key = ? AND remote = 'emby'").run(localKey)
  }
})

test('job status helpers list jobs and summarize states', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()

  const queued = createJob({
    type: 'sync_webdav_track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `JOB_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const failed = createJob({
    type: 'sync_webdav_track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `JOB_FAIL_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'c', name: 'C', singer: 'D' } },
  })
  failJob(failed.id, 'no file')

  const summary = getJobSummary()
  assert.ok(summary.queued >= 1)
  assert.ok(summary.failed >= 1)
  assert.ok(summary.byType.sync_webdav_track)

  const listed = listJobs({ type: 'sync_webdav_track', limit: 10 })
  assert.ok(listed.some(job => job.id === queued.id))
  assert.ok(listed.some(job => job.id === failed.id))
})

test('stale running jobs are recovered until max attempts', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()

  const retryable = createJob({
    type: 'sync_webdav_track',
    status: 'running',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `STALE_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const exhausted = createJob({
    type: 'sync_webdav_track',
    status: 'running',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `STALE_EXHAUSTED_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'b', name: 'B', singer: 'C' } },
  })
  const fresh = createJob({
    type: 'sync_webdav_track',
    status: 'running',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `FRESH_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'c', name: 'C', singer: 'D' } },
  })
  db.prepare("UPDATE jobs SET attempts = 1, updated_at = datetime('now', '-1 hour') WHERE id = ?").run(retryable.id)
  db.prepare("UPDATE jobs SET attempts = 3, updated_at = datetime('now', '-1 hour') WHERE id = ?").run(exhausted.id)

  assert.deepEqual(clearStaleRunningJobs({ olderThanSeconds: 60, maxAttempts: 3 }), { requeued: 1, failed: 1 })
  assert.equal(getJob(retryable.id)?.status, 'queued')
  assert.equal(getJob(retryable.id)?.error, 'Recovered stale running job')
  assert.ok(getJob(retryable.id)?.nextRunAt)
  assert.equal(getJob(exhausted.id)?.status, 'failed')
  assert.equal(getJob(exhausted.id)?.error, 'Cleared stale running job after max attempts')
  assert.equal(getJob(fresh.id)?.status, 'running')
})

test('terminal jobs can be cleared by status', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'tag_track_file'").run()
  db.prepare("DELETE FROM jobs WHERE status IN ('failed', 'completed')").run()

  const queued = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/queued.flac' },
  })
  const running = createJob({
    type: 'tag_track_file',
    status: 'running',
    payload: { trackFileId: Date.now() + 1, rawPath: '/tmp/running.flac' },
  })
  const failed = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now() + 2, rawPath: '/tmp/failed.flac' },
  })
  const completed = createJob({
    type: 'tag_track_file',
    payload: { trackFileId: Date.now() + 3, rawPath: '/tmp/completed.flac' },
  })
  failJob(failed.id, 'terminal')
  completeJob(completed.id)

  assert.equal(clearJobsByStatus('failed'), 1)
  assert.equal(getJob(failed.id), null)
  assert.equal(getJob(completed.id)?.status, 'completed')
  assert.equal(getJob(queued.id)?.status, 'queued')
  assert.equal(getJob(running.id)?.status, 'running')

  assert.equal(clearJobsByStatus('completed'), 1)
  assert.equal(getJob(completed.id), null)
  assert.equal(getJob(queued.id)?.status, 'queued')
  assert.equal(getJob(running.id)?.status, 'running')
})

test('WebDAV sync job fails after max attempts when no cached file exists', async () => {
  const songmid = `SYNC_MISSING_${Date.now()}`
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  configureTestAccountWebdavOnly()

  const created = createJob({
    type: 'sync_webdav_track',
    payload: {
      source: 'tx',
      userId: TEST_QQ_UIN,
      songmid,
      musicInfo: { source: 'tx', songmid, name: 'Missing Sync', singer: 'Tester' },
    },
  })

  assert.equal(await processOneWebdavSyncJob({
    maxAttempts: 1,
    cacheWaitMs: 0,
  }), true)
  const job = getJob(created.id)
  assert.equal(job?.status, 'failed')
  assert.equal(job?.error, 'No cached file is ready for WebDAV sync yet')
})

test('WebDAV sync job waits for cached media before failing', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WAIT_CACHE_${Date.now()}`
  const rawPath = path.join(appConfig.musicDir, songmid + ".mp3")
  mkdirSync(appConfig.musicDir, { recursive: true })

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  writeFileSync(rawPath, 'fake audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Delayed Cache Sync',
      singer: 'Tester',
      types: [{ type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = mockExistingWebdav([])

    const result = processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 100,
      cachePollIntervalMs: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: rawPath, rawPath })

    assert.equal(await result, true)
    assert.equal(getJob(created.id)?.status, 'completed')
  } finally {
    rmSync(rawPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job prefers highest ready quality over newer low quality cache', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_BEST_QUALITY_${Date.now()}`
  const dir = path.join(appConfig.musicDir, 'Best Quality Artist', songmid)
  const flacPath = path.join(dir, 'Best Quality Artist - Best Quality Song.flac')
  const oggPath = path.join(dir, 'Best Quality Artist - Best Quality Song.ogg')
  const webdavPaths: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(dir, { recursive: true })
  writeFileSync(flacPath, 'flac audio')
  writeFileSync(oggPath, 'ogg audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Best Quality Song', singer: 'Best Quality Artist' }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, 'flac', 'ready', { finalPath: flacPath, sizeBytes: 49_000_000 })
    upsertTrackFileStatus(track.id, '128k', 'ready', { finalPath: oggPath, sizeBytes: 3_000_000 })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = mockExistingWebdav(webdavPaths)

    assert.equal(await processOneWebdavSyncJob(1), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.equal(path.extname(webdavPaths[0] ?? ''), '.flac')
    const flacRow = db.prepare(`
      SELECT final_path AS finalPath
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ? AND tf.quality = 'flac'
    `).get(songmid) as { finalPath: string | null } | undefined
    assert.equal(flacRow?.finalPath, flacPath)
  } finally {
    rmSync(path.join(appConfig.musicDir, 'Best Quality Artist'), { recursive: true, force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job marks stale missing highest quality without falling back to lower quality', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_STALE_CACHE_${Date.now()}`
  const missingFlacPath = path.join(appConfig.musicDir, 'missing', `${songmid}.flac`)
  const oggPath = path.join(appConfig.musicDir, 'Tester', 'Unknown Album', `Tester - ${songmid}.ogg`)

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(oggPath), { recursive: true })
  writeFileSync(oggPath, 'ogg audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Stale Cache Sync',
      singer: 'Tester',
      types: [{ type: 'flac' as const, size: '49 MB' }, { type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    const flac = upsertTrackFileStatus(track.id, 'flac', 'ready', { finalPath: missingFlacPath, sizeBytes: 49_000_000 })
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: oggPath, sizeBytes: 5_000_000 })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async () => Response.json({ error: 'should not scan lower quality' }, { status: 500 })) as typeof fetch

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 0,
    }), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'failed')
    assert.equal(job?.error, 'No cached file is ready for WebDAV sync yet')
    const flacRow = db.prepare('SELECT status, error FROM track_files WHERE id = ?').get(flac.id) as { status: string; error: string | null }
    assert.equal(flacRow.status, 'missing')
    assert.match(flacRow.error ?? '', /missing or not playable/)
  } finally {
    rmSync(oggPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job does not sync low quality when highest quality is missing', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_MASTER_ONLY_${Date.now()}`
  const lowPath = path.join(appConfig.musicDir, 'Tester', 'Unknown Album', `Tester - ${songmid}.mp3`)
  const requests: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(lowPath), { recursive: true })
  writeFileSync(lowPath, 'mp3 audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Master Only Sync',
      singer: 'Tester',
      types: [{ type: 'flac' as const, size: '49 MB' }, { type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: lowPath, sizeBytes: 5_000_000 })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request) => {
      requests.push(String(url))
      return Response.json({ Items: [] })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 0,
    }), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'failed')
    assert.equal(job?.error, 'No cached file is ready for WebDAV sync yet')
    assert.deepEqual(requests, [])
  } finally {
    rmSync(lowPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job can use cached fallback quality when explicitly allowed', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_ALLOWED_FALLBACK_${Date.now()}`
  const lowPath = path.join(appConfig.musicDir, 'Tester', 'Unknown Album', `Tester - ${songmid}.mp3`)
  const requestedPaths: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(lowPath), { recursive: true })
  writeFileSync(lowPath, 'mp3 audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Allowed Fallback Sync',
      singer: 'Tester',
      types: [{ type: 'flac' as const, size: '49 MB' }, { type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: lowPath, sizeBytes: 5_000_000 })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: {
        source: 'tx',
        userId: TEST_QQ_UIN,
        songmid,
        musicInfo,
        allowCachedQualityFallback: true,
      },
    })

    globalThis.fetch = mockExistingWebdav(requestedPaths)

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 0,
    }), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.ok(requestedPaths[0]?.endsWith('.mp3'))

  } finally {
    rmSync(lowPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job recovers failed rows that still have playable files', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_FAILED_ROW_RECOVERY_${Date.now()}`
  const finalPath = path.join(appConfig.musicDir, 'Tester', 'Unknown Album', `Tester - ${songmid}.flac`)
  const requestedPaths: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(finalPath), { recursive: true })
  writeFileSync(finalPath, 'flac audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Failed Row Recovery Sync',
      singer: 'Tester',
      types: [{ type: 'flac' as const, size: '49 MB' }],
    }
    const track = ensureTrack(musicInfo)
    const file = upsertTrackFileStatus(track.id, 'flac', 'failed', {
      finalPath,
      sizeBytes: 49_000_000,
      error: 'Redirected to non-encrypted upstream without local cache',
    })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = mockExistingWebdav(requestedPaths)

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 0,
    }), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    const recovered = db.prepare('SELECT status, error FROM track_files WHERE id = ?').get(file.id) as { status: string; error: string | null }
    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.error, null)
    assert.ok(requestedPaths[0]?.endsWith('.flac'))
  } finally {
    rmSync(finalPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('worker tick gives WebDAV sync a turn when tag processing did work', async () => {
  const calls: string[] = []
  const didWork = await processWorkerTick({
    scheduleCleanupResourceCacheJob: false,
    scheduleQQAuthSweep: false,
    async processFavoriteSync() {
      calls.push('favorite')
      return false
    },
    async processTagJob() {
      calls.push('tag')
      return true
    },
    async processWebdavSyncJob() {
      calls.push('emby')
      return true
    },
    async processCleanupResourceCacheJob() {
      calls.push('cleanup')
      return false
    },
    async processCleanupTrackCacheJob() {
      calls.push('track-cleanup')
      return false
    },
  })

  assert.equal(didWork, true)
  assert.deepEqual(calls, ['favorite', 'tag', 'emby', 'cleanup', 'track-cleanup'])
})

test('worker tick processes queued UM crypto refresh jobs', async () => {
  const calls: string[] = []
  const didWork = await processWorkerTick({
    scheduleCleanupResourceCacheJob: false,
    scheduleQQAuthSweep: false,
    processFavoriteSync: async () => false,
    async processRefreshUmCryptoJob() {
      calls.push('um')
      return true
    },
    async processTagJob() {
      calls.push('tag')
      return false
    },
    async processWebdavSyncJob() {
      calls.push('emby')
      return false
    },
    async processCleanupResourceCacheJob() {
      calls.push('cleanup')
      return false
    },
    async processCleanupTrackCacheJob() {
      calls.push('track-cleanup')
      return false
    },
  })

  assert.equal(didWork, true)
  assert.deepEqual(calls, ['um', 'tag', 'emby', 'cleanup', 'track-cleanup'])
})

test('worker tick runs the scheduled QQ authorization sweep', async () => {
  const calls: string[] = []
  const didWork = await processWorkerTick({
    scheduleCleanupResourceCacheJob: false,
    processFavoriteSync: async () => false,
    async processQQAuthSweep() {
      calls.push('qq-auth')
      return true
    },
    processRefreshUmCryptoJob: async () => false,
    processArchiveTrackJob: async () => false,
    processTagJob: async () => false,
    processWebdavSyncJob: async () => false,
    processCleanupResourceCacheJob: async () => false,
    processCleanupTrackCacheJob: async () => false,
  })

  assert.equal(didWork, true)
  assert.deepEqual(calls, ['qq-auth'])
})

test('track cache cleanup removes stale staging and inbox files', async () => {
  const oldStagingPath = path.join(appConfig.stagingDir, `old-${Date.now()}.part`)
  const recentStagingPath = path.join(appConfig.stagingDir, `recent-${Date.now()}.part`)
  const oldInboxPath = path.join(appConfig.inboxDir, `old-${Date.now()}.mp3`)
  mkdirSync(appConfig.stagingDir, { recursive: true })
  mkdirSync(appConfig.inboxDir, { recursive: true })
  writeFileSync(oldStagingPath, 'old-staging')
  writeFileSync(recentStagingPath, 'recent-staging')
  writeFileSync(oldInboxPath, 'old-inbox')
  const now = new Date()
  const oldTime = now.getTime() - 10 * 24 * 60 * 60 * 1000
  utimesSync(oldStagingPath, oldTime / 1000, oldTime / 1000)
  utimesSync(oldInboxPath, oldTime / 1000, oldTime / 1000)

  try {
    const result = await cleanupTrackCache({
      now,
      stagingTtlHours: 6,
      inboxTtlDays: 7,
      failedTtlDays: 7,
      maxBytes: 0,
    })
    assert.equal(existsSync(oldStagingPath), false)
    assert.equal(existsSync(oldInboxPath), false)
    assert.equal(existsSync(recentStagingPath), true)
    assert.equal(result.byReason.stale_staging.count, 1)
    assert.equal(result.byReason.stale_inbox.count, 1)
  } finally {
    rmSync(oldStagingPath, { force: true })
    rmSync(recentStagingPath, { force: true })
    rmSync(oldInboxPath, { force: true })
  }
})

test('track cache cleanup removes old failed track files and clears database paths', async () => {
  const songmid = `TRACK_CLEANUP_FAILED_${Date.now()}`
  const failedPath = path.join(appConfig.musicDir, 'Cleanup Failed Artist', `${songmid}.mp3`)
  mkdirSync(path.dirname(failedPath), { recursive: true })
  writeFileSync(failedPath, 'failed-audio')
  const track = ensureTrack({ source: 'tx', songmid, name: 'Failed Cleanup', singer: 'Cleanup Failed Artist' })
  const trackFile = upsertTrackFileStatus(track.id, '320k', 'failed', {
    finalPath: failedPath,
    error: 'old failure',
  })
  db.prepare("UPDATE track_files SET updated_at = datetime('now', '-10 days') WHERE id = ?").run(trackFile.id)

  try {
    const result = await cleanupTrackCache({
      failedTtlDays: 7,
      stagingTtlHours: 999,
      inboxTtlDays: 999,
      maxBytes: 0,
    })
    assert.equal(existsSync(failedPath), false)
    assert.equal(result.byReason.failed_track_file.count, 1)
    const row = db.prepare('SELECT status, final_path AS finalPath FROM track_files WHERE id = ?').get(trackFile.id) as {
      status: string
      finalPath?: string | null
    }
    assert.equal(row.status, 'evicted')
    assert.equal(row.finalPath, null)
  } finally {
    rmSync(path.join(appConfig.musicDir, 'Cleanup Failed Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})

test('track cache cleanup prunes oldest ready media when cache exceeds size limit', async () => {
  const oldSongmid = `TRACK_CLEANUP_OLD_${Date.now()}`
  const newSongmid = `TRACK_CLEANUP_NEW_${Date.now()}`
  const oldPath = path.join(appConfig.musicDir, 'Cleanup Limit Artist', `${oldSongmid}.mp3`)
  const newPath = path.join(appConfig.musicDir, 'Cleanup Limit Artist', `${newSongmid}.mp3`)
  mkdirSync(path.dirname(oldPath), { recursive: true })
  writeFileSync(oldPath, 'old-ready-audio')
  writeFileSync(newPath, 'new-ready-audio')
  const oldTrack = ensureTrack({ source: 'tx', songmid: oldSongmid, name: 'Old Ready', singer: 'Cleanup Limit Artist' })
  const newTrack = ensureTrack({ source: 'tx', songmid: newSongmid, name: 'New Ready', singer: 'Cleanup Limit Artist' })
  const oldFile = upsertTrackFileStatus(oldTrack.id, '320k', 'ready', { finalPath: oldPath, sizeBytes: 15 })
  const newFile = upsertTrackFileStatus(newTrack.id, '320k', 'ready', { finalPath: newPath, sizeBytes: 15 })
  const oldTime = Date.now() - 10_000
  utimesSync(oldPath, oldTime / 1000, oldTime / 1000)

  try {
    const result = await cleanupTrackCache({
      stagingTtlHours: 999,
      inboxTtlDays: 999,
      failedTtlDays: 999,
      maxBytes: 15,
    })
    assert.equal(existsSync(oldPath), false)
    assert.equal(existsSync(newPath), true)
    assert.equal(result.byReason.track_cache_over_limit.count, 1)
    const oldRow = db.prepare('SELECT status, final_path AS finalPath FROM track_files WHERE id = ?').get(oldFile.id) as {
      status: string
      finalPath?: string | null
    }
    const newRow = db.prepare('SELECT status, final_path AS finalPath FROM track_files WHERE id = ?').get(newFile.id) as {
      status: string
      finalPath?: string | null
    }
    assert.equal(oldRow.status, 'evicted')
    assert.equal(oldRow.finalPath, null)
    assert.equal(newRow.status, 'ready')
    assert.equal(newRow.finalPath, newPath)
  } finally {
    rmSync(path.join(appConfig.musicDir, 'Cleanup Limit Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid IN (?, ?)").run(oldSongmid, newSongmid)
  }
})

test('archive track job falls back to highest reachable declared quality', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const songmid = `ARCHIVE_FALLBACK_${Date.now()}`
  const requestedQualities: string[] = []
  db.prepare("DELETE FROM jobs WHERE type = 'archive_track'").run()
  try {
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Archive Highest Only',
      singer: 'Archive Tester',
      types: [{ type: 'flac' as const, size: '40 MB' }, { type: '320k' as const, size: '8 MB' }],
    }
    const created = createJob({
      type: 'archive_track',
      payload: { source: 'tx' as const, songmid, musicInfo, reason: 'favorite' as const },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        if (body.quality === 'flac') {
          return Response.json({ error: 'flac unavailable' }, { status: 503 })
        }
        return Response.json({ url: `https://cdn.example/audio-${body.quality}.mp3` })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('audio-bytes', { headers: { 'content-type': 'audio/mpeg' } })
      }
      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneArchiveTrackJob(1), true)
    assert.deepEqual(requestedQualities, ['flac', '320k'])
    const job = getJob(created.id)
    assert.equal(job?.status, 'completed')
    const row = db.prepare(`
      SELECT tf.quality, tf.status
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ?
        AND tf.status IN ('tagging', 'ready', 'cached_raw')
      ORDER BY CASE tf.quality WHEN 'flac' THEN 0 WHEN '320k' THEN 1 WHEN '128k' THEN 2 ELSE 3 END
      LIMIT 1
    `).get(songmid) as { quality: string; status: string } | undefined
    assert.equal(row?.quality, '320k')
    assert.match(row?.status ?? '', /^(tagging|ready|cached_raw)$/)
    const failedFlac = db.prepare(`
      SELECT tf.status
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ? AND tf.quality = 'flac'
    `).get(songmid) as { status: string } | undefined
    assert.equal(failedFlac?.status, 'failed')
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'archive_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
  }
})

test('archive track job stops after highest reachable quality succeeds', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const songmid = `ARCHIVE_HIGHEST_SUCCESS_${Date.now()}`
  const requestedQualities: string[] = []
  db.prepare("DELETE FROM jobs WHERE type = 'archive_track'").run()
  try {
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Archive Highest Success',
      singer: 'Archive Tester',
      types: [{ type: 'flac' as const, size: '40 MB' }, { type: '320k' as const, size: '8 MB' }],
    }
    const created = createJob({
      type: 'archive_track',
      payload: { source: 'tx' as const, songmid, musicInfo, reason: 'favorite' as const },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: `https://cdn.example/audio-${body.quality}.flac` })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('audio-bytes', { headers: { 'content-type': 'audio/flac' } })
      }
      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneArchiveTrackJob(1), true)
    assert.deepEqual(requestedQualities, ['flac'])
    assert.equal(getJob(created.id)?.status, 'completed')
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'archive_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
  }
})

test('archive track job retries stale active track file state', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const originalActiveStaleSeconds = process.env.TRACK_FILE_ACTIVE_STALE_SECONDS
  const songmid = `ARCHIVE_STALE_ACTIVE_${Date.now()}`
  const requestedQualities: string[] = []
  db.prepare("DELETE FROM jobs WHERE type = 'archive_track'").run()
  try {
    process.env.TRACK_FILE_ACTIVE_STALE_SECONDS = '1'
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Archive Stale Active',
      singer: 'Archive Tester',
      types: [{ type: 'flac' as const, size: '40 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, 'flac', 'resolving_url')
    db.prepare("UPDATE track_files SET updated_at = datetime('now', '-1 hour') WHERE track_id = ? AND quality = 'flac'")
      .run(track.id)
    const created = createJob({
      type: 'archive_track',
      payload: { source: 'tx' as const, songmid, musicInfo, reason: 'favorite' as const },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: `https://cdn.example/archive-${body.quality}.flac` })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('archive-audio', { headers: { 'content-type': 'audio/flac' } })
      }
      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneArchiveTrackJob(1), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(requestedQualities, ['flac'])
    const row = db.prepare(`
      SELECT tf.status
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ? AND tf.quality = 'flac'
    `).get(songmid) as { status: string } | undefined
    assert.match(row?.status ?? '', /^(tagging|ready|cached_raw)$/)
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'archive_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
    if (originalActiveStaleSeconds === undefined) delete process.env.TRACK_FILE_ACTIVE_STALE_SECONDS
    else process.env.TRACK_FILE_ACTIVE_STALE_SECONDS = originalActiveStaleSeconds
  }
})

test('archive track job takes over after a concurrent playback cache fails', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const originalWaitMs = process.env.ARCHIVE_ACTIVE_WAIT_MS
  const originalPollMs = process.env.ARCHIVE_ACTIVE_POLL_INTERVAL_MS
  const songmid = `ARCHIVE_ACTIVE_FAIL_${Date.now()}`
  const requestedQualities: string[] = []
  db.prepare("DELETE FROM jobs WHERE type = 'archive_track'").run()
  try {
    process.env.ARCHIVE_ACTIVE_WAIT_MS = '200'
    process.env.ARCHIVE_ACTIVE_POLL_INTERVAL_MS = '10'
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Archive Concurrent Playback Failure',
      singer: 'Archive Tester',
      types: [{ type: '128k' as const, size: '3 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '128k', 'resolving_url')
    const created = createJob({
      type: 'archive_track',
      payload: { source: 'tx' as const, songmid, musicInfo, reason: 'playback_completed' as const },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: 'https://cdn.example/archive-active-fail.mp3' })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('archive-audio', { headers: { 'content-type': 'audio/mpeg' } })
      }
      return Response.json({ error: 'unexpected request' }, { status: 500 })
    }) as typeof fetch

    const processing = processOneArchiveTrackJob(1)
    setTimeout(() => {
      upsertTrackFileStatus(track.id, '128k', 'failed', {
        error: 'Redirected to non-encrypted upstream without local cache',
      })
    }, 20)

    assert.equal(await processing, true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(requestedQualities, ['128k'])
    const row = db.prepare(`
      SELECT tf.status
      FROM track_files tf
      INNER JOIN tracks t ON t.id = tf.track_id
      WHERE t.source = 'tx' AND t.songmid = ? AND tf.quality = '128k'
    `).get(songmid) as { status: string } | undefined
    assert.match(row?.status ?? '', /^(tagging|ready|cached_raw)$/)
  } finally {
    db.prepare("DELETE FROM jobs WHERE json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
    if (originalWaitMs === undefined) delete process.env.ARCHIVE_ACTIVE_WAIT_MS
    else process.env.ARCHIVE_ACTIVE_WAIT_MS = originalWaitMs
    if (originalPollMs === undefined) delete process.env.ARCHIVE_ACTIVE_POLL_INTERVAL_MS
    else process.env.ARCHIVE_ACTIVE_POLL_INTERVAL_MS = originalPollMs
  }
})

test('archive track job downloads from QQ LX with WebDAV storage configured', async () => {
  const originalFetch = globalThis.fetch
  const originalLxMusicSourceScript = process.env.LX_MUSIC_SOURCE_SCRIPT
  const songmid = `ARCHIVE_QQ_LX_FIRST_${Date.now()}`
  const requestedHosts: string[] = []
  const requestedQualities: string[] = []
  db.prepare("DELETE FROM jobs WHERE type = 'archive_track'").run()
  try {
    configureTestAccountWebdavOnly()
    process.env.LX_MUSIC_SOURCE_SCRIPT = 'https://script.example/music/url?key=test-key'
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Archive QQ LX First',
      singer: 'Archive Tester',
      types: [{ type: 'flac' as const, size: '40 MB' }, { type: '320k' as const, size: '8 MB' }],
    }
    const created = createJob({
      type: 'archive_track',
      payload: { source: 'tx' as const, userId: TEST_QQ_UIN, songmid, musicInfo, reason: 'favorite' as const },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      requestedHosts.push(requestUrl.host)
      if (requestUrl.hostname === 'script.example') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { quality?: string }
        requestedQualities.push(body.quality ?? '')
        return Response.json({ url: `https://cdn.example/archive-${body.quality}.flac` })
      }
      if (requestUrl.hostname === 'cdn.example') {
        return new Response('archive-audio', { headers: { 'content-type': 'audio/flac' } })
      }
      return Response.json({ error: 'archive should not request upstream Emby' }, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneArchiveTrackJob(1), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(requestedQualities, ['flac'])
    assert.ok(requestedHosts.includes('script.example'))
    assert.ok(requestedHosts.includes('cdn.example'))
    assert.ok(!requestedHosts.includes('127.0.0.1:8096'))
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'archive_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    db.prepare("DELETE FROM accounts WHERE qq_uin = ?").run(TEST_QQ_UIN)
    globalThis.fetch = originalFetch
    if (originalLxMusicSourceScript === undefined) delete process.env.LX_MUSIC_SOURCE_SCRIPT
    else process.env.LX_MUSIC_SOURCE_SCRIPT = originalLxMusicSourceScript
  }
})

test('UM crypto refresh job downloads latest package once and reuses local version', async () => {
  const originalFetch = globalThis.fetch
  const version = `99.0.${Date.now()}`
  const toolDir = path.join(appConfig.toolsDir, 'um-crypto', version)
  const archivePath = `/tmp/x-music-um-crypto-job-${version}.tgz`
  const fixtureDir = `/tmp/x-music-um-crypto-job-fixture-${version}`

  try {
    db.prepare("DELETE FROM jobs WHERE type = 'refresh_um_crypto'").run()
    rmSync(toolDir, { recursive: true, force: true })
    rmSync(fixtureDir, { recursive: true, force: true })
    const archive = await createUmCryptoPackage({
      fixtureDir,
      archivePath,
      loader: `
'use strict';
exports.ready = Promise.resolve(true);
exports.QMC2 = class QMC2 { decrypt() {} };
exports.detectAudioType = () => ({ audioType: 'mp3', needMore: false });
`,
    })
    const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`
    const tarballUrl = `https://release.example/crypto-${version}.tgz`
    let archiveDownloads = 0

    globalThis.fetch = (async (url: string | URL | Request) => {
      const requestUrl = String(url)
      if (requestUrl.includes('/api/packages/um/npm/%40unlock-music%2Fcrypto')) {
        return Response.json({
          'dist-tags': { latest: version },
          versions: { [version]: { dist: { integrity, tarball: tarballUrl } } },
        })
      }
      if (requestUrl === tarballUrl) {
        archiveDownloads += 1
        return new Response(new Uint8Array(archive))
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    enqueueRefreshUmCryptoJob({ reason: 'startup' })
    assert.equal(await processWorkerTick({
      scheduleCleanupResourceCacheJob: false,
      scheduleQQAuthSweep: false,
      processFavoriteSync: async () => false,
      processTagJob: async () => false,
      processWebdavSyncJob: async () => false,
      processCleanupResourceCacheJob: async () => false,
    }), true)
    assert.equal(archiveDownloads, 1)

    enqueueRefreshUmCryptoJob({ reason: 'manual' })
    assert.equal(await processWorkerTick({
      scheduleCleanupResourceCacheJob: false,
      scheduleQQAuthSweep: false,
      processFavoriteSync: async () => false,
      processTagJob: async () => false,
      processWebdavSyncJob: async () => false,
      processCleanupResourceCacheJob: async () => false,
    }), true)
    assert.equal(archiveDownloads, 1)
  } finally {
    rmSync(toolDir, { recursive: true, force: true })
    rmSync(fixtureDir, { recursive: true, force: true })
    rmSync(archivePath, { force: true })
    db.prepare("DELETE FROM jobs WHERE type = 'refresh_um_crypto'").run()
    globalThis.fetch = originalFetch
  }
})

async function createUmCryptoPackage(input: {
  fixtureDir: string
  archivePath: string
  loader: string
}): Promise<Buffer> {
  rmSync(input.fixtureDir, { recursive: true, force: true })
  const distDir = path.join(input.fixtureDir, 'package', 'dist')
  mkdirSync(distDir, { recursive: true })
  writeFileSync(path.join(input.fixtureDir, 'package', 'package.json'), JSON.stringify({
    name: '@unlock-music/crypto',
    version: '0.0.0',
    main: 'dist/loader-inline.js',
  }))
  writeFileSync(path.join(distDir, 'loader-inline.js'), input.loader)
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-czf', input.archivePath, '-C', input.fixtureDir, 'package'])
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`tar exited ${code}`)))
  })
  return readFileSync(input.archivePath)
}

test('WebDAV sync job skips unsupported audio containers without scanning Emby', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_UNSUPPORTED_${Date.now()}`
  const rawPath = `/tmp/x-music-${songmid}.mgg`
  const requests: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  writeFileSync(rawPath, 'fake encrypted audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Unsupported Sync', singer: 'Tester' }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: rawPath, rawPath })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request) => {
      requests.push(String(url))
      return Response.json({}, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob(1), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'skipped')
    assert.match(job?.error ?? '', /not syncable to WebDAV/)
    assert.deepEqual(requests, [])
  } finally {
    rmSync(rawPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job reports missing account context in configuration failures', async () => {
  const songmid = `SYNC_MISSING_ACCOUNT_CONTEXT_${Date.now()}`
  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Missing Account Context', singer: 'Tester' }
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', songmid, musicInfo },
    })

    assert.equal(await processOneWebdavSyncJob(1), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'failed')
    assert.match(job?.error ?? '', /User for WebDAV sync job no longer exists/)
  } finally {
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
  }
})

test('WebDAV sync job uploads to WebDAV without upstream Emby and skips Emby refresh', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WEBDAV_ONLY_${Date.now()}`
  const relativeDir = path.join('WebDAV Only Artist', 'WebDAV Only Album')
  const finalPath = path.join(appConfig.musicDir, relativeDir, 'WebDAV Only Artist - WebDAV Only Song.flac')
  const lyricsPath = path.join(appConfig.musicDir, relativeDir, 'WebDAV Only Artist - WebDAV Only Song.lrc')
  const coverPath = path.join(appConfig.musicDir, relativeDir, 'cover.jpg')
  const requests: Array<{ method: string; hostname: string; pathname: string }> = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(finalPath), { recursive: true })
  writeFileSync(finalPath, 'fake audio')
  writeFileSync(lyricsPath, '[00:00.00]WebDAV Only Song')
  writeFileSync(coverPath, 'fake cover')
  configureTestAccountWebdavOnly()

  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'WebDAV Only Song', singer: 'WebDAV Only Artist' }
    const track = ensureTrack(musicInfo)
    const trackFile = upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath })
    db.prepare(`
      UPDATE track_files
      SET lyrics_path = ?, cover_path = ?
      WHERE id = ?
    `).run(lyricsPath, coverPath, trackFile.id)
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      const method = init?.method ?? 'GET'
      requests.push({ method, hostname: requestUrl.hostname, pathname: requestUrl.pathname })
      if (requestUrl.hostname !== 'webdav.example') return Response.json({ error: 'should not request upstream Emby' }, { status: 500 })
      if (method === 'PUT' && init?.body && typeof (init.body as { resume?: unknown }).resume === 'function') {
        await new Promise<void>((resolve, reject) => {
          const stream = init.body as unknown as NodeJS.ReadableStream
          stream.on('end', resolve)
          stream.on('error', reject)
          stream.resume()
        })
      }
      if (method === 'HEAD') return new Response(null, { status: 404 })
      return new Response(null, { status: method === 'PUT' ? 204 : 201 })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob(1), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(
      requests.filter(request => request.pathname.startsWith('/dav/')).map(request => `${request.method} ${decodeURIComponent(request.pathname)}`),
      [
        'HEAD /dav/music/WebDAV Only Artist/WebDAV Only Album/WebDAV Only Artist - WebDAV Only Song.flac',
        'MKCOL /dav/music/WebDAV Only Artist',
        'MKCOL /dav/music/WebDAV Only Artist/WebDAV Only Album',
        'PUT /dav/music/WebDAV Only Artist/WebDAV Only Album/WebDAV Only Artist - WebDAV Only Song.flac',
        'PUT /dav/music/WebDAV Only Artist/WebDAV Only Album/WebDAV Only Artist - WebDAV Only Song.lrc',
        'PUT /dav/music/WebDAV Only Artist/WebDAV Only Album/cover.jpg',
      ],
    )
    assert.equal(requests.every(request => request.hostname === 'webdav.example'), true)
    assert.equal(existsSync(path.dirname(finalPath)), true)
    const event = db.prepare(`
      SELECT status, payload_json AS payloadJson
      FROM sync_events
      WHERE type = 'webdav'
        AND json_extract(payload_json, '$.songmid') = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(songmid) as { status: string; payloadJson: string } | undefined
    assert.equal(event?.status, 'uploaded')
    assert.deepEqual(JSON.parse(event?.payloadJson ?? '{}').uploadedPaths, [
      'WebDAV Only Artist/WebDAV Only Album/WebDAV Only Artist - WebDAV Only Song.flac',
      'WebDAV Only Artist/WebDAV Only Album/WebDAV Only Artist - WebDAV Only Song.lrc',
      'WebDAV Only Artist/WebDAV Only Album/cover.jpg',
    ])
  } finally {
    rmSync(path.join(appConfig.musicDir, 'WebDAV Only Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job reuses existing WebDAV media after another account consumes the local cache', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WEBDAV_SHARED_${Date.now()}`
  const embyPath = 'Shared Artist/Shared Album/Shared Artist - Shared Song.flac'
  const requests: Array<{ method: string; pathname: string }> = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
  configureTestAccountWebdavOnly()

  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Shared Song', singer: 'Shared Artist' }
    ensureTrack(musicInfo)
    db.prepare(`
      INSERT INTO sync_events (user_id, type, status, payload_json, updated_at)
      VALUES (?, 'webdav', 'uploaded', ?, CURRENT_TIMESTAMP)
    `).run(TEST_QQ_UIN, JSON.stringify({
      userId: TEST_QQ_UIN,
      source: 'tx',
      songmid,
      embyPath,
      uploadedPaths: [embyPath],
    }))
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      const method = init?.method ?? 'GET'
      if (requestUrl.hostname !== 'webdav.example') return Response.json({ error: 'unexpected host' }, { status: 500 })
      requests.push({ method, pathname: decodeURIComponent(requestUrl.pathname) })
      return new Response(null, { status: method === 'HEAD' ? 200 : 500 })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob({ maxAttempts: 1, cacheWaitMs: 0 }), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(requests, [{
      method: 'HEAD',
      pathname: `/dav/music/${embyPath}`,
    }])
    const event = db.prepare(`
      SELECT status
      FROM sync_events
      WHERE type = 'webdav'
        AND json_extract(payload_json, '$.songmid') = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(songmid) as { status: string } | undefined
    assert.equal(event?.status, 'skipped_existing')
  } finally {
    db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job skips WebDAV upload when remote audio already exists', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WEBDAV_EXISTS_${Date.now()}`
  const relativeDir = path.join('WebDAV Existing Artist', 'WebDAV Existing Album')
  const finalPath = path.join(appConfig.musicDir, relativeDir, 'WebDAV Existing Artist - WebDAV Existing Song.flac')
  const lyricsPath = path.join(appConfig.musicDir, relativeDir, 'WebDAV Existing Artist - WebDAV Existing Song.lrc')
  const coverPath = path.join(appConfig.musicDir, relativeDir, 'cover.jpg')
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()

  mkdirSync(path.dirname(finalPath), { recursive: true })
  writeFileSync(finalPath, 'fake audio')
  writeFileSync(lyricsPath, '[00:00.00]WebDAV Existing Song')
  writeFileSync(coverPath, 'fake cover')
  configureTestAccountWebdavOnly()

  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'WebDAV Existing Song', singer: 'WebDAV Existing Artist' }
    const track = ensureTrack(musicInfo)
    const trackFile = upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath })
    db.prepare(`
      UPDATE track_files
      SET lyrics_path = ?, cover_path = ?
      WHERE id = ?
    `).run(lyricsPath, coverPath, trackFile.id)
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      const method = init?.method ?? 'GET'

      if (requestUrl.hostname === 'webdav.example') {
        requests.push({
          method,
          pathname: requestUrl.pathname,
          search: requestUrl.search,
          body: init?.body ? 'body' : undefined,
        })
        return new Response(null, { status: method === 'HEAD' ? 200 : 500 })
      }
      throw new Error('Unexpected non-WebDAV request')

    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob(1), true)
    assert.equal(getJob(created.id)?.status, 'completed')
    assert.deepEqual(
      requests
        .filter(request => request.pathname.startsWith('/dav/music/'))
        .map(request => `${request.method} ${decodeURIComponent(request.pathname)}`),
      [
        'HEAD /dav/music/WebDAV Existing Artist/WebDAV Existing Album/WebDAV Existing Artist - WebDAV Existing Song.flac',
      ],
    )
    assert.equal(existsSync(finalPath), true)
    assert.equal(existsSync(lyricsPath), true)
    assert.equal(existsSync(coverPath), true)
    const row = db.prepare(`
      SELECT status, final_path AS finalPath, lyrics_path AS lyricsPath, cover_path AS coverPath
      FROM track_files
      WHERE id = ?
    `).get(trackFile.id) as {
      status: string
      finalPath?: string | null
      lyricsPath?: string | null
      coverPath?: string | null
    }
    assert.equal(row.status, 'ready')
    assert.equal(row.finalPath, finalPath)
    assert.equal(row.lyricsPath, lyricsPath)
    assert.equal(row.coverPath, coverPath)
    const event = db.prepare(`
      SELECT status, payload_json AS payloadJson
      FROM sync_events
      WHERE type = 'webdav'
        AND json_extract(payload_json, '$.songmid') = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(songmid) as { status: string; payloadJson: string } | undefined
    assert.equal(event?.status, 'skipped_existing')
    assert.deepEqual(JSON.parse(event?.payloadJson ?? '{}').uploadedPaths, [])
  } finally {
    rmSync(path.join(appConfig.musicDir, 'WebDAV Existing Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM sync_events WHERE type = 'webdav' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync stops retrying when the WebDAV endpoint is read-only', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WEBDAV_READ_ONLY_${Date.now()}`
  const relativeDir = path.join('Read Only Artist', 'Read Only Album')
  const finalPath = path.join(appConfig.musicDir, relativeDir, `Read Only Artist - ${songmid}.flac`)
  const webdavRequests: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(path.dirname(finalPath), { recursive: true })
  writeFileSync(finalPath, 'fake audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Read Only Song', singer: 'Read Only Artist' }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requestUrl = new URL(String(url))
      const method = init?.method ?? 'GET'
      webdavRequests.push(`${method} ${requestUrl.pathname}`)
      if (method === 'PUT' && init?.body && typeof (init.body as { resume?: unknown }).resume === 'function') {
        await new Promise<void>((resolve, reject) => {
          const stream = init.body as unknown as NodeJS.ReadableStream
          stream.on('end', resolve)
          stream.on('error', reject)
          stream.resume()
        })
      }
      if (method === 'HEAD') return new Response(null, { status: 404 })
      if (method === 'MKCOL') return new Response('Conflict', { status: 409 })
      if (method === 'PUT') return new Response('Method Not Allowed', { status: 405 })
      return Response.json({}, { status: 404 })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 3,
      cacheWaitMs: 0,
    }), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'failed')
    assert.equal(job?.attempts, 1)
    assert.match(job?.error ?? '', /writable WebDAV endpoint/)
    assert.equal(webdavRequests.some(request => request.startsWith('PUT ')), true)
  } finally {
    rmSync(path.join(appConfig.musicDir, 'Read Only Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track' AND json_extract(payload_json, '$.songmid') = ?").run(songmid)
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync job waits for library final path before WebDAV upload', async () => {
  const originalFetch = globalThis.fetch
  const songmid = `SYNC_WAIT_LIBRARY_${Date.now()}`
  const inboxPath = path.join(appConfig.inboxDir, `${songmid}.mp3`)
  const webdavRequests: string[] = []

  db.prepare("DELETE FROM jobs WHERE type = 'sync_webdav_track'").run()
  mkdirSync(appConfig.inboxDir, { recursive: true })
  writeFileSync(inboxPath, 'fake audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = { source: 'tx' as const, songmid, name: 'Library Wait Sync', singer: 'Tester' }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: inboxPath, rawPath: inboxPath })
    const created = createJob({
      type: 'sync_webdav_track',
      payload: { source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo },
    })

    globalThis.fetch = (async (url: string | URL | Request) => {
      webdavRequests.push(String(url))
      return Response.json({ error: 'should not upload inbox path' }, { status: 500 })
    }) as typeof fetch

    assert.equal(await processOneWebdavSyncJob({
      maxAttempts: 1,
      cacheWaitMs: 0,
    }), true)
    const job = getJob(created.id)
    assert.equal(job?.status, 'failed')
    assert.equal(job?.error, 'No cached file is ready for WebDAV sync yet')
    assert.deepEqual(webdavRequests, [])
  } finally {
    rmSync(inboxPath, { force: true })
    globalThis.fetch = originalFetch
  }
})

test('WebDAV sync preflight rejects cached raw and pathless ready rows under WebDAV sync', async () => {
  const songmid = `SYNC_PREFLIGHT_${Date.now()}`
  const inboxPath = path.join(appConfig.inboxDir, `${songmid}.mp3`)

  mkdirSync(appConfig.inboxDir, { recursive: true })
  writeFileSync(inboxPath, 'fake audio')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Preflight Sync',
      singer: 'Tester',
      types: [{ type: 'flac', size: '40 MB' }, { type: '320k', size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, '320k', 'cached_raw', { rawPath: inboxPath })
    upsertTrackFileStatus(track.id, 'flac', 'ready')

    assert.equal(hasWebdavSyncableCachedMedia({ source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo }), false)
  } finally {
    rmSync(inboxPath, { force: true })
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})

test('WebDAV sync preflight waits for unfinished preferred quality before WebDAV sync', async () => {
  const songmid = `SYNC_PREFLIGHT_WAIT_${Date.now()}`
  const inboxPath = path.join(appConfig.inboxDir, `${songmid}.flac`)
  const readyDir = path.join(appConfig.musicDir, 'Preflight Wait Artist', songmid)
  const readyPath = path.join(readyDir, 'Preflight Wait Artist - Preflight Wait Song.mp3')

  mkdirSync(appConfig.inboxDir, { recursive: true })
  mkdirSync(readyDir, { recursive: true })
  writeFileSync(inboxPath, 'fake flac')
  writeFileSync(readyPath, 'fake mp3')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Preflight Wait Song',
      singer: 'Preflight Wait Artist',
      types: [{ type: 'flac' as const, size: '40 MB' }, { type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, 'flac', 'cached_raw', { rawPath: inboxPath })
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: readyPath })

    assert.equal(hasWebdavSyncableCachedMedia({ source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo }), false)
  } finally {
    rmSync(inboxPath, { force: true })
    rmSync(path.join(appConfig.musicDir, 'Preflight Wait Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})

test('WebDAV sync preflight does not fall back from declared pathless preferred quality under WebDAV sync', async () => {
  const songmid = `SYNC_PREFLIGHT_FALLBACK_${Date.now()}`
  const readyDir = path.join(appConfig.musicDir, 'Preflight Fallback Artist', songmid)
  const readyPath = path.join(readyDir, 'Preflight Fallback Artist - Preflight Fallback Song.mp3')

  mkdirSync(readyDir, { recursive: true })
  writeFileSync(readyPath, 'fake mp3')
  configureTestAccountWebdavOnly()
  try {
    const musicInfo = {
      source: 'tx' as const,
      songmid,
      name: 'Preflight Fallback Song',
      singer: 'Preflight Fallback Artist',
      types: [{ type: 'flac' as const, size: '40 MB' }, { type: '320k' as const, size: '5 MB' }],
    }
    const track = ensureTrack(musicInfo)
    upsertTrackFileStatus(track.id, 'flac', 'ready')
    upsertTrackFileStatus(track.id, '320k', 'ready', { finalPath: readyPath })

    assert.equal(hasWebdavSyncableCachedMedia({ source: 'tx', userId: TEST_QQ_UIN, songmid, musicInfo }), false)
  } finally {
    rmSync(path.join(appConfig.musicDir, 'Preflight Fallback Artist'), { recursive: true, force: true })
    db.prepare("DELETE FROM tracks WHERE source = 'tx' AND songmid = ?").run(songmid)
  }
})
