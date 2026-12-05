/**
 * The close of a query depends on `interrupt({ cancelQueued: true })` (src/adapter.ts), an option sdk.d.ts does not
 * declare on `interrupt()`, so tsc cannot see it and a fake of the SDK cannot prove it. Here the installed SDK's real
 * `query()` runs against a fake CLI that answers on its pipes, and the control request that reaches the CLI is held to
 * carry the wire field `cancel_queued`. The recorded CLI init is held to advertise the capability that makes the CLI
 * act on that field.
 *
 * An SDK upgrade that renames the option, or a CLI that stops advertising the capability, fails here instead of
 * letting a queued prompt run as a turn nobody streams.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { recordedLines } from './support/wire-contract.mjs'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1'

const INIT = {
  type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001', uuid: '00000000-0000-4000-8000-000000000002',
  cwd: '/tmp', tools: [], mcp_servers: [], model: 'fake', permissionMode: 'bypassPermissions', slash_commands: [],
  apiKeySource: 'none', output_style: 'default', capabilities: [CANCEL_QUEUED_CAPABILITY],
}

/** A CLI on two pipes: it answers every control request with success, says init after the SDK's initialize, and keeps what the SDK wrote. */
class FakeCli extends EventEmitter {
  constructor() {
    super()
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.killed = false
    this.exitCode = null
    this.received = []
    createInterface({ input: this.stdin }).on('line', line => this.hear(JSON.parse(line)))
    this.stdin.on('end', () => this.exit(0))
  }

  say(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`)
  }

  hear(message) {
    this.received.push(message)
    if (message.type !== 'control_request') return
    this.say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
    if (message.request.subtype === 'initialize') this.say(INIT)
  }

  exit(code) {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.stdout.end()
    this.emit('exit', code, null)
  }

  kill() {
    this.killed = true
    this.exit(null)
    return true
  }

  requests(subtype) {
    return this.received.filter(message => message.type === 'control_request' && message.request.subtype === subtype).map(message => message.request)
  }
}

test('the installed SDK sends cancel_queued: true to the CLI when interrupt is given cancelQueued', async () => {
  const cli = new FakeCli()
  const release = Promise.withResolvers()
  const silentPrompt = { [Symbol.asyncIterator]: () => ({ next: () => release.promise.then(() => ({ done: true, value: undefined })) }) }
  const sdk = query({
    prompt: silentPrompt,
    options: { cwd: '/tmp', settingSources: [], spawnClaudeCodeProcess: () => cli },
  })
  try {
    const first = await sdk[Symbol.asyncIterator]().next()
    assert.equal(first.value?.subtype, 'init', 'the SDK reached the fake CLI and read its init')
    await sdk.interrupt({ cancelQueued: true })
    const interrupts = cli.requests('interrupt')
    assert.equal(interrupts.length, 1)
    assert.equal(interrupts[0].cancel_queued, true)
  } finally {
    release.resolve()
    sdk.close()
  }
})

test('every recorded CLI init advertises the capability that makes the CLI act on cancel_queued', () => {
  const inits = recordedLines().filter(({ line }) => line.kind === 'sdk' && line.message.type === 'system' && line.message.subtype === 'init')
  assert.ok(inits.length > 0, 'the recordings hold at least one init')
  for (const { file, line } of inits) {
    assert.ok(line.message.capabilities.includes(CANCEL_QUEUED_CAPABILITY), `${file} lists ${CANCEL_QUEUED_CAPABILITY}`)
  }
})
