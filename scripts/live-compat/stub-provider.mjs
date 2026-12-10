/**
 * For `--driver-check` only: a fake provider that stands where the bridge would, so the harness can be tried against a new
 * dsh version with no Claude request. It logs a decision line per call by the continuity rule, answers by the words of the
 * prompts in scenario.ts, and streams slowly enough to be cancelled. It is not the bridge and proves nothing about it.
 */

import { pathToFileURL } from 'node:url'

const { LlmAdapter, ToolCallId } = await import(pathToFileURL(process.env.LIVE_COMPAT_DSH_LLM_ENTRY).href)

export const name = 'livecompat-stub'
export const inject = ['llm']

const STREAM_STEP_MS = 25
const STREAM_WORDS = 400

const lastUserText = messages => {
  for (const message of messages.toReversed()) {
    if (message.role === 'user') return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  }
  return ''
}

const decisionFor = lastEnd => {
  if (lastEnd === 'clean-end') return { mode: 'resume', reason: 'prefix' }
  if (lastEnd === 'tool-calls') return { mode: 'deliver', reason: 'prefix' }
  return { mode: 'fresh', reason: 'no-record' }
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => {
    clearTimeout(timer)
    reject(signal.reason)
  }, { once: true })
})

class Stub extends LlmAdapter {
  ends = new Map()
  log = () => {}
  calls = 0

  providerInfo(provider) { return { id: provider, name: 'stub' } }
  listModels(provider) { return Promise.resolve([{ provider, id: 'stub-1', name: 'Stub', inputModalities: ['text'] }]) }
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100000 }, inputModalities: ['text'] }) }
  async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) } }

  async * stream(options) {
    const key = String(options.sessionId)
    const { mode, reason } = decisionFor(this.ends.get(key))
    this.log(`claude-bridge session: mode=${mode} reason=${reason}${mode === 'fresh' ? '' : ` from=${options.messages.length}`} session=${key.slice(-8)}`)
    this.ends.set(key, 'aborted')
    const text = lastUserText(options.messages)
    const usage = { inputTokens: 10, outputTokens: 5 }
    if (options.messages.at(-1)?.role === 'tool') {
      yield* this.say('SEEN', usage)
      this.ends.set(key, 'clean-end')
      return
    }
    const files = options.tools?.length > 0 ? [...text.matchAll(/\/\S+\.txt/g)].map(found => found[0]) : []
    if (files.length > 0) {
      for (const [index, file] of files.entries()) {
        const id = `stub-call-${++this.calls}`
        const args = JSON.stringify({ file_path: file })
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: ToolCallId(id), name: 'read', argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(id), name: 'read', arguments: args } }
      }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      this.ends.set(key, 'tool-calls')
      return
    }
    if (/Count from 1 to/.test(text)) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      for (let word = 0; word < STREAM_WORDS; word++) {
        options.signal?.throwIfAborted()
        yield { type: 'text-delta', index: 0, text: `${word}\n` }
        await pause(STREAM_STEP_MS, options.signal)
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'counted' } }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
      this.ends.set(key, 'clean-end')
      return
    }
    yield* this.say('ACK', usage)
    this.ends.set(key, 'clean-end')
  }

  async * say(text, usage) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  const adapter = new Stub()
  adapter.log = line => ctx.logger.info('%s', line)
  ctx.effect(() => ctx.llm.registerAdapter(['livecompat-stub'], adapter))
}
