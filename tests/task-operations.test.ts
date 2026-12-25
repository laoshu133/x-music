import assert from 'node:assert/strict'
import test from 'node:test'
import { db } from '@/lib/db'
import { enqueueRefreshUmCryptoJob, processOneRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
import { completeJob, createJob, failJob, getJob, serializeJobError } from '@/lib/jobs'
import { getJobSummary, listJobs } from '@/lib/jobs/status'
import { applyJobAction, parseJobAction } from '@/lib/jobs/actions'

const song = { source: 'tx' as const, songmid: 'test-ops', name: 'Synthetic', singer: 'Test' }

test('bounded actions reject unknown inputs, deduplicate retries and close only equivalent failures', () => {
  for (const body of [null, { action: 'delete', ids: [1] }, { action: 'retry', ids: [-1] }, { action: 'retry', ids: Array(201).fill(1) }]) {
    assert.equal(parseJobAction(body), undefined)
  }
  const jobs = [song, song, { ...song, songmid: 'other' }].map(payload => {
    const job = createJob({ type: 'archive.track', dedupeKey: payload.songmid, payload })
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
    const job = listJobs({ type: 'system.dependencies.refresh' })[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.attempts, 1)
    db.prepare("UPDATE jobs SET updated_at=datetime('now','-48 hours') WHERE id=?").run(job.id)
    enqueueRefreshUmCryptoJob({ reason: 'startup' })
    assert.equal(listJobs({ type: 'system.dependencies.refresh' }).length, 1)
    const manual = enqueueRefreshUmCryptoJob({ reason: 'manual' })
    assert.ok(manual)
    assert.equal(enqueueRefreshUmCryptoJob({ reason: 'manual' }), manual)
    assert.equal(getJob(manual)?.status, 'queued')
    assert.equal(listJobs({ type: 'system.dependencies.refresh' }).length, 2)
  } finally {
    globalThis.fetch = original
  }
})
