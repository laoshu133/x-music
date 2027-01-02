import fs from 'node:fs/promises'
import path from 'node:path'
import { parseFile } from 'music-metadata'
import type { IAudioMetadata } from 'music-metadata'
import NodeID3 from 'node-id3'
import { z } from 'zod'
import { safePathSegment, mediaPaths } from '@/lib/core/storage'
import type { TaggingInput } from '@/lib/tagging/types'

export type TaggingMode = 'builtin'

export interface TaggingResult {
  mode: TaggingMode
  finalPath: string
  warnings?: string[]
}

export interface TaggingProvider {
  tagFile(payload: TaggingInput): Promise<TaggingResult>
}

interface NormalizedMetadata {
  title?: string
  artist?: string
  artists?: string[]
  album?: string
  albumId?: string
  year?: string
  lyrics?: string
  cover?: CoverImage
}

interface CoverImage {
  data: Buffer
  mime: string
}

const envBoolean = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  if (['1', 'true', 'yes', 'on'].includes(value.toLowerCase())) return true
  if (['0', 'false', 'no', 'off'].includes(value.toLowerCase())) return false
  return value
}, z.boolean())

const supportedTagWriteExtensions = new Set(['.flac', '.mp3'])

const taggingEnv = z.object({
  TAGGING_WRITE_TAGS: envBoolean.default(true),
}).parse(process.env)

const flacBlockType = {
  streamInfo: 0,
  padding: 1,
  vorbisComment: 4,
  picture: 6,
} as const

interface FlacMetadataBlock {
  type: number
  data: Buffer
}

interface ParsedFlacFile {
  blocks: FlacMetadataBlock[]
  audioFrames: Buffer
}

