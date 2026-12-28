import assert from 'node:assert/strict'
import test from 'node:test'
import { db } from '@/lib/db'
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

test('cleanup clears warning and archived reports without touching other states', async () => {
  const { clearJobsByStatus } = await import('@/lib/jobs')
  const { isClearableStatus } = await import('@/lib/jobs/registry')
  const { readReport } = await import('@/lib/core/job-report')
  const make = (status: string) => {
    const { id } = createJob({ type: 'storage.cleanup', payload: {} })
    db.prepare('UPDATE jobs SET status=? WHERE id=?').run(status, id)
    db.prepare("INSERT INTO job_reports(job_id,result_json) VALUES (?, '{}')").run(id)
    return id
  }
  const warning = make('warning')
  const archived = make('archived')
  const selected = make('archived')
  const running = make('running')
  const queued = make('queued')
  const action = parseJobAction({ action: 'clear', ids: [running, queued, selected, selected] })!
  const result = applyJobAction(action)
  assert.deepEqual(result.changed, [selected])
  assert.deepEqual(result.skipped.map(item => item.id), [running, queued])
  assert.equal(readReport(selected), undefined)
  assert.deepEqual(readReport(archived), {})
  for (const status of ['running', 'queued', 'attention', '', null]) {
    assert.equal(isClearableStatus(status), false)
    assert.throws(() => clearJobsByStatus(status as never), /Invalid clear status/)
  }
  assert.equal(clearJobsByStatus('warning'), 1)
  assert.equal(readReport(warning), undefined)
  assert.equal(getJob(archived)?.status, 'archived')
  assert.equal(clearJobsByStatus('archived'), 1)
  assert.equal(readReport(archived), undefined)
  assert.equal(getJob(running)?.status, 'running')
  assert.equal(getJob(queued)?.status, 'queued')
})
