import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { jobRegistry } from '@/lib/jobs/registry'

function isolated(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'xm-manual-update-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const database = path.join(root, 'test.sqlite')
  const run = (source: string) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    env: { ...process.env, MUSIC_DATA_DIR: root, DATABASE_URL: 'file:' + database },
    encoding: 'utf8', timeout: 15000,
  })
  return { root, database, run }
}

test('manual command reports rejection, keeps existing version and exits without queueing retries', t => {
  const { root, database, run } = isolated(t)
  const dir = path.join(root, 'tools/um-crypto/1.0.0/package/dist')
  mkdirSync(dir, {recursive: true})
  const loader = path.join(dir, 'loader-inline.js')
  writeFileSync(loader, '')
  const result = run(`
    globalThis.fetch = async () => new Response('token=hidden', { status: 403 })
    await import('./scripts/update-um-crypto.ts')
  `)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /本地版本 1.0.0[\s\S]*查询仓库版本/)
  assert.match(result.stderr, /HTTP 403/)
  assert.match(result.stderr, /仓库地址 https:\/\/git\.um-react\.app\/api\/packages\//)
  assert.ok(result.stderr.includes(path.join(root, 'tools/um-crypto')))
  assert.doesNotMatch(result.stderr, /维护者|权限恢复/)
  assert.match(result.stderr, /手动重试 npm run update:um-crypto/)
  assert.doesNotMatch(result.stderr, /hidden/)
  assert.ok(existsSync(loader))
  assert.equal(existsSync(database), false)
  const latest = run(`
    globalThis.fetch = async () => Response.json({
      'dist-tags': {latest:'1.0.0'}, versions:{'1.0.0':{dist:{tarball:'https://example.invalid/test'}}}
    })
    await import('./scripts/update-um-crypto.ts')
  `)
  assert.equal(latest.status, 0, latest.stderr)
  assert.match(latest.stdout, /仓库版本 1.0.0[\s\S]*无需更新/)
  assert.doesNotMatch(latest.stdout, /下载更新包/)
})

test('runtime never downloads a missing component, and restart retires old jobs', t => {
  assert.equal(Object.hasOwn(jobRegistry, 'system.dependencies.refresh'), false)
  const { run } = isolated(t)
  const first = run(`
    import assert from 'node:assert/strict'
    import { db } from './src/lib/db/index.ts'
    import { resolveUmCryptoLoaderPath } from './src/lib/cache/um-crypto.ts'
    globalThis.fetch = async () => { throw Error('unexpected network access') }
    await assert.rejects(resolveUmCryptoLoaderPath(), /已禁用自动下载/)
    for (const state of ['queued', 'running', 'failed', 'warning']) {
      db.prepare("INSERT INTO jobs(type,status,payload_json) VALUES ('system.dependencies.refresh',?, '{}')").run(state)
    }
  `)
  assert.equal(first.status, 0, first.stderr)
  const restarted = run(`
    import { db } from './src/lib/db/index.ts'
    import { getJobSummary } from './src/lib/jobs/status.ts'
    console.log(JSON.stringify(getJobSummary().byType['system.dependencies.refresh']))
  `)
  assert.equal(restarted.status, 0, restarted.stderr)
  assert.deepEqual(JSON.parse(restarted.stdout), {archived: 4})
})
