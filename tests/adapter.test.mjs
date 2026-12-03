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
import { getEventListeners } from 'node:events'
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

/** Poll until `predicate` holds, failing with `message` instead of hanging when it never does. */
const eventually = async (predicate, message, ms = 1000) => {
  const deadline = Date.now() + ms
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

/** What a handler was answered with, or a marker when it is still parked after `ms`. */
const outcomeOf = (handler, ms = 300) => Promise.race([
  handler.then(result => result.content[0].text, error => `rejected: ${error.message}`),
  new Promise(resolve => setTimeout(() => resolve('still parked'), ms)),
])

/** What the session answers a call it can no longer serve. */
const ENDED = 'the harness ended this call'

const abortListeners = signal => getEventListeners(signal, 'abort').length

/** A round of calls parked under the default session, as the host sees it once the first stream() returns. */
const parkRound = async (adapter, ids, extra = {}) => {
  const tools = [TOOL('alpha')]
  const first = drain(adapter.stream(baseOptions({ tools, ...extra })))
  const round = calls.at(-1)
  round.fake.pushToolCalls(ids.map(id => ({ id, name: 'alpha' })))
  await first
  return {
    tools,
    round,
    client: await clientFor(round),
    history: [ask('go'), calledTools(ids.map(id => ({ id, name: 'alpha' })))],
  }
}

/** Answer the query the adapter started last, and let its stream finish. */
const finishFresh = async next => {
  const fresh = calls.at(-1)
  fresh.fake.pushText('fresh')
  fresh.fake.end()
  await next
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

/**
 * A host auxiliary call landing between a tool-calls finish and the turn's
 * continuation: same session id, the agent's own tools, and a trailing user
 * message, which is what dsh-compaction-basic sends from its pre-step hook.
 */
const auxiliaryDuringRound = (parked, purpose) => baseOptions({
  tools: parked.tools,
  purpose,
  messages: [...parked.history, ask('summarize the conversation so far')],
})

/** Let a detached call's own query answer, then collect its stream. */
const answerAuxiliary = async (auxiliary, text) => {
  const detached = calls.at(-1)
  detached.fake.pushText(text)
  detached.fake.end()
  return auxiliary
}

test('a compaction call between a tool round and its continuation leaves the parked child alone', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])
  const dispatched = callTool(parked.client, 'alpha', 'toolu_A')

  const compaction = drain(adapter.stream(auxiliaryDuringRound(parked, 'compaction')))
  await queriesStarted(2)
  assert.equal(calls.length, 2, 'the compaction call got exactly one query of its own')
  assert.equal(parked.round.fake.interrupted, false, 'the parked child was not interrupted')
  assert.equal(await settled(dispatched), false, 'the parked handler is still parked')
  assert.equal(calls[1].options.mcpServers, undefined, 'a summary call is offered no tools, so it cannot park')

  const summary = await answerAuxiliary(compaction, 'a summary')
  assert.deepEqual(summary.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['a summary'])
  assert.equal(summary.at(-1).reason.kind, 'stop')
  assert.equal(parked.round.fake.interrupted, false, 'finishing the detached call did not reap the parked round either')

  const resumed = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, answer('toolu_A', 'answer-A')],
  })))
  assert.equal((await within(dispatched)).content[0].text, 'answer-A')
  assert.equal(calls.length, 2, 'the continuation resumed the parked query rather than starting another')

  parked.round.fake.pushText('done')
  parked.round.fake.end()
  const tail = await resumed
  assert.deepEqual(tail.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['done'])
  assert.equal(calls.length, 2)
})

test('any auxiliary purpose is detached, tools offered or not: a title call and one the host adds later', async () => {
  for (const purpose of ['session-title', 'a-purpose-the-host-adds-later']) {
    calls.length = 0
    const adapter = new ClaudeBridgeAdapter({})
    const parked = await parkRound(adapter, ['toolu_A'])
    const dispatched = callTool(parked.client, 'alpha', 'toolu_A')

    const auxiliary = drain(adapter.stream(auxiliaryDuringRound(parked, purpose)))
    await queriesStarted(2)
    assert.equal(calls.length, 2, `${purpose}: one query of its own`)
    assert.equal(parked.round.fake.interrupted, false, `${purpose}: the parked child was not interrupted`)
    assert.equal(await settled(dispatched), false, `${purpose}: the parked handler is still parked`)
    assert.equal(calls[1].options.mcpServers, undefined, `${purpose}: no tools offered`)
    await answerAuxiliary(auxiliary, 'A Title')

    const resumed = drain(adapter.stream(baseOptions({
      tools: parked.tools,
      messages: [...parked.history, answer('toolu_A', 'answer-A')],
    })))
    assert.equal((await within(dispatched)).content[0].text, 'answer-A', `${purpose}: the round still resumes`)
    assert.equal(calls.length, 2, `${purpose}: no extra query for the continuation`)
    parked.round.fake.pushText('done')
    parked.round.fake.end()
    await resumed
  }
})

