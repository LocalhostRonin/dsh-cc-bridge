/**
 * What the bridge asks dsh for an image, what it does with the answer, and how pieces of text and images are put together.
 * Limits are Anthropic's vision doc and the bundled CLI's own, which README.md states and tests/readme.test.mjs holds to these constants.
 *
 * Run with: node --experimental-test-module-mocks --test tests/images.test.mjs
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, offloadedImageText, requestImageHandleText } from '@deepseek-ai/dsh-llm'
import {
  MAX_REQUEST_IMAGES, MAX_REQUEST_IMAGE_BASE64_BYTES, REQUEST_IMAGE_BYTES, imageBlocksOf, imagePricing,
  joinLines, joinParts, mcpContentOf, renderImages, requestTargetFor,
} from '../src/images.ts'
import { FakeAttachments, bytesOf, imageBlock, imageRef } from './support/fake-attachments.mjs'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const HIGH = 'claude-haiku-5-5'
const STANDARD = 'claude-haiku-4-5'

const sized = (width, height) => imageRef('sha256:big', { width, height })

test('an image is asked for at the long edge of the model\'s tier, in its own aspect, never enlarged, within the CLI\'s byte target', () => {
  const at = (model, width, height) => requestTargetFor(model, sized(width, height))
  assert.deepEqual(at(HIGH, 4000, 3000), { width: 2000, height: 1500, maxBytes: REQUEST_IMAGE_BYTES })
  assert.deepEqual(at(HIGH, 3000, 4000), { width: 1500, height: 2000, maxBytes: REQUEST_IMAGE_BYTES })
  assert.deepEqual(at(HIGH, 2000, 1000), { width: 2000, height: 1000, maxBytes: REQUEST_IMAGE_BYTES }, 'at the edge exactly')
  assert.deepEqual(at(HIGH, 64, 48), { width: 64, height: 48, maxBytes: REQUEST_IMAGE_BYTES }, 'a small image is not enlarged')
  assert.deepEqual(at(HIGH, 20000, 1), { width: 2000, height: 1, maxBytes: REQUEST_IMAGE_BYTES }, 'a sliver keeps one pixel')
  assert.deepEqual(at(HIGH, 1, 20000), { width: 1, height: 2000, maxBytes: REQUEST_IMAGE_BYTES })
  assert.deepEqual(at(STANDARD, 4000, 3000), { width: 1568, height: 1176, maxBytes: REQUEST_IMAGE_BYTES })
  assert.deepEqual(at('claude-unknown-9', 4000, 3000), { width: 1568, height: 1176, maxBytes: REQUEST_IMAGE_BYTES }, 'an unlisted model is held to the smaller tier')
  assert.equal(REQUEST_IMAGE_BYTES, 3_932_160, '3.75 MiB, the CLI\'s own raw-size target')
})

test('an image\'s price is its 28 px visual-token grid, capped by the tier, with the text that names it; an offloaded one costs its placeholder alone', () => {
  const ref = imageRef('sha256:a', { width: 1000, height: 500, name: 'a.png' })
  const huge = imageRef('sha256:b', { width: 4000, height: 4000 })
  const placeholder = imageBlock(imageRef('sha256:c'), true)

  const [one, capped, offloaded] = imagePricing(HIGH).priceImages([imageBlock(ref), imageBlock(huge), placeholder])
  assert.deepEqual(one, { visualTokens: 36 * 18, text: requestImageHandleText(ref, { width: 1000, height: 500 }) })
  assert.deepEqual(capped, { visualTokens: 4784, text: requestImageHandleText(huge, { width: 2000, height: 2000 }) }, '72 x 72 cells, capped at the high tier')
  assert.deepEqual(offloaded, { visualTokens: 0, text: offloadedImageText(placeholder.attachment) })

  const [standard] = imagePricing(STANDARD).priceImages([imageBlock(huge)])
  assert.equal(standard.visualTokens, 1568, '56 x 56 cells, capped at the standard tier')
})

test('only the images of user and tool messages are read: an assistant\'s are named, not carried', () => {
  const live = imageBlock(imageRef('sha256:a'))
  const inTool = imageBlock(imageRef('sha256:b'))
  const text = { type: 'text', text: 'hi' }
  const found = imageBlocksOf([
    { role: 'system', content: [imageBlock(imageRef('sha256:s'))] },
    { role: 'user', content: [text, live] },
    { role: 'assistant', content: [imageBlock(imageRef('sha256:x'))] },
    { role: 'tool', content: [inTool, text] },
    { role: 'developer', content: [imageBlock(imageRef('sha256:d'))] },
  ])
  assert.deepEqual(found, [live, inTool])
})

const rendered = (blocks, attachments, model = HIGH, signal = undefined) => renderImages(blocks, model, attachments, signal)

test('a live image is read once per attachment, as the target asks, and carries its bytes, their digest and the text that names it', async () => {
  const attachments = new FakeAttachments()
  const ref = imageRef('sha256:a', { width: 4000, height: 3000 })
  const again = { ...ref, name: 'second.png' }
  const first = imageBlock(ref)
  const second = imageBlock(again)
  const map = await rendered([first, second], attachments)

  assert.equal(attachments.reads.length, 1, 'one read for two occurrences of one attachment')
  assert.deepEqual(attachments.reads[0].target, requestTargetFor(HIGH, ref))
  const data = bytesOf(ref)
  const image = { mediaType: 'image/png', data: data.toString('base64'), digest: createHash('sha256').update(data).digest('hex') }
  const version = { width: 2000, height: 1500 }
  assert.deepEqual(map.get(first), { text: requestImageHandleText(ref, version), image })
  assert.deepEqual(map.get(second), { text: requestImageHandleText(again, version), image })
  assert.match(map.get(second).text, /"second\.png"/, 'each occurrence is named by its own reference')
})

test('the text beside a live image names the version dsh served, not the box the bridge asked for', async () => {
  const ref = imageRef('sha256:a', { width: 4000, height: 3000, name: 'big.png' })
  const attachments = new FakeAttachments().answer('sha256:a', { width: 1000, height: 750 })
  const block = imageBlock(ref)
  const map = await rendered([block], attachments)

  assert.deepEqual(attachments.reads[0].target, { width: 2000, height: 1500, maxBytes: REQUEST_IMAGE_BYTES })
  assert.equal(map.get(block).text, requestImageHandleText(ref, { width: 1000, height: 750 }))
  assert.match(map.get(block).text, /1000x750px/)
  assert.doesNotMatch(map.get(block).text, /2000x1500/)
})

test('the reads of different attachments run together, and carry the call\'s signal', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const attachments = new FakeAttachments().answer('sha256:a', { gate }).answer('sha256:b', { gate })
  const controller = new AbortController()
  const pending = rendered([imageBlock(imageRef('sha256:a')), imageBlock(imageRef('sha256:b'))], attachments, HIGH, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(attachments.reads.map(read => read.ref.attachmentId), ['sha256:a', 'sha256:b'], 'both are asked before either answers')
  release()
  await pending
  assert.ok(attachments.reads.every(read => read.signal === controller.signal))
})

test('a read serves the media type dsh gives it, and the digest follows the bytes', async () => {
  const attachments = new FakeAttachments()
    .answer('sha256:a', { mediaType: 'image/jpeg', data: Buffer.from('jpeg bytes') })
    .answer('sha256:b', { data: Buffer.from('other bytes') })
  const a = imageBlock(imageRef('sha256:a'))
  const b = imageBlock(imageRef('sha256:b'))
  const map = await rendered([a, b], attachments)
  assert.equal(map.get(a).image.mediaType, 'image/jpeg')
  assert.equal(map.get(a).image.data, Buffer.from('jpeg bytes').toString('base64'))
  assert.notEqual(map.get(a).image.digest, map.get(b).image.digest)
})

test('an offloaded image is not read and is named by dsh\'s placeholder, with no attachment service needed', async () => {
  const gone = imageBlock(imageRef('sha256:a', { name: 'old.png' }), true)
  const map = await rendered([gone], undefined)
  assert.deepEqual(map.get(gone), { text: offloadedImageText(gone.attachment) })

  const attachments = new FakeAttachments()
  const live = imageBlock(imageRef('sha256:b'))
  const both = await rendered([gone, live], attachments)
  assert.deepEqual(attachments.reads.map(read => read.ref.attachmentId), ['sha256:b'])
  assert.equal(both.get(gone).image, undefined)
  assert.ok(both.get(live).image)
})

test('a live image without an attachment service is refused as unsupported content', async () => {
  await assert.rejects(rendered([imageBlock(imageRef('sha256:a'))], undefined), error => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'UNSUPPORTED_CONTENT')
    return true
  })
})

test('a read that fails fails the render with the service\'s own error', async () => {
  const failure = new Error('attachment gone')
  const attachments = new FakeAttachments().answer('sha256:b', { failure })
  await assert.rejects(rendered([imageBlock(imageRef('sha256:a')), imageBlock(imageRef('sha256:b'))], attachments), error => error === failure)
})

const many = (count, offloadedFrom = count) => Array.from({ length: count }, (_, index) =>
  imageBlock(imageRef(`sha256:${index}`), index >= offloadedFrom))

const refused = async (blocks, attachments = new FakeAttachments()) => {
  const caught = await rendered(blocks, attachments).then(() => undefined, error => error)
  assert.ok(caught instanceof LlmError, 'the render fails')
  assert.equal(caught.code, IMAGE_OFFLOAD_REQUIRED_CODE)
  return caught.failure.offloadImages
}

test('a request of 100 images passes, and each one over names how many of the oldest dsh must offload', async () => {
  assert.equal(MAX_REQUEST_IMAGES, 100)
  assert.equal((await rendered(many(100), new FakeAttachments())).size, 100)
  assert.equal(await refused(many(101)), 1)
  assert.equal(await refused(many(103)), 3)
})

test('images dsh has offloaded are not counted against the limit', async () => {
  const blocks = many(150, 100)
  assert.equal((await rendered(blocks, new FakeAttachments())).size, 150)
})

test('a request of up to 20 MiB of base64 passes, and a few bytes more names the oldest image to offload, by the version\'s size and not the stored one', async () => {
  assert.equal(MAX_REQUEST_IMAGE_BASE64_BYTES, 20 * 1024 * 1024)
  const FIVE_MIB = 5 * 1024 * 1024
  const heavy = (count, bytes) => {
    const attachments = new FakeAttachments()
    const blocks = Array.from({ length: count }, (_, index) => {
      attachments.answer(`sha256:${index}`, { bytes })
      return imageBlock(imageRef(`sha256:${index}`, { bytes: 1 }))
    })
    return { attachments, blocks }
  }
  const two = heavy(2, FIVE_MIB)
  assert.equal((await rendered(two.blocks, two.attachments)).size, 2)
  const three = heavy(3, FIVE_MIB)
  assert.equal(await refused(three.blocks, three.attachments), 1, 'three 5 MiB versions are 20 MiB and four bytes of base64')
})

test('text and images join into pieces with the glue between them, one string when there are no images', () => {
  const image = { mediaType: 'image/png', data: 'AAAA', digest: 'd' }
  assert.deepEqual(joinParts([['a'], ['b', 'c'], []], '\n'), ['a\nbc\n'])
  assert.deepEqual(joinParts([['a'], [image], ['b']], '\n'), ['a\n', image, '\nb'])
  assert.deepEqual(joinParts([[image], ['b']], '\n'), [image, '\nb'], 'an image first has no text before it')
  assert.deepEqual(joinParts([['a'], [image]], '\n'), ['a\n', image], 'an image last has no text after it')
  assert.deepEqual(joinParts([[image, image]], '\n'), [image, image], 'two images in a row have nothing between them')
  assert.deepEqual(joinParts([], '\n'), [])
  assert.deepEqual(joinLines(['a', image, 'b', 'c']), ['a\n', image, '\nb\nc'])
})

test('the pieces of a tool result are MCP text and image items in order', () => {
  const image = { mediaType: 'image/webp', data: 'AAAA', digest: 'd' }
  assert.deepEqual(mcpContentOf(['a\n', image, '\nb']), [
    { type: 'text', text: 'a\n' },
    { type: 'image', data: 'AAAA', mimeType: 'image/webp' },
    { type: 'text', text: '\nb' },
  ])
})
