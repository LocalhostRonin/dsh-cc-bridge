
import { createHash } from 'node:crypto'
import {
  IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, offloadedImageText, requestImageHandleText, requiredImageOffload,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ImageBlock, LlmImageRequestPricing, RequestMessage } from '@deepseek-ai/dsh-llm'
import { imageTierFor } from './models.ts'
import type { McpContentItem } from './tools.ts'

export const REQUEST_IMAGE_BYTES = 3_932_160
export const MAX_REQUEST_IMAGES = 100
export const MAX_REQUEST_IMAGE_BASE64_BYTES = 20 * 1024 * 1024

const VISUAL_TOKEN_EDGE = 28

type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface ImageRef {
  readonly attachmentId: string
  readonly mediaType: ImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

export interface ImageTarget {
  readonly width: number
  readonly height: number
  readonly maxBytes: number
}

export interface RequestImage {
  readonly data: Uint8Array
  readonly mediaType: ImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
}

export interface ImageAttachments {
  readImageRequest(ref: ImageRef, target: ImageTarget, signal?: AbortSignal): Promise<RequestImage>
}

export interface PromptImage {
  readonly mediaType: ImageMediaType
  readonly data: string
  readonly digest: string
}

export type Part = string | PromptImage

export interface RenderedImage {
  readonly text: string
  readonly image?: PromptImage
}

export type RenderedImages = ReadonlyMap<ContentBlock, RenderedImage>

export const NO_IMAGES: RenderedImages = new Map()

const refOf = (block: ImageBlock): ImageRef => block.attachment as ImageRef

export const requestTargetFor = (model: string, ref: ImageRef): ImageTarget => {
  const { longEdge } = imageTierFor(model)
  const { width, height } = ref
  const maxBytes = REQUEST_IMAGE_BYTES
  if (longEdge >= Math.max(width, height)) return { width, height, maxBytes }
  return width >= height
    ? { width: longEdge, height: Math.max(1, Math.round(longEdge * height / width)), maxBytes }
    : { width: Math.max(1, Math.round(longEdge * width / height)), height: longEdge, maxBytes }
}

export const imagePricing = (model: string): LlmImageRequestPricing => ({
  priceImages: images => images.map(block => {
    const ref = refOf(block)
    if (block.offloaded === true) return { visualTokens: 0, text: offloadedImageText(ref) }
    const target = requestTargetFor(model, ref)
    const grid = Math.ceil(target.width / VISUAL_TOKEN_EDGE) * Math.ceil(target.height / VISUAL_TOKEN_EDGE)
    return { visualTokens: Math.min(grid, imageTierFor(model).visualTokens), text: requestImageHandleText(ref, target) }
  }),
})

export const imageBlocksOf = (messages: readonly RequestMessage[]): ImageBlock[] => messages
  .filter(message => message.role === 'user' || message.role === 'tool')
  .flatMap(message => message.content.filter((block): block is ImageBlock => block.type === 'image'))

interface Prepared {
  readonly version: RequestImage
  readonly image: PromptImage
}

const prepare = async (
  live: readonly ImageBlock[], model: string, attachments: ImageAttachments | undefined, signal: AbortSignal | undefined,
): Promise<Readonly<Record<string, Prepared>>> => {
  if (live.length === 0) return {}
  if (attachments === undefined) {
    throw new LlmError('an image needs the attachment service, and none is registered.', 'UNSUPPORTED_CONTENT')
  }
  const refs = [...new Map(live.map(block => [refOf(block).attachmentId, refOf(block)])).values()]
  const versions = await Promise.all(refs.map(ref => attachments.readImageRequest(ref, requestTargetFor(model, ref), signal)))
  return Object.fromEntries(refs.map((ref, index) => [
    ref.attachmentId,
    {
      version: versions[index],
      image: {
        mediaType: versions[index].mediaType,
        data: Buffer.from(versions[index].data).toString('base64'),
        digest: createHash('sha256').update(versions[index].data).digest('hex'),
      },
    },
  ]))
}

export const renderImages = async (
  blocks: readonly ImageBlock[], model: string, attachments: ImageAttachments | undefined, signal: AbortSignal | undefined,
): Promise<RenderedImages> => {
  const prepared = await prepare(blocks.filter(block => block.offloaded !== true), model, attachments, signal)
  const offloadImages = requiredImageOffload(
    [{ role: 'user', content: blocks }],
    { representation: 'base64', maxBytes: MAX_REQUEST_IMAGE_BASE64_BYTES, maxImages: MAX_REQUEST_IMAGES },
    block => prepared[refOf(block).attachmentId].version.bytes,
  )
  if (offloadImages > 0) {
    throw new LlmError(
      `the request carries more images than ${MAX_REQUEST_IMAGES} or ${MAX_REQUEST_IMAGE_BASE64_BYTES} base64 bytes; `
        + `${offloadImages} more of the oldest must be offloaded.`,
      IMAGE_OFFLOAD_REQUIRED_CODE,
      { offloadImages },
    )
  }
  return new Map(blocks.map(block => {
    const ref = refOf(block)
    if (block.offloaded === true) return [block, { text: offloadedImageText(ref) }]
    const { version, image } = prepared[ref.attachmentId]
    return [block, { text: requestImageHandleText(ref, version), image }]
  }))
}

export const joinParts = (groups: readonly (readonly Part[])[], glue: string): Part[] => {
  const parts: Part[] = []
  let text = ''
  const endText = (): void => {
    if (text !== '') parts.push(text)
    text = ''
  }
  for (const [index, group] of groups.entries()) {
    if (index > 0) text += glue
    for (const part of group) {
      if (typeof part === 'string') {
        text += part
        continue
      }
      endText()
      parts.push(part)
    }
  }
  endText()
  return parts
}

export const joinLines = (lines: readonly Part[]): Part[] => joinParts(lines.map(line => [line]), '\n')

export const mcpContentOf = (parts: readonly Part[]): McpContentItem[] => parts.map(part =>
  typeof part === 'string'
    ? { type: 'text', text: part }
    : { type: 'image', data: part.data, mimeType: part.mediaType })
