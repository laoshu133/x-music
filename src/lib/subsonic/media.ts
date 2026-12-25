import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { extname } from 'node:path'
import { streamLocalFile } from '@/lib/cache/stream'
import type { AccountRecord } from '@/lib/db/accounts'
import { authorizePlayerRequest } from '@/lib/emby/handlers/auth'
import { handleAudioRequest } from '@/lib/emby/handlers/playback'
import { songVirtualId } from '@/lib/emby/virtual-ids'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import type { LocalFile } from './catalog'
import { integer, ProtocolError } from './protocol'

// Never forward Subsonic credentials to Emby, media providers or playback logs.
export function mediaRequest(request: Request, path: string) {
  const headers = new Headers()
  const range = request.headers.get('range')
  if (range) headers.set('range', range)
  return new Request(new URL(path, request.url), {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, signal: request.signal,
  })
}

async function mp3(request: Request, file: LocalFile, rate: number) {
  const headers = { 'content-type': 'audio/mpeg', 'accept-ranges': 'none' }
  if (request.method === 'HEAD') return new Response(null, { headers })
  const process = spawn('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', file.path,
    '-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-b:a', rate + 'k', '-f', 'mp3', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'] })
  const stop = () => { process.kill() }
  request.signal.addEventListener('abort', stop, { once: true })
  process.stdout.on('close', stop)
  process.once('close', () => request.signal.removeEventListener('abort', stop))
  await once(process, 'spawn')
  return new Response(Readable.toWeb(process.stdout) as BodyInit, { headers })
}

export async function stream(request: Request, params: URLSearchParams, account: AccountRecord,
  song: MusicInfo, files: LocalFile[], download: boolean) {
  const format = download ? 'raw' : params.get('format')?.toLowerCase()
  const rate = format === 'raw' ? 0 : integer(params, 'maxBitRate', 0)
  const wantsMp3 = format === 'mp3' || (rate > 0 && rate <= 320)
  if (files.length) {
    if (!wantsMp3) return streamLocalFile(files[0].path, request)
    const match = files.find(f => extname(f.path).toLowerCase() === '.mp3' && (!rate || parseInt(f.quality) <= rate))
    if (match) return streamLocalFile(match.path, request)
    return mp3(request, files[0], Math.max(32, Math.min(320, rate || 320)))
  }
  const quality = wantsMp3 ? (rate && rate < 320 ? '128k' : '320k') : highestAvailableQuality(song)
  const path = '/Audio/' + songVirtualId(song) + '/stream'
  const audio = mediaRequest(request, path + '?quality=' + quality)
  await authorizePlayerRequest(audio, account)
  const response = await handleAudioRequest(audio, path)
  if (!response) throw new ProtocolError(70, 'Song not found')
  return response
}
