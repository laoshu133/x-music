// Next's standalone exporter explicitly copies .env and .env.production even
// when outputFileTracingExcludes is set. Supply secrets at runtime instead.
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const output = '.next/standalone'
for (const name of await readdir(output)) {
  if (name === '.env' || name.startsWith('.env.')) await unlink(join(output, name))
  if (name === 'data') throw new Error('Unexpected application data in standalone build')
}