const firstValue = (...values: Array<string | undefined>): string | undefined => {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

function splitArtists(value?: string): string[] | undefined {
  const artists = value
    ?.split(/[、,，/;；]+/)
    .map((artist) => artist.trim())
    .filter(Boolean)
  return artists?.length ? artists : undefined
}

function buildFinalPath(payload: TaggingInput, metadata: NormalizedMetadata): string {
  const paths = mediaPaths({ name:metadata.title ?? payload.title ?? '', singer:metadata.artist ?? payload.artist ?? '', albumName:metadata.album ?? payload.album })
  return path.join(path.dirname(payload.rawPath), 'tagged', paths.base + path.extname(payload.rawPath).toLowerCase())
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function copyForTagging(rawPath: string, targetPath: string): Promise<string> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  await fs.copyFile(rawPath, targetPath)
  return targetPath
}

function mergePayloadMetadata(payload: TaggingInput, existing?: IAudioMetadata): NormalizedMetadata {
  return {
    title: firstValue(payload.title, existing?.common.title, path.parse(payload.rawPath).name),
    artist: firstValue(payload.artist, existing?.common.artist),
    artists: splitArtists(firstValue(payload.artist, existing?.common.artist)),
    album: firstValue(payload.album, existing?.common.album),
    albumId: firstValue(payload.albumId),
    year: existing?.common.year ? String(existing.common.year) : undefined,
    lyrics: payload.lyrics,
    cover: payload.cover,
  }
}

async function readExistingMetadata(filePath: string): Promise<IAudioMetadata | undefined> {
  return parseFile(filePath, { skipCovers: true, skipPostHeaders: true }).catch(() => undefined)
}

async function writeTags(filePath: string, metadata: NormalizedMetadata): Promise<string | undefined> {
  if (!taggingEnv.TAGGING_WRITE_TAGS) return 'tag writing disabled'

  const ext = path.extname(filePath).toLowerCase()
  if (!supportedTagWriteExtensions.has(ext)) {
    return `tag writing unsupported for ${ext || 'unknown extension'}`
  }

  if (ext === '.mp3') {
    const tags: NodeID3.Tags = {}
    if (metadata.title) tags.title = metadata.title
    if (metadata.artist) tags.artist = metadata.artist
    if (metadata.album) tags.album = metadata.album
    if (metadata.year) tags.year = metadata.year
    if (metadata.lyrics) tags.unsynchronisedLyrics = { language: 'zho', text: metadata.lyrics }
    if (metadata.cover) {
      tags.image = {
        mime: metadata.cover.mime,
        type: { id: NodeID3.TagConstants.AttachedPicture.PictureType.FRONT_COVER },
        description: 'Cover',
        imageBuffer: metadata.cover.data,
      }
    }
    if (metadata.albumId) {
      tags.userDefinedText = [{ description: 'QQMusic Album ID', value: metadata.albumId }]
    }

    const result = NodeID3.update(tags, filePath)
    if (result instanceof Error) throw result
    if (!result) throw new Error('MP3 tagging failed')
    return undefined
  }

  await writeFlacTags(filePath, metadata)
  return undefined
}

async function writeFlacTags(filePath: string, metadata: NormalizedMetadata): Promise<void> {
  const parsed = parseFlacFile(await fs.readFile(filePath))
  const retainedBlocks = parsed.blocks.filter(block =>
    block.type !== flacBlockType.vorbisComment && (!metadata.cover || block.type !== flacBlockType.picture) && block.type !== flacBlockType.padding
  )
  const existingVorbis = parsed.blocks.find(block => block.type === flacBlockType.vorbisComment)?.data
  const tags = mergeFlacTags(parseFlacVorbisTags(existingVorbis), metadata)
  const nextBlocks = [
    ...retainedBlocks,
    buildFlacVorbisCommentBlock(existingVorbis, tags),
    ...(metadata.cover ? [buildFlacPictureBlock(metadata.cover)] : []),
    { type: flacBlockType.padding, data: Buffer.alloc(0) },
  ]

  await fs.writeFile(filePath, Buffer.concat([
    Buffer.from('fLaC', 'ascii'),
    ...nextBlocks.map((block, index) => encodeFlacMetadataBlock(block, index === nextBlocks.length - 1)),
    parsed.audioFrames,
  ]))
}

function parseFlacFile(buffer: Buffer): ParsedFlacFile {
  if (buffer.subarray(0, 4).toString('ascii') !== 'fLaC') {
    throw new Error('The file does not appear to be a FLAC file.')
  }

  const blocks: FlacMetadataBlock[] = []
  let offset = 4
  for (;;) {
    if (offset + 4 > buffer.length) throw new Error('Invalid FLAC metadata block header')
    const firstByte = buffer.readUInt8(offset)
    const isLast = Boolean(firstByte & 0x80)
    const type = firstByte & 0x7f
    const length = buffer.readUIntBE(offset + 1, 3)
    offset += 4
    if (offset + length > buffer.length) throw new Error('Invalid FLAC metadata block length')
    blocks.push({ type, data: buffer.subarray(offset, offset + length) })
    offset += length
    if (isLast) break
  }

  if (!blocks.some(block => block.type === flacBlockType.streamInfo)) {
    throw new Error('Invalid FLAC file: missing STREAMINFO block')
  }

  return {
    blocks,
    audioFrames: buffer.subarray(offset),
  }
}

function parseFlacVorbisTags(block: Buffer | undefined): { vendor: string; comments: string[] } {
  if (!block) return { vendor: 'XMusic', comments: [] }
  if (block.length < 8) return { vendor: 'XMusic', comments: [] }

  const vendorLength = block.readUInt32LE(0)
  let offset = 4
  if (offset + vendorLength + 4 > block.length) return { vendor: 'XMusic', comments: [] }
  const vendor = block.subarray(offset, offset + vendorLength).toString('utf8')
  offset += vendorLength
  const commentCount = block.readUInt32LE(offset)
  offset += 4
  const comments: string[] = []
  for (let index = 0; index < commentCount && offset + 4 <= block.length; index += 1) {
    const length = block.readUInt32LE(offset)
    offset += 4
    if (offset + length > block.length) break
    comments.push(block.subarray(offset, offset + length).toString('utf8'))
    offset += length
  }
  return { vendor: vendor || 'XMusic', comments }
}

function mergeFlacTags(
  existing: { vendor: string; comments: string[] },
  metadata: NormalizedMetadata,
): { vendor: string; comments: string[] } {
  const replaceNames = new Set(['TITLE', 'ARTIST', 'ALBUM', 'DATE', 'QQMUSIC_ALBUMID'])
  if (metadata.lyrics) replaceNames.add('LYRICS')
  const comments = existing.comments.filter(comment => !replaceNames.has(comment.split('=', 1)[0]?.toUpperCase() ?? ''))
  appendFlacTags(comments, 'TITLE', metadata.title)
  appendFlacTags(comments, 'ARTIST', metadata.artists?.length ? metadata.artists : metadata.artist)
  appendFlacTags(comments, 'ALBUM', metadata.album)
  appendFlacTags(comments, 'DATE', metadata.year)
  appendFlacTags(comments, 'LYRICS', metadata.lyrics)
  appendFlacTags(comments, 'QQMUSIC_ALBUMID', metadata.albumId)
  return { vendor: existing.vendor, comments }
}

function appendFlacTags(comments: string[], name: string, value: string | string[] | undefined): void {
  const values = Array.isArray(value) ? value : value ? [value] : []
  for (const item of values) {
    const trimmed = item.trim()
    if (trimmed) comments.push(`${name}=${trimmed}`)
  }
}

function buildFlacVorbisCommentBlock(
  existingBlock: Buffer | undefined,
  tags: { vendor: string; comments: string[] },
): FlacMetadataBlock {
  const vendor = Buffer.from(tags.vendor, 'utf8')
  const parts = [uint32LE(vendor.length), vendor, uint32LE(tags.comments.length)]
  for (const comment of tags.comments) {
    const encoded = Buffer.from(comment, 'utf8')
    parts.push(uint32LE(encoded.length), encoded)
  }
  const data = Buffer.concat(parts)
  if (existingBlock && data.length <= existingBlock.length) {
    return { type: flacBlockType.vorbisComment, data: Buffer.concat([data, Buffer.alloc(existingBlock.length - data.length)]) }
  }
  return { type: flacBlockType.vorbisComment, data }
}

function buildFlacPictureBlock(cover: CoverImage): FlacMetadataBlock {
  if (cover.mime !== 'image/jpeg' && cover.mime !== 'image/png') {
    throw new Error(`only support image/jpeg and image/png picture temporarily, current import ${cover.mime}`)
  }
  const dimensions = readImageDimensions(cover.data)
  const mime = Buffer.from(cover.mime, 'ascii')
  const description = Buffer.alloc(0)
  return {
    type: flacBlockType.picture,
    data: Buffer.concat([
      uint32BE(3),
      uint32BE(mime.length),
      mime,
      uint32BE(description.length),
      description,
      uint32BE(dimensions.width),
      uint32BE(dimensions.height),
      uint32BE(24),
      uint32BE(0),
      uint32BE(cover.data.length),
      cover.data,
    ]),
  }
}

function readImageDimensions(data: Buffer): { width: number; height: number } {
  const pngSignature = '89504e470d0a1a0a'
  if (data.length >= 24 && data.subarray(0, 8).toString('hex') === pngSignature) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }

  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = data[offset + 1]
      offset += 2
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > data.length) break
      const segmentLength = data.readUInt16BE(offset)
      if (segmentLength < 2 || offset + segmentLength > data.length) break
      if (isJpegStartOfFrame(marker)) {
        return {
          height: data.readUInt16BE(offset + 3),
          width: data.readUInt16BE(offset + 5),
        }
      }
      offset += segmentLength
    }
  }

  return { width: 0, height: 0 }
}

