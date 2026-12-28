import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV ??= 'test'
if (!process.env.DATABASE_URL || !process.env.MUSIC_DATA_DIR) {
  const root = mkdtempSync(join(tmpdir(), 'x-music-test-'))
  process.env.DATABASE_URL ??= `file:${join(root, 'test.sqlite')}`
  process.env.MUSIC_DATA_DIR ??= join(root, 'data')
}
