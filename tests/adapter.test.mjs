/**
 * The adapter's half of a tool round, against a CLI that this file drives.
 *
 * The real child is replaced, but its tool calls are not simulated: the tests
 * connect a genuine MCP client to the server the adapter builds, so a call goes
 * through the same handler and the same `_meta` pairing the CLI uses. That is
 * the part where the two sides' orderings actually collide, so faking it would
 * fake away the thing under test.
 *
 * Run with: node --experimental-test-module-mocks --test tests/adapter.test.mjs
 */

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ToolCallId, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'

/** One fake CLI query: a stream the test pushes events into, plus its teardown. */
class FakeQuery {
  constructor() {
    this.queue = []
    this.pending = []
    this.done = false
    this.interrupted = false
  }

  /** One SDK message. Stream events must be typed as such or the adapter skips them. */
  push(event) {
    const message = { type: 'stream_event', event }
    const waiter = this.pending.shift()
    if (waiter) waiter({ value: message, done: false })
    else this.queue.push(message)
  }

  /** Events for one assistant message that ends by calling `names`. */
  pushToolCalls(names) {
    names.forEach(({ id, name }, position) => {
      this.push({ type: 'content_block_start', index: position,
        content_block: { type: 'tool_use', id, name: `mcp__harness-tools__${name}` } })
      this.push({ type: 'content_block_delta', index: position, delta: { partial_json: '{}' } })
      this.push({ type: 'content_block_stop', index: position })
    })
    this.push({ type: 'message_stop' })
  }

  pushText(text) {
    this.push({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })
    this.push({ type: 'content_block_delta', index: 0, delta: { text } })
    this.push({ type: 'content_block_stop', index: 0 })
    this.push({ type: 'message_stop' })
  }

  end() {
    this.done = true
    for (const waiter of this.pending.splice(0)) waiter({ value: undefined, done: true })
  }

  async interrupt() { this.interrupted = true }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift(), done: false })
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => { this.pending.push(resolve) })
      },
      return: () => Promise.resolve({ value: undefined, done: true }),
    }
  }
}

/** Every query the adapter started, in order, with the options it passed. */
const calls = []

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ prompt, options }) => {
      const fake = new FakeQuery()
      const record = { prompt, options, fake, aborted: false }
      options.abortController?.signal.addEventListener('abort', () => { record.aborted = true })
      calls.push(record)
      return fake
    },
  },
})

const { ClaudeBridgeAdapter } = await import('../lib/adapter.js')

const TOOL = name => ({
  name,
  description: `the ${name} tool`,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
})

const ask = text => ({ role: 'user', content: [{ type: 'text', text }] })

/**
 * The assistant message the host appends after a round that ended in tool
 * calls. Built with the harness's own constructor so a change to its shape
 * reaches these tests instead of being matched by a hand-written copy.
 */
const calledTools = calls => createAssistantMessage({
  content: calls.map(({ id, name, args = '{}' }) => ({
    type: 'tool-call', id: ToolCallId(id), name, arguments: args,
  })),
  source: { provider: 'claude-bridge', model: 'claude-haiku-4-5' },
})

/** One tool result as the host delivers it: a message of its own, role `tool`. */
const answer = (id, text, isError = false) => createToolResultMessage({
  callId: ToolCallId(id),
  content: [{ type: 'text', text }],
  isError,
})

/** A developer message, as the host appends when the tool set changes. */
const toolsChanged = () => ({ role: 'developer', content: [{ type: 'text', text: 'tool added: beta' }] })

const baseOptions = (overrides = {}) => ({
  provider: 'claude-bridge',
  model: 'claude-haiku-4-5',
  sessionId: 'S',
  messages: [ask('go')],
  ...overrides,
})

/** Collect a stream to its finish. */
const drain = async stream => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** An MCP client wired to the server the adapter handed this query. */
const clientFor = async record => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await record.options.mcpServers['harness-tools'].instance.server.connect(serverSide)
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} })
  await client.connect(clientSide)
  return client
}

/** Invoke one tool the way the CLI does, stamped with its tool_use id. */
const callTool = (client, name, toolUseId) => client.callTool({
  name,
  arguments: {},
  _meta: { 'claudecode/toolUseId': toolUseId },
})

const settled = promise => {
  let done = false
  promise.then(() => { done = true }, () => { done = true })
  // Two turns of the microtask queue plus a macrotask: enough for a resolved
  // promise to land, not enough to mask one that is genuinely still parked.
  return new Promise(resolve => setTimeout(() => resolve(done), 10))
}

/**
 * Wait for a parked handler, failing instead of hanging. A result that never
 * reaches its handler is the defect under test, and an unbounded await would
 * stall the whole run rather than report it.
 */
