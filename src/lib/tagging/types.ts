import type { MusicQuality, OnlineSource } from '@/lib/types'

export interface TaggingInput {
  rawPath: string
  source: OnlineSource
  songmid: string
  quality: MusicQuality
  title?: string
  artist?: string
  album?: string
  albumId?: string
  lyrics?: string
  cover?: { data: Buffer; mime: string }
}