/** One assistant message that says `text`, then calls a tool anyway, as a model can whatever it was offered. */
const pushTextThenToolCall = (fake, text, { id, name }) => {
  fake.push({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })
  fake.push({ type: 'content_block_delta', index: 0, delta: { text } })
  fake.push({ type: 'content_block_stop', index: 0 })
  fake.push({ type: 'content_block_start', index: 1,
    content_block: { type: 'tool_use', id, name: `mcp__harness-tools__${name}` } })
  fake.push({ type: 'content_block_delta', index: 1, delta: { partial_json: '{}' } })
  fake.push({ type: 'content_block_stop', index: 1 })
  fake.push({ type: 'message_stop' })
}

const announcesToolCall = chunk =>
  chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call'

test('a detached call whose model calls a tool anyway announces nothing, finishes stop, and closes its child', async () => {
  const shapes = {
    'an auxiliary call offered tools': tools => ({ tools, purpose: 'compaction' }),
    'a toolless call': () => ({ tools: [] }),
  }
  for (const [shape, offered] of Object.entries(shapes)) {
    calls.length = 0
    const adapter = new ClaudeBridgeAdapter({})
    const turn = new AbortController()
    const parked = await parkRound(adapter, ['toolu_A'], { signal: turn.signal })
    const dispatched = callTool(parked.client, 'alpha', 'toolu_A')
    try {
      const detached = drain(adapter.stream(baseOptions({
        ...offered(parked.tools), signal: turn.signal, messages: [ask('summarize')],
      })))
      await queriesStarted(2)
      assert.equal(calls.length, 2, `${shape}: one query of its own`)
      pushTextThenToolCall(calls[1].fake, 'before ', { id: 'toolu_X', name: 'alpha' })
      const chunks = await within(detached)

      // One comparison, so a failing run reports every difference at once.
      assert.deepEqual({ [shape]: {
        announced: chunks.filter(announcesToolCall).length,
        text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text),
        finish: chunks.at(-1).reason.kind,
        childInterrupted: calls[1].fake.interrupted,
        childAborted: calls[1].aborted,
        turnListeners: abortListeners(turn.signal),
        parkedInterrupted: parked.round.fake.interrupted,
        parkedHandlerAnswered: await settled(dispatched),
      } }, { [shape]: {
        announced: 0,
        text: ['before '],
        finish: 'stop',
        childInterrupted: true,
        childAborted: true,
        turnListeners: 1,
        parkedInterrupted: false,
        parkedHandlerAnswered: false,
      } })

      const resumed = drain(adapter.stream(baseOptions({
        tools: parked.tools,
        signal: turn.signal,
        messages: [...parked.history, answer('toolu_A', 'answer-A')],
      })))
      assert.equal((await within(dispatched)).content[0].text, 'answer-A', `${shape}: the round still resumes`)
      assert.equal(calls.length, 2, `${shape}: no extra query for the continuation`)
      parked.round.fake.pushText('done')
      parked.round.fake.end()
      await resumed
      assert.equal(abortListeners(turn.signal), 0, `${shape}: nothing is left on the turn signal`)
    } finally {
      // A failing run leaves children parked on this signal; Stop reaps them.
      turn.abort()
    }
  }
})

test('an ordinary call with a trailing user message still ends the parked round and takes the key', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])
  const dispatched = callTool(parked.client, 'alpha', 'toolu_A').catch(() => {})
  assert.equal(await settled(dispatched), false, 'the handler is parked before the new prompt')

  const next = drain(adapter.stream(auxiliaryDuringRound(parked, undefined)))
  await queriesStarted(2)
  assert.equal(calls.length, 2, 'the new prompt got its own query')
  assert.equal(parked.round.fake.interrupted, true, 'the parked round was ended')
  assert.ok(calls[1].options.mcpServers !== undefined, 'the fresh query is offered the agent tools')
  await finishFresh(next)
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

