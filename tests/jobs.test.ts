import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { db } from '@/lib/db'
import { appConfig } from '@/lib/config'
import { enqueueRefreshUmCryptoJob, processOneRefreshUmCryptoJob } from '@/lib/cache/um-crypto-job'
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
const TEST_QQ_UIN = '998001'
test('job lifecycle claim complete and retry states', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'storage.cleanup'").run()

  const created = createJob({
    type: 'storage.cleanup',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/example.flac' },
  })

  const claimed = claimNextJob<{ trackFileId: number }>({ type: 'storage.cleanup' })
  assert.equal(claimed?.id, created.id)
  assert.equal(claimed?.status, 'running')
  assert.equal(claimed?.attempts, 1)

  requeueJob(created.id, 'transient')
  const requeued = getJob(created.id)
  assert.equal(requeued?.status, 'queued')
  assert.equal(requeued?.error, 'transient')
  assert.ok(requeued?.nextRunAt)

  assert.equal(claimNextJob({ type: 'storage.cleanup' }), null)
  db.prepare("UPDATE jobs SET next_run_at = datetime('now', '-1 second') WHERE id = ?").run(created.id)
  const claimedAgain = claimNextJob({ type: 'storage.cleanup' })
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
  db.prepare("DELETE FROM jobs WHERE type = 'storage.cleanup'").run()
  const created = createJob({
    type: 'storage.cleanup',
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

test('job retry helpers do not leave exhausted queued jobs claimable', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'storage.cleanup'").run()

  const created = createJob({
    type: 'storage.cleanup',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/exhausted.flac' },
  })
  db.prepare("UPDATE jobs SET attempts = 3 WHERE id = ?").run(created.id)

  assert.equal(claimNextJob({ type: 'storage.cleanup', maxAttempts: 3 }), null)
  assert.equal(claimNextJob({ type: 'storage.cleanup', maxAttempts: 4 })?.id, created.id)

  requeueJob(created.id, 'exhausted', 4)
  const exhausted = getJob(created.id)
  assert.equal(exhausted?.status, 'failed')
  assert.equal(exhausted?.error, 'exhausted')

  const manual = createJob({
    type: 'storage.cleanup',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/manual-exhausted.flac' },
  })
  db.prepare("UPDATE jobs SET attempts = 3 WHERE id = ?").run(manual.id)
  assert.equal(claimNextJob({ type: 'storage.cleanup', maxAttempts: 3 }), null)
  assert.equal(claimJobById({ id: manual.id, type: 'storage.cleanup', maxAttempts: 3 }), null)
  db.prepare("DELETE FROM jobs WHERE type = 'storage.cleanup'").run()
})

test('exhausted queued jobs are failed during queue maintenance', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'archive.track'").run()

  const exhausted = createJob({
    type: 'archive.track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `EXHAUSTED_QUEUED_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const retryable = createJob({
    type: 'archive.track',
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

test('job status helpers list jobs and summarize states', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'archive.track'").run()

  const queued = createJob({
    type: 'archive.track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `JOB_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const failed = createJob({
    type: 'archive.track',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `JOB_FAIL_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'c', name: 'C', singer: 'D' } },
  })
  failJob(failed.id, 'no file')

  const summary = getJobSummary()
  assert.ok(summary.queued >= 1)
  assert.ok(summary.failed >= 1)
  assert.ok(summary.byType['archive.track'])

  const listed = listJobs({ type: 'archive.track', limit: 10 })
  assert.ok(listed.some(job => job.id === queued.id))
  assert.ok(listed.some(job => job.id === failed.id))
})

test('stale running jobs are recovered until max attempts', () => {
  db.prepare("DELETE FROM jobs WHERE type = 'archive.track'").run()

  const retryable = createJob({
    type: 'archive.track',
    status: 'running',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `STALE_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'a', name: 'A', singer: 'B' } },
  })
  const exhausted = createJob({
    type: 'archive.track',
    status: 'running',
    payload: { source: 'tx', userId: TEST_QQ_UIN, songmid: `STALE_EXHAUSTED_${Date.now()}`, musicInfo: { source: 'tx', songmid: 'b', name: 'B', singer: 'C' } },
  })
  const fresh = createJob({
    type: 'archive.track',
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
  db.prepare("DELETE FROM jobs WHERE type = 'storage.cleanup'").run()
  db.prepare("DELETE FROM jobs WHERE status IN ('failed', 'completed')").run()

  const queued = createJob({
    type: 'storage.cleanup',
    payload: { trackFileId: Date.now(), rawPath: '/tmp/queued.flac' },
  })
  const running = createJob({
    type: 'storage.cleanup',
    status: 'running',
    payload: { trackFileId: Date.now() + 1, rawPath: '/tmp/running.flac' },
  })
  const failed = createJob({
    type: 'storage.cleanup',
    payload: { trackFileId: Date.now() + 2, rawPath: '/tmp/failed.flac' },
  })
  const completed = createJob({
    type: 'storage.cleanup',
    dedupeKey: 'other', payload: {},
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

test('UM crypto refresh job downloads latest package once and reuses local version', async () => {
  const originalFetch = globalThis.fetch
  const version = `99.0.${Date.now()}`
  const toolDir = path.join(appConfig.toolsDir, 'um-crypto', version)
  const archivePath = `/tmp/x-music-um-crypto-job-${version}.tgz`
  const fixtureDir = `/tmp/x-music-um-crypto-job-fixture-${version}`

  try {
    db.prepare("DELETE FROM jobs WHERE type = 'system.dependencies.refresh'").run()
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
    assert.equal(await processOneRefreshUmCryptoJob(3), true)
    assert.equal(archiveDownloads, 1)

    enqueueRefreshUmCryptoJob({ reason: 'manual' })
    assert.equal(await processOneRefreshUmCryptoJob(3), true)
    assert.equal(archiveDownloads, 1)
  } finally {
    rmSync(toolDir, { recursive: true, force: true })
    rmSync(fixtureDir, { recursive: true, force: true })
    rmSync(archivePath, { force: true })
    db.prepare("DELETE FROM jobs WHERE type = 'system.dependencies.refresh'").run()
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
