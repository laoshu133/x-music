import { streamTrack } from '@/lib/core/playback'
import type { AccountRecord } from '@/lib/db/accounts'
import { highestAvailableQuality } from '@/lib/quality'
import type { MusicInfo } from '@/lib/types'
import { integer } from './protocol'

export async function stream(
  request: Request,
  params: URLSearchParams,
  account: AccountRecord,
  song: MusicInfo,
  download: boolean,
) {
  const format = download ? 'raw' : params.get('format')?.toLowerCase()
  const rate = format === 'raw' ? 0 : integer(params, 'maxBitRate', 0)
  const wantsMp3 = format === 'mp3' || (rate > 0 && rate <= 320)
  const quality = wantsMp3 ? (rate && rate < 320 ? '128k' : '320k') : highestAvailableQuality(song)
  const client = JSON.stringify([params.get('c') ?? '', request.headers.get('user-agent') ?? ''])
  return streamTrack(request, song, account, quality, {
    client,
    download,
    recordStart: false,
    mp3Rate: wantsMp3 ? rate || 320 : undefined,
  })
}