test('cancelling while a tool round is parked ends the child', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const parked = await parkRound(adapter, ['toolu_A'], { signal: controller.signal })
  const dispatched = callTool(parked.client, 'alpha', 'toolu_A')

  // The host is running the tool, so no stream() is in flight when Stop lands.
  controller.abort()

  await eventually(
    () => parked.round.fake.interrupted && parked.round.aborted,
    'the parked child was not ended after the signal aborted',
  )
  assert.equal(await outcomeOf(dispatched), ENDED, 'the handler that kept the query parked was released')
})

test('a cancel that lands as the round parks still ends the child', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const iterator = adapter.stream(baseOptions({
    tools: [TOOL('alpha')], signal: controller.signal,
  }))[Symbol.asyncIterator]()

  let step = iterator.next()
  const round = calls[0]
  round.fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }])
  while ((await step).value.type !== 'usage') step = iterator.next()

  // Suspended at a yield of the finished turn, which is where the host
  // abandons a generator when the signal has already fired.
  controller.abort()
  await iterator.return()

  await eventually(() => round.fake.interrupted, 'the parked child was not interrupted')
})

test('a parked round holds one abort listener, passed on when it resumes and gone when the turn ends', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const parked = await parkRound(adapter, ['toolu_A'], { signal: controller.signal })
  assert.equal(abortListeners(controller.signal), 1, 'the parked round watches the signal')

  const dispatched = callTool(parked.client, 'alpha', 'toolu_A')
  const resumed = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    signal: controller.signal,
    messages: [...parked.history, answer('toolu_A', 'answer-A')],
  })))

  // The handler is answered by the resumed call, so that call is reading the child by now.
  await within(dispatched)
  assert.equal(abortListeners(controller.signal), 1, 'the resumed call watches it, and the parked guard is released')
  parked.round.fake.pushText('done')
  parked.round.fake.end()
  await resumed
  assert.equal(abortListeners(controller.signal), 0, 'nothing is left on the signal once the turn is over')
})

test('an abandoned parked round releases its abort listener', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const parked = await parkRound(adapter, ['toolu_A'], { signal: controller.signal })

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    signal: controller.signal,
    messages: [...parked.history, answer('toolu_A', 'Error: tool call aborted', true), ask('NEW')],
  })))
  await queriesStarted(2)
  await finishFresh(next)

  assert.equal(abortListeners(controller.signal), 0)
})

test('a handler that registers after the host ended the round is answered, not parked: cancelled tool, then a new prompt', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, answer('toolu_A', 'Error: tool call aborted', true), ask('NEW')],
  })))
  await queriesStarted(2)
  const late = await outcomeOf(callTool(parked.client, 'alpha', 'toolu_A'))
  await finishFresh(next)

  assert.equal(late, ENDED)
})

test('a handler that registers while the old round is still being ended is answered at once', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])
  // A child that takes its time to acknowledge the interrupt.
  let acknowledge
  parked.round.fake.interrupt = () => new Promise(resolve => {
    parked.round.fake.interrupted = true
    acknowledge = resolve
  })

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, answer('toolu_A', 'Error: tool call aborted', true), ask('NEW')],
  })))
  await eventually(() => parked.round.fake.interrupted, 'the abandoned round was never interrupted')
  const late = await outcomeOf(callTool(parked.client, 'alpha', 'toolu_A'))
  acknowledge()
  await queriesStarted(2)
  await finishFresh(next)

  assert.equal(late, ENDED, 'answered while the interrupt was still outstanding')
})

test('both calls of an abandoned two-call round are answered, the dispatched one and the late one', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A', 'toolu_B'])
  const dispatchedA = callTool(parked.client, 'alpha', 'toolu_A')
  assert.equal(await settled(dispatchedA), false, 'A is parked before the host moves on')

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, answer('toolu_A', 'a'), answer('toolu_B', 'b'), ask('NEW')],
  })))
  await queriesStarted(2)
  const handlerA = await outcomeOf(dispatchedA)
  const lateB = await outcomeOf(callTool(parked.client, 'alpha', 'toolu_B'))
  await finishFresh(next)

  assert.equal(handlerA, ENDED)
  assert.equal(lateB, ENDED)
})

test('a handler that registers after a new prompt dropped a round with no results is answered, not parked', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, ask('NEW')],
  })))
  await queriesStarted(2)
  const late = await outcomeOf(callTool(parked.client, 'alpha', 'toolu_A'))
  await finishFresh(next)

  assert.equal(late, ENDED)
})

