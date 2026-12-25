import assert from 'node:assert/strict'
import test from 'node:test'
import { db } from '@/lib/db'
import { migrateTaskHistory } from '@/lib/db/task-migration'
import { ensureTrack, getTrackFile, recoverStaleTrackFiles, upsertTrackFileStatus } from '@/lib/cache/store'
import { enqueueRefreshUmCryptoJob, processOneRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
import { completeJob, createJob, failJob, getJob, serializeJobError } from '@/lib/jobs'
import { getJobSummary, listJobs } from '@/lib/jobs/status'
import { applyJobAction, parseJobAction } from '@/lib/jobs/actions'

const song = { source: 'tx' as const, songmid: 'test-ops', name: 'Synthetic', singer: 'Test' }

test('redirects preserve ready files, recovery respects active work and both timestamp formats', () => {
  const track = ensureTrack(song)
  upsertTrackFileStatus(track.id, 'flac', 'ready')
  upsertTrackFileStatus(track.id, 'flac', 'resolving_url')
  upsertTrackFileStatus(track.id, 'flac', 'redirected')
  assert.equal(getTrackFile(track.id, 'flac')?.status, 'ready')
  upsertTrackFileStatus(track.id, '320k', 'resolving_url')
  upsertTrackFileStatus(track.id, '128k', 'streaming_and_caching')
  db.prepare("UPDATE track_files SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour') WHERE quality='320k'").run()
  assert.equal(recoverStaleTrackFiles(0), 0)
  assert.equal(recoverStaleTrackFiles(900), 1)
  assert.equal(getTrackFile(track.id, '320k')?.status, 'uncached')
  assert.equal(getTrackFile(track.id, '128k')?.status, 'streaming_and_caching')
  assert.equal(recoverStaleTrackFiles(), 0)
})

test('migration only archives old sync failures with matching account and WebDAV history', () => {
  db.prepare("DELETE FROM app_meta WHERE key='task_history_v1'").run()
  for (const userId of ['owner','other']) {
    const job = createJob({ type: 'sync_webdav_track', payload: { ...song, userId } })
    db.prepare("UPDATE jobs SET status='failed', error='Cached file format is not syncable to Emby: /app/data/private' WHERE id=?").run(job.id)
  }
  db.prepare("INSERT INTO sync_events(user_id,type,status,payload_json) VALUES('owner','webdav','uploaded',?)").run(JSON.stringify(song))
  const track = ensureTrack({ ...song, songmid: 'old-redirect' })
  upsertTrackFileStatus(track.id, '320k', 'failed', { error: 'Redirected to non-encrypted upstream without local cache' })
  upsertTrackFileStatus(track.id, '128k', 'missing', { error: 'Synced to Emby source and removed from local cache' })
  const result = migrateTaskHistory(db, false)
  assert.deepEqual(result, { redirected: 1, evicted: 1, archived: 1, legacy: 1, compacted: 0, warnings: 0 })
  assert.equal(migrateTaskHistory(db, true), undefined)
  assert.equal(getTrackFile(track.id, '320k')?.error, undefined)
  assert.equal(listJobs({ status: 'archived' })[0].userId, 'owner')
  assert.equal(listJobs({ status: 'failed' })[0].userId, 'other')
  assert.equal(applyJobAction({ action: 'retry', ids: [listJobs({ status: 'failed' })[0].id] }).changed.length, 0)
})

test('bounded actions reject unknown inputs, deduplicate retries and close only equivalent failures', () => {
  for (const body of [null, { action: 'delete', ids: [1] }, { action: 'retry', ids: [-1] }, { action: 'retry', ids: Array(201).fill(1) }]) {
    assert.equal(parseJobAction(body), undefined)
  }
  const jobs = [song, song, { ...song, songmid: 'other' }].map(payload => {
    const job = createJob({ type: 'archive_track', payload })
    failJob(job.id, new Error('403 <!doctype html>not public'))
    return job
  })
  const ids = jobs.slice(0, 2).map(job => job.id)
  const input = parseJobAction({ action: 'retry', ids: [...ids, ids[0]] })!
  assert.deepEqual(input.ids, ids)
  assert.equal(applyJobAction(input).changed.length, 1)
  assert.equal(applyJobAction(input).changed.length, 0)
  const queued = listJobs({ status: 'queued' })
  assert.equal(queued.length, 1)
  completeJob(queued[0].id)
  for (const id of ids) assert.equal(getJob(id)?.status, 'recovered')
  assert.equal(getJob(jobs[2].id)?.status, 'failed')
  assert.equal(getJob(jobs[2].id)?.error, '403 [上游返回网页]')
  assert.doesNotMatch(serializeJobError('failed https://example.com/?token=secret /app/data/private'), /secret|private/)
  const recent = getJobSummary().recentFailed
  db.prepare("UPDATE jobs SET updated_at=datetime('now','-25 hours') WHERE id=?").run(jobs[2].id)
  assert.equal(getJobSummary().recentFailed, recent - 1)
  assert.deepEqual(applyJobAction({ action: 'ignore', ids: [jobs[2].id] }).changed, [jobs[2].id])
  assert.equal(getJob(jobs[2].id)?.status, 'ignored')
})

test('403 ends scheduled updates immediately, respects cooldown on restart and allows explicit retry', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('', { status: 403 })
    enqueueRefreshUmCryptoJob({ reason: 'scheduled' })
    await processOneRefreshUmCryptoJob(3)
    const job = listJobs({ type: 'refresh_um_crypto' })[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.attempts, 1)
    db.prepare("UPDATE jobs SET updated_at=datetime('now','-48 hours') WHERE id=?").run(job.id)
    enqueueRefreshUmCryptoJob({ reason: 'startup' })
    assert.equal(listJobs({ type: 'refresh_um_crypto' }).length, 1)
    enqueueRefreshUmCryptoJob({ reason: 'manual' })
    assert.equal(listJobs({ type: 'refresh_um_crypto' }).length, 2)
  } finally {
    globalThis.fetch = original
  }
})