const within = (promise, ms = 1000) => {
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms)
  })
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer))
}

/**
 * Give the adapter time to have started `count` queries, then return either way
 * so the caller's assertion names what is missing. A fresh start first ends
 * whatever was parked under the key, so its query is not there on return.
 */
const queriesStarted = async (count, ms = 200) => {
  const deadline = Date.now() + ms
  while (calls.length < count && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
}

test.beforeEach(() => { calls.length = 0 })

test('both results of a parallel tool round are delivered, including the undispatched one', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha'), TOOL('beta')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([
    { id: 'toolu_A', name: 'alpha' },
    { id: 'toolu_B', name: 'beta' },
  ])
  const chunks = await first
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')

  // The child dispatches serially, so only A is in flight when the harness
  // comes back with both answers. B's handler has not run yet.
  const client = await clientFor(round)
  const dispatchedA = callTool(client, 'alpha', 'toolu_A')

  const withResults = baseOptions({
    tools,
    messages: [
      ask('go'),
      calledTools([{ id: 'toolu_A', name: 'alpha' }, { id: 'toolu_B', name: 'beta' }]),
      answer('toolu_A', 'answer-A'),
      answer('toolu_B', 'answer-B'),
    ],
  })
  const resumed = drain(adapter.stream(withResults))

  const resultA = await within(dispatchedA)
  assert.equal(resultA.content[0].text, 'answer-A')

  // B's answer was carried by that same call and nothing will carry it again.
  // It has to be waiting when the child finally gets round to asking.
  const resultB = await within(callTool(client, 'beta', 'toolu_B'))
  assert.equal(resultB.content[0].text, 'answer-B')

  assert.equal(calls.length, 1, 'the parked query was resumed, not restarted')
  round.fake.pushText('done')
  round.fake.end()
  const tail = await resumed
  assert.equal(tail.at(-1).reason.kind, 'stop')
})

test('a result that outruns the child is held rather than restarting the round', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  // The harness answers before the child has dispatched anything at all.
  const resumed = drain(adapter.stream(baseOptions({
    tools,
    messages: [ask('go'), calledTools([{ id: 'toolu_A', name: 'alpha' }]), answer('toolu_A', 'answer-A')],
  })))

  const client = await clientFor(round)
  const result = await within(callTool(client, 'alpha', 'toolu_A'))
  assert.equal(result.content[0].text, 'answer-A')
  assert.equal(calls.length, 1, 'no second query was started')

  round.fake.pushText('done')
  round.fake.end()
  await resumed
})

test('the host tool message resumes the parked query, which then finishes the turn', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  const client = await clientFor(round)
  const dispatched = callTool(client, 'alpha', 'toolu_A')
  const resumed = drain(adapter.stream(baseOptions({
    tools,
    messages: [ask('go'), calledTools([{ id: 'toolu_A', name: 'alpha' }]), answer('toolu_A', 'answer-A')],
  })))

  const result = await within(dispatched)
  assert.equal(result.content[0].text, 'answer-A')
  assert.ok(!result.isError, 'a successful result is not marked as an error')
  assert.equal(calls.length, 1, 'the parked query was resumed, not restarted')

  round.fake.pushText('done')
  round.fake.end()
  const tail = await resumed
  assert.deepEqual(tail.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['done'])
  assert.equal(tail.at(-1).reason.kind, 'stop')
  assert.equal(calls.length, 1, 'the turn was finished by the query that was parked, not by a new one')
})

test('a failed tool message reaches the CLI handler as an error result', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  const client = await clientFor(round)
  const dispatched = callTool(client, 'alpha', 'toolu_A')
  const resumed = drain(adapter.stream(baseOptions({
    tools,
    messages: [
      ask('go'), calledTools([{ id: 'toolu_A', name: 'alpha' }]), answer('toolu_A', 'no such file', true),
    ],
  })))

  const result = await within(dispatched)
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text, 'no such file')
  assert.equal(calls.length, 1)

  round.fake.pushText('done')
  round.fake.end()
  await resumed
})

test('a new prompt after an abandoned round starts a fresh query instead of resuming the old one', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  const client = await clientFor(round)
  const dispatched = callTool(client, 'alpha', 'toolu_A').catch(() => {})
  assert.equal(await settled(dispatched), false, 'the handler is parked before the host moves on')

  // What the host sends after Stop on a running tool: the call is answered
  // with an abort error, and the user's next message follows it.
  const next = drain(adapter.stream(baseOptions({
    tools,
    messages: [
      ask('go'),
      calledTools([{ id: 'toolu_A', name: 'alpha' }]),
      answer('toolu_A', 'Error: tool call aborted', true),
      ask('new question'),
    ],
  })))

  await queriesStarted(2)
  assert.equal(calls.length, 2, 'the new prompt got its own query')
  assert.match(calls[1].prompt, /new question/)
  assert.equal(round.fake.interrupted, true, 'the abandoned round was ended')

  calls[1].fake.pushText('fresh answer')
  calls[1].fake.end()
  const chunks = await next
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['fresh answer'])
  await within(dispatched)
})