test('a late handler of an abandoned round does not disturb the next tool round on the same session id', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])

  const next = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [...parked.history, ask('NEW')],
  })))
  await queriesStarted(2)
  const fresh = calls[1]
  callTool(parked.client, 'alpha', 'toolu_A').catch(() => {})
  fresh.fake.pushToolCalls([{ id: 'toolu_C', name: 'alpha' }])
  await next

  const dispatchedC = callTool(await clientFor(fresh), 'alpha', 'toolu_C')
  const resumed = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    messages: [
      ...parked.history, ask('NEW'),
      calledTools([{ id: 'toolu_C', name: 'alpha' }]), answer('toolu_C', 'answer-C'),
    ],
  })))
  const resultC = await outcomeOf(dispatchedC)
  fresh.fake.pushText('after C')
  fresh.fake.end()
  const tail = await resumed

  assert.equal(resultC, 'answer-C')
  assert.deepEqual(tail.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['after C'])
  assert.equal(calls.length, 2, 'the second round resumed its own query')
})

/** A rejection that is the signal's own reason, which is what the loop's `throwIfAborted` throws mid-stream. */
const signalReason = signal => error => error === signal.reason

test('a call whose signal fired before it ran starts no query: Stop between the host tool step and the resume call', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const controller = new AbortController()
  const parked = await parkRound(adapter, ['toolu_A'], { signal: controller.signal })

  // The guard reaps the parked round at once. The host checked the signal
  // before an await that runs ahead of stream(), so the resume call can still
  // arrive with the signal already fired.
  controller.abort()
  await eventually(
    () => parked.round.fake.interrupted && parked.round.aborted,
    'the parked child was not ended after the signal aborted',
  )

  await assert.rejects(
    drain(adapter.stream(baseOptions({
      tools: parked.tools,
      signal: controller.signal,
      messages: [...parked.history, answer('toolu_A', 'answer-A')],
    }))),
    signalReason(controller.signal),
  )
  assert.equal(calls.length, 1, 'no fresh query was started for a call that was already cancelled')
})

test('a fresh call on an already aborted signal starts no query, with tools or without', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  for (const tools of [[TOOL('alpha')], undefined]) {
    const controller = new AbortController()
    controller.abort(new Error('user stop'))
    await assert.rejects(
      drain(adapter.stream(baseOptions({ tools, signal: controller.signal }))),
      signalReason(controller.signal),
    )
  }
  assert.equal(calls.length, 0, 'neither call reached the CLI')
})

test('an already aborted call leaves a round parked under another signal alone', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const live = new AbortController()
  const parked = await parkRound(adapter, ['toolu_A'], { signal: live.signal })
  const dispatched = callTool(parked.client, 'alpha', 'toolu_A')

  // A call that is already cancelled owns nothing: the round has its own
  // guard on the signal it was parked under.
  const dead = new AbortController()
  dead.abort()
  await assert.rejects(
    drain(adapter.stream(baseOptions({
      tools: parked.tools,
      signal: dead.signal,
      messages: [...parked.history, answer('toolu_A', 'answer-A')],
    }))),
    signalReason(dead.signal),
  )
  assert.equal(calls.length, 1)
  assert.equal(parked.round.fake.interrupted, false, 'the parked child was not touched')
  assert.equal(await settled(dispatched), false, 'the parked handler is still parked')

  const resumed = drain(adapter.stream(baseOptions({
    tools: parked.tools,
    signal: live.signal,
    messages: [...parked.history, answer('toolu_A', 'answer-A')],
  })))
  assert.equal((await within(dispatched)).content[0].text, 'answer-A')
  parked.round.fake.pushText('done')
  parked.round.fake.end()
  await resumed
})

test('a Stop that lands while a new prompt is ending the parked round starts no query', async () => {
  const adapter = new ClaudeBridgeAdapter({})
  const parked = await parkRound(adapter, ['toolu_A'])

  // The old child answers its interrupt only when the test lets it, so the new
  // call sits in `drop` with its signal still live.
  let release
  const closing = new Promise(resolve => { release = resolve })
  parked.round.fake.interrupt = async () => {
    parked.round.fake.interrupted = true
    await closing
  }

  const controller = new AbortController()
  const next = assert.rejects(
    drain(adapter.stream(baseOptions({
      tools: parked.tools,
      signal: controller.signal,
      messages: [ask('a new prompt, not a tool result')],
    }))),
    signalReason(controller.signal),
  )
  await eventually(() => parked.round.fake.interrupted, 'the parked round was never ended by the new prompt')

  controller.abort(new Error('user stop'))
  release()
  await next
  assert.equal(calls.length, 1, 'the call stopped while the old round was closing started no query')
})
