/**
 * The host's attachment service as far as the bridge uses it: `readImageRequest`, over the images a test names.
 * What dsh answers is a request version of the stored image fitted to the target the bridge asked for: the target's size unless
 * the test gives another, as dsh does when the byte target forces a smaller version than the long-edge box.
 */

import { Buffer } from 'node:buffer'

const STORED_PNG = { mediaType: 'image/png', bytes: 1000, width: 64, height: 48 }

/** A durable image reference, as a message carries it. */
export const imageRef = (attachmentId, extra = {}) => ({ attachmentId, ...STORED_PNG, ...extra })

/** An image block of a user or tool message. */
export const imageBlock = (ref, offloaded = false) => ({ type: 'image', attachment: ref, ...(offloaded ? { offloaded: true } : {}) })

/** The bytes the fake serves for an attachment that the test did not give any. */
export const bytesOf = ref => Buffer.from(`bytes of ${ref.attachmentId}`)

export class FakeAttachments {
  constructor() {
    /** Every read, in the order it was asked: the ref, the target and the signal handed over. */
    this.reads = []
    this.answers = new Map()
  }

  /** What one attachment answers: `data`, `bytes`, `mediaType`, `width`, `height`, a `failure` to reject with, or a `gate` promise to wait for first. */
  answer(attachmentId, answer) {
    this.answers.set(attachmentId, answer)
    return this
  }

  async readImageRequest(ref, target, signal) {
    this.reads.push({ ref, target, signal })
    const answer = this.answers.get(ref.attachmentId) ?? {}
    if (answer.gate !== undefined) await answer.gate
    if (answer.failure !== undefined) throw answer.failure
    const data = answer.data ?? bytesOf(ref)
    return {
      data: new Uint8Array(data),
      mediaType: answer.mediaType ?? ref.mediaType,
      bytes: answer.bytes ?? data.length,
      width: answer.width ?? target.width,
      height: answer.height ?? target.height,
    }
  }
}
