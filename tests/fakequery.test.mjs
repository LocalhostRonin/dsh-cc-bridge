/**
 * The fake CLI against the recorded wire: tests/support/fake-query.mjs may not hand out a message the CLI never sent.
 *
 * The corpus is what the support module produces, run through its helpers and builders with representative
 * arguments. Each message must be of a class the recordings (tests/fixtures/sdk-stream/*.jsonl) hold, carry no
 * key the recordings lack for that class or give one a type they never gave it, and carry every field the
 * adapter reads with the type it reads. A stream event, which is most of what the fake sends, must also carry
 * every key that all recorded messages of its class carry. The order of the stream events must be one the
 * recordings show.
 *
 * What the corpus leaves out or adds beyond the recordings is declared below, each with its reason, and the
 * declarations are checked both ways: a gap that stops being a gap, or a class the recordings come to hold,
 * fails here until the list says so.
 *
 * Out of scope on purpose: a test that pushes a raw message through `push` or `pushMessage`. Those are the
 * robustness tests (malformed deltas, a ping, an empty event), and the input they need is what the CLI does not
 * send. So are the values a test chooses for a helper's arguments: a null api_error_status, a partial usage
 * report. The corpus gives each helper the arguments of the recorded wire.
 *
 * Run with: node --experimental-test-module-mocks --test tests/fakequery.test.mjs
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import * as support from './support/fake-query.mjs'
import { UNRECORDED_CLASSES, classOf, problemsWith, recorded, recordings, streamClassesOf, transitionsOf, typingOf } from './support/wire-contract.mjs'

const { FakeQuery, HEARTBEAT, cleanResult, failedResult, messageDelta, messageStart, rateLimit, stoppedResult, textBlock, toolBlock } = support

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

/** The first argument fragment of each tool_use block in a run of messages. */
const openingFragmentsOf = messages => {
  const events = messages.filter(message => message.type === 'stream_event').map(message => message.event)
  return events.filter(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
    .map(start => events.find(event => event.type === 'content_block_delta' && event.index === start.index)?.delta.partial_json)
}

/** The messages a FakeQuery holds once `say` has run on it. */
const sent = say => {
  const fake = new FakeQuery()
  say(fake)
  return fake.queue
}

const USAGE = { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 649, cache_creation_input_tokens: 3258 }
const STOP = { type: 'message_stop' }
// The recordings hold the allowed state only, so this checks the shape of a stopping report, not its values.
const STOPPING_INFO = {
  status: 'rejected', resetsAt: 4102444800, rateLimitType: 'five_hour', overageStatus: 'rejected',
  overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
}

/** What the support module produces: one sample per helper or builder, with the arguments a test would give. */
const SAMPLES = [
  { builders: ['FakeQuery.pushText'], turn: sent(fake => fake.pushText('pong')) },
  { builders: ['FakeQuery.pushAssistant'], turn: sent(fake => fake.pushAssistant('pong')) },
  { builders: ['FakeQuery.pushUnstreamed'], turn: sent(fake => fake.pushUnstreamed({ type: 'text', text: 'pong' }, 'end_turn')) },
  { builders: ['FakeQuery.pushToolCalls'], turn: sent(fake => fake.pushToolCalls([{ id: 'toolu_A', name: 'alpha' }, { id: 'toolu_B', name: 'beta' }])) },
  { builders: ['FakeQuery.pushToolBlocks'], turn: sent(fake => fake.pushToolBlocks([{ id: 'toolu_A', name: 'alpha' }])) },
  { builders: ['FakeQuery.pushTextThenToolCall'], turn: sent(fake => fake.pushTextThenToolCall('before', { id: 'toolu_A', name: 'alpha' })) },
  {
    builders: ['messageStart', 'messageDelta', 'textBlock'],
    complete: true,
    turn: sent(fake => {
      fake.push(messageStart(USAGE))
      for (const event of textBlock('pong', 0)) fake.push(event)
      fake.push(messageDelta(USAGE))
      fake.push(STOP)
    }),
  },
  {
    builders: ['messageStart', 'messageDelta', 'toolBlock'],
    complete: true,
    turn: sent(fake => {
      fake.push(messageStart(USAGE))
      for (const event of [...toolBlock('toolu_A', 0), ...toolBlock('toolu_B', 1, 'beta')]) fake.push(event)
      fake.push(messageDelta(USAGE, 'tool_use'))
      fake.push(STOP)
    }),
  },
  { builders: ['rateLimit'], turn: [rateLimit(STOPPING_INFO)] },
  { builders: ['failedResult'], turn: [failedResult('API Error: 500 Internal server error', 500)] },
  { builders: ['stoppedResult'], turn: [stoppedResult('error_max_turns'), stoppedResult('error_during_execution', ['the child crashed'])] },
  { builders: ['HEARTBEAT'], turn: [HEARTBEAT] },
  { builders: ['FakeQuery.pushInit'], turn: sent(fake => fake.pushInit('00000000-0000-4000-8000-000000000001')) },
  { builders: ['FakeQuery.pushReplay'], turn: sent(fake => fake.pushReplay('00000000-0000-4000-8000-0000000000aa', 'a queued entry')) },
  { builders: ['FakeQuery.pushOwnToolResult'], turn: sent(fake => fake.pushOwnToolResult('toolu_A', 'answered by the CLI')) },
  { builders: ['FakeQuery.pushClean', 'cleanResult'], turn: [...sent(fake => fake.pushClean('pong')), cleanResult('pong')] },
]

const RAW = ['push', 'pushMessage']

const helpers = () => [
  ...Object.keys(support).filter(name => name !== 'FakeQuery'),
  ...Object.getOwnPropertyNames(FakeQuery.prototype)
    .filter(name => name.startsWith('push') && !RAW.includes(name))
    .map(name => `FakeQuery.${name}`),
].sort()

/**
 * Gaps in the order of a turn, by class pair: the helpers leave message_start and message_delta out, because
 * they carry usage and a turn that reports none must report zero. A test that states usage builds them with
 * messageStart and messageDelta, and the `complete` samples above show those compose into the recorded order.
 */
const UNSENT_ENVELOPE = 'message_start and message_delta carry usage, and a turn that reports none must report zero, so the helpers leave them out'
const TURN_GAPS = {
  '^ -> stream_event/content_block_start/text': UNSENT_ENVELOPE,
  '^ -> stream_event/content_block_start/tool_use': UNSENT_ENVELOPE,
  'stream_event/content_block_stop -> stream_event/message_stop': UNSENT_ENVELOPE,
}

/** Classes of the recorded wire that no helper sends, and what stands in for each. */
const NOT_SENT = [
  {
    what: 'system messages (status, thinking_tokens)',
    classes: ['system/status', 'system/thinking_tokens'],
    reason: 'the adapter skips them, and the replay test feeds every recorded one through it',
  },
  {
    what: 'thinking blocks',
    classes: ['stream_event/content_block_start/thinking', 'stream_event/content_block_delta/thinking_delta', 'stream_event/content_block_delta/signature_delta'],
    reason: 'the tests that need one push it raw, to probe malformed deltas, and the thinking recording is replayed',
  },
]

test('every helper and builder of the support module has a sample here, and every sample is of a helper that exists', () => {
  const sampled = [...new Set(SAMPLES.flatMap(sample => sample.builders))].sort()
  assert.deepEqual(sampled, helpers(), 'a helper without a sample is not held to the wire: add one, or remove the helper')
  for (const { builders, turn } of SAMPLES) assert.ok(turn.length > 0, `${builders.join(', ')} sent nothing`)
})

test('every message the support module sends is of a recorded class, with the recorded keys and types and the fields the adapter reads', () => {
  const problems = SAMPLES.flatMap(({ builders, turn }) => turn.flatMap(message => problemsWith(message).map(problem => `${builders.join('+')}: ${problem}`)))
  assert.deepEqual(problems, [])
})

test('the stream events a turn sends come in an order the recordings show, bar the declared gaps', () => {
  const sentTransitions = new Set(SAMPLES.flatMap(({ turn }) => transitionsOf(streamClassesOf(turn))))
  const unexplained = [...sentTransitions].filter(transition => !recorded.transitions.has(transition) && !(transition in TURN_GAPS))
  assert.deepEqual(unexplained, [], 'a turn the CLI never sends')

  for (const { builders, turn, complete } of SAMPLES) {
    if (complete !== true) continue
    const gaps = transitionsOf(streamClassesOf(turn)).filter(transition => !recorded.transitions.has(transition))
    assert.deepEqual(gaps, [], `${builders.join('+')} builds a turn with the whole envelope: it needs no declared gap`)
  }
})

test('a tool block\'s arguments open with the fragment the recordings open them with', () => {
  const recordedOpenings = new Set([...recordings.values()].flatMap(lines => openingFragmentsOf(lines.filter(line => line.kind === 'sdk').map(line => line.message))))
  assert.deepEqual([...recordedOpenings], [''], 'the CLI opens the argument stream of every tool block with an empty fragment')
  for (const { builders, turn } of SAMPLES) {
    for (const opening of openingFragmentsOf(turn)) assert.ok(recordedOpenings.has(opening), `${builders.join('+')} opens a tool block's arguments with ${JSON.stringify(opening)}`)
  }
})

test('every declared gap is still one: the helpers send it and the recordings never do', () => {
  const sentTransitions = new Set(SAMPLES.flatMap(({ turn }) => transitionsOf(streamClassesOf(turn))))
  for (const [transition, reason] of Object.entries(TURN_GAPS)) {
    assert.ok(sentTransitions.has(transition), `no helper sends ${transition} any more: drop it from TURN_GAPS (${reason})`)
    assert.ok(!recorded.transitions.has(transition), `a recording now shows ${transition}: drop it from TURN_GAPS (${reason})`)
  }

  const sentClasses = new Set(SAMPLES.flatMap(({ turn }) => turn.map(classOf)))
  for (const { kind, typing, reason } of UNRECORDED_CLASSES) {
    assert.ok(!recorded.shapes.has(kind), `a recording now holds ${kind}: it is held to the recordings, drop it from UNRECORDED_CLASSES (${reason})`)
    assert.ok(sentClasses.has(kind), `no helper sends ${kind} any more: drop it from UNRECORDED_CLASSES (${reason})`)
    assert.ok(typingOf(typing).includes(kind.split('/').at(-1)), `${typing} in the SDK typings no longer names ${kind}`)
  }

  for (const { what, classes, reason } of NOT_SENT) {
    for (const kind of classes) {
      assert.ok(recorded.shapes.has(kind), `${what}: no recording holds ${kind}, so the declaration has no witness`)
      assert.ok(!sentClasses.has(kind), `${what}: a helper sends ${kind} now: drop it from NOT_SENT and give it a sample (left out because ${reason})`)
    }
  }
})

test('the CLI makes its first tools/call of a round after a tool block ends and before the round\'s message_stop, and pushToolBlocks stops where the test can make it', () => {
  const roundEdge = line => line.kind === 'sdk' && ['message_start', 'message_stop'].includes(line.message.event?.type)
  const calls = [...recordings.values()].flatMap(lines => lines.flatMap((line, position) => {
    if (line.kind !== 'mcp') return []
    const before = lines.slice(0, position)
    const answeredBefore = before.slice(before.findLastIndex(earlier => earlier.message?.event?.type === 'message_stop') + 1)
      .some(earlier => earlier.kind === 'mcp-result')
    return [{ beforeStop: lines.slice(position + 1).find(roundEdge)?.message.event.type === 'message_stop', answeredBefore }]
  }))
  assert.ok(calls.some(call => call.beforeStop), 'no recorded tools/call comes before its message_stop')
  assert.deepEqual(calls.filter(call => !call.beforeStop && !call.answeredBefore), [], 'the CLI runs the calls of a round one at a time: a later call follows the earlier answer')

  const { turn } = SAMPLES.find(({ builders }) => builders.join() === 'FakeQuery.pushToolBlocks')
  assert.deepEqual(streamClassesOf(turn).slice(-1), ['stream_event/content_block_stop'], 'pushToolBlocks leaves the call to the test')
})

test('the check rejects what leaves the wire: a delta without its type, an invented or retyped key, a dropped field, an unknown class', () => {
  const pushed = sample => SAMPLES.find(({ builders }) => builders.join('+') === sample).turn
  const find = (turn, kind) => turn.find(message => classOf(message) === kind)
  const mutate = (message, change) => { change(message); return message }

  const text = find(pushed('FakeQuery.pushText'), 'stream_event/content_block_delta/text_delta')
  const tool = find(pushed('FakeQuery.pushToolCalls'), 'stream_event/content_block_start/tool_use')
  const start = find(pushed('messageStart+messageDelta+textBlock'), 'stream_event/message_start')
  const failed = find(pushed('failedResult'), 'result/success')
  const heartbeat = find(pushed('HEARTBEAT'), 'tool_progress')
  for (const message of [text, tool, start, failed, heartbeat]) assert.deepEqual(problemsWith(message), [], `${classOf(message)} is clean before it is mutated`)

  const rejected = {
    'a delta without its type': [mutate(structuredClone(text), message => { delete message.event.delta.type }), /no recording holds this class/],
    'a key the CLI never sent': [mutate(structuredClone(text), message => { message.invented = 1 }), /invented:number is in no recorded message/],
    'a field the CLI sent with another type': [mutate(structuredClone(text), message => { message.event.delta.text = 5 }), /the text of a text delta is number/],
    'a usage count dropped': [mutate(structuredClone(start), message => { delete message.event.message.usage.input_tokens }), /the input_tokens of a message start is undefined/],
    'a result without its terminal reason': [mutate(structuredClone(failed), message => { delete message.terminal_reason }), /the terminal_reason of a result is undefined/],
    'a class no recording holds': [{ type: 'ping' }, /no recording holds this class/],
    'a key every recorded message of the class carries, dropped': [mutate(structuredClone(tool), message => { delete message.event.content_block.caller }), /event.content_block.caller:object is in every recorded message/],
    'a key the typings do not know': [mutate(structuredClone(heartbeat), message => { message.invented = true }), /SDKToolProgressMessage in the SDK typings has no invented/],
  }
  for (const [what, [message, expected]] of Object.entries(rejected)) {
    assert.match(problemsWith(message).join('\n'), expected, `${what} was not rejected`)
  }
})