function isJpegStartOfFrame(marker: number): boolean {
  return marker >= 0xc0
    && marker <= 0xcf
    && marker !== 0xc4
    && marker !== 0xc8
    && marker !== 0xcc
}

function encodeFlacMetadataBlock(block: FlacMetadataBlock, isLast: boolean): Buffer {
  if (block.type < 0 || block.type > 0x7f) throw new Error(`Invalid FLAC metadata block type: ${block.type}`)
  if (block.data.length > 0xffffff) throw new Error(`FLAC metadata block is too large: ${block.data.length}`)
  const header = Buffer.alloc(4)
  header.writeUInt8(block.type | (isLast ? 0x80 : 0), 0)
  header.writeUIntBE(block.data.length, 1, 3)
  return Buffer.concat([header, block.data])
}

function uint32LE(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}

function uint32BE(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

async function tagWithBuiltinProvider(payload: TaggingInput): Promise<TaggingResult> {
  const existing = await readExistingMetadata(payload.rawPath)
  const metadata = mergePayloadMetadata(payload, existing)
  const targetPath = buildFinalPath(payload, metadata)
  const finalPath = await copyForTagging(payload.rawPath, targetPath)
  const warnings: string[] = []

  const shouldWriteTags = supportedTagWriteExtensions.has(path.extname(finalPath).toLowerCase())
  const writeWarning = shouldWriteTags
    ? await writeTags(finalPath, metadata)
    : `tag writing unsupported for ${path.extname(finalPath).toLowerCase() || 'unknown extension'}`
  if (writeWarning) warnings.push(writeWarning)

  return {
    mode: 'builtin',
    finalPath,
    warnings: warnings.length ? warnings : undefined,
  }
}

export function createTaggingProvider(): TaggingProvider {
  return {
    async tagFile(payload) {
      if (!await pathExists(payload.rawPath)) {
        throw new Error(`Staged audio does not exist: ${payload.rawPath}`)
      }

      return tagWithBuiltinProvider(payload)
    },
  }
}

export const taggingInternals = {
  safePathSegment,
  buildFinalPath,
  mergePayloadMetadata,
}