test('a developer message after the tool results does not cost the parked query', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  const client = await clientFor(round)
  const dispatched = callTool(client, 'alpha', 'toolu_A')
  const resumed = drain(adapter.stream(baseOptions({
    tools,
    messages: [ask('go'), calledTools([{ id: 'toolu_A', name: 'alpha' }]), answer('toolu_A', 'answer-A'), toolsChanged()],
  })))

  const result = await within(dispatched)
  assert.equal(result.content[0].text, 'answer-A')
  assert.equal(calls.length, 1, 'a developer message is not shown to the model, so it forces no restart')

  round.fake.pushText('done')
  round.fake.end()
  await resumed
})

test('a toolless call does not evict a round parked under the same session id', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const tools = [TOOL('alpha')]

  const first = drain(adapter.stream(baseOptions({ tools })))
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  await first

  const client = await clientFor(round)
  const dispatched = callTool(client, 'alpha', 'toolu_A')

  // What the session-title provider does: same session id, no tools, fired
  // while the real turn is still mid-round.
  const title = drain(adapter.stream(baseOptions({ messages: [ask('title this')] })))
  assert.equal(calls.length, 2, 'the title call got its own query')
  calls[1].fake.pushText('A Title')
  calls[1].fake.end()
  const titleChunks = await title
  assert.equal(titleChunks.at(-1).reason.kind, 'stop')

  assert.equal(round.fake.interrupted, false, 'the parked child was left alone')
  assert.equal(await settled(dispatched), false, 'the parked handler is still parked')

  // And the round still resumes afterwards.
  const resumed = drain(adapter.stream(baseOptions({
    tools,
    messages: [ask('go'), calledTools([{ id: 'toolu_A', name: 'alpha' }]), answer('toolu_A', 'answer-A')],
  })))
  assert.equal(calls.length, 2, 'resumed the parked query rather than starting a third')
  assert.equal((await within(dispatched)).content[0].text, 'answer-A')
  round.fake.pushText('done')
  round.fake.end()
  await resumed
})

test('abandoning the stream ends the child instead of leaving it running', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const stream = adapter.stream(baseOptions({ tools: [TOOL('alpha')] }))
  const iterator = stream[Symbol.asyncIterator]()

  const started = iterator.next()
  const round = calls[0]
  round.fake.push({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })
  await started

  // How the harness actually cancels: `.return()` on a generator suspended at
  // a yield. The loop never ends, so nothing inside it can do the reaping.
  await iterator.return()

  assert.equal(round.fake.interrupted, true, 'the child was interrupted')
  assert.equal(round.aborted, true, 'and aborted, which needs no cooperation from it')
})

test('the abort signal reaches the child while the adapter is waiting on it', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const stream = adapter.stream(baseOptions({ tools: [TOOL('alpha')], signal: controller.signal }))
  const iterator = stream[Symbol.asyncIterator]()

  const started = iterator.next()
  const round = calls[0]
  round.fake.push({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })
  await started

  // Suspended in `next()` with a silent child: the only route out is the one
  // that does not depend on the child speaking again.
  const waiting = iterator.next()
  controller.abort()
  assert.equal(round.aborted, true)
  round.fake.end()
  await waiting.catch(() => {})
})

test('the prompt carries tool calls and their results', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const stream = drain(adapter.stream(baseOptions({
    messages: [
      ask('read the config'),
      calledTools([{ id: 'toolu_A', name: 'read_file', args: '{"path":"a.txt"}' }]),
      answer('toolu_A', 'port = 8080'),
      ask('what port?'),
    ],
  })))
  const { prompt } = calls[0]

  assert.match(prompt, /\[called read_file \(toolu_A\) with \{"path":"a\.txt"\}\]/)
  assert.match(prompt, /\[toolu_A returned: port = 8080\]/)
  assert.match(prompt, /what port\?/)

  calls[0].fake.pushText('8080')
  calls[0].fake.end()
  await stream
})

test('a failed tool result is carried as a failure, not as output', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const stream = drain(adapter.stream(baseOptions({
    messages: [
      ask('read it'),
      calledTools([{ id: 'toolu_A', name: 'read_file' }]),
      answer('toolu_A', 'no such file', true),
    ],
  })))
  assert.match(calls[0].prompt, /\[toolu_A failed: no such file\]/)
  calls[0].fake.pushText('ok')
  calls[0].fake.end()
  await stream
})
