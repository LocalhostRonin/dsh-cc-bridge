/**
 * What the recorded SDK streams say about the wire: where they are, how to read them, and which fields
 * the adapter reads from them. Shared by the replay test, which holds the recordings to this contract,
 * by the FakeQuery conformance test, which holds the fake to it, and by the interleavings test, which holds
 * every message its child sends to it.
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'sdk-stream')
export const TOOL_USE_ID_META = 'claudecode/toolUseId'

export const load = name => readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line))

export const kindOf = value => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)
export const valueAt = (value, path) => path.reduce((inner, key) => inner?.[key], value)

const streamEvent = type => message => message.type === 'stream_event' && message.event?.type === type
const blockStart = type => message => streamEvent('content_block_start')(message) && message.event.content_block?.type === type
const blockDelta = type => message => streamEvent('content_block_delta')(message) && message.event.delta?.type === type
const COUNTS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']

/** Each field src/ reads from the wire: where it is read, which lines carry it, and the type it must have. */
export const FIELDS_READ = [
  { read: 'type of every message', source: 'sdk', carries: () => true, path: ['type'], kind: 'string' },
  { read: 'type of a stream event', source: 'sdk', carries: message => message.type === 'stream_event', path: ['event', 'type'], kind: 'string' },
  { read: 'index of a block start', source: 'sdk', carries: streamEvent('content_block_start'), path: ['event', 'index'], kind: 'number' },
  { read: 'content block of a block start', source: 'sdk', carries: streamEvent('content_block_start'), path: ['event', 'content_block', 'type'], kind: 'string' },
  { read: 'id of a tool_use block', source: 'sdk', carries: blockStart('tool_use'), path: ['event', 'content_block', 'id'], kind: 'string' },
  { read: 'name of a tool_use block', source: 'sdk', carries: blockStart('tool_use'), path: ['event', 'content_block', 'name'], kind: 'string' },
  { read: 'text of a text delta', source: 'sdk', carries: blockDelta('text_delta'), path: ['event', 'delta', 'text'], kind: 'string' },
  { read: 'thinking of a thinking delta', source: 'sdk', carries: blockDelta('thinking_delta'), path: ['event', 'delta', 'thinking'], kind: 'string' },
  { read: 'partial_json of an input_json delta', source: 'sdk', carries: blockDelta('input_json_delta'), path: ['event', 'delta', 'partial_json'], kind: 'string' },
  ...COUNTS.flatMap(count => [
    { read: `${count} of a message start`, source: 'sdk', carries: streamEvent('message_start'), path: ['event', 'message', 'usage', count], kind: 'number' },
    { read: `${count} of a message delta`, source: 'sdk', carries: streamEvent('message_delta'), path: ['event', 'usage', count], kind: 'number' },
  ]),
  { read: 'non-null stop reason of a message delta', source: 'sdk', carries: message => streamEvent('message_delta')(message) && message.event.delta?.stop_reason != null, path: ['event', 'delta', 'stop_reason'], kind: 'string' },
  ...[['status', 'string'], ['rateLimitType', 'string'], ['overageStatus', 'string'], ['isUsingOverage', 'boolean'], ['resetsAt', 'number']]
    .map(([field, kind]) => ({ read: `${field} of the rate limit report`, source: 'sdk', carries: message => message.type === 'rate_limit_event', path: ['rate_limit_info', field], kind })),
  { read: 'subtype of a result', source: 'sdk', carries: message => message.type === 'result', path: ['subtype'], kind: 'string' },
  { read: 'session id of an init', source: 'sdk', carries: message => message.type === 'system' && message.subtype === 'init', path: ['session_id'], kind: 'string' },
  { read: 'content of a user message', source: 'sdk', carries: message => message.type === 'user', path: ['message', 'content'], kind: 'array' },
  { read: 'isReplay of a replayed user message', source: 'sdk', carries: message => message.type === 'user' && message.isReplay !== undefined, path: ['isReplay'], kind: 'boolean' },
  { read: 'uuid of a replayed user message', source: 'sdk', carries: message => message.type === 'user' && message.isReplay === true, path: ['uuid'], kind: 'string' },
  { read: 'uuid of an assistant message', source: 'sdk', carries: message => message.type === 'assistant', path: ['uuid'], kind: 'string' },
  { read: 'content of an assistant message', source: 'sdk', carries: message => message.type === 'assistant', path: ['message', 'content'], kind: 'array' },
  { read: 'non-null stop reason of an assistant message', source: 'sdk', carries: message => message.type === 'assistant' && message.message.stop_reason != null, path: ['message', 'stop_reason'], kind: 'string' },
  { read: 'error of an assistant message that reports one', source: 'sdk', carries: message => message.type === 'assistant' && message.error !== undefined, path: ['error'], kind: 'string' },
  { read: 'is_error of a result', source: 'sdk', carries: message => message.type === 'result', path: ['is_error'], kind: 'boolean' },
  { read: 'result text of a result', source: 'sdk', carries: message => message.type === 'result', path: ['result'], kind: 'string' },
  { read: 'terminal_reason of a result', source: 'sdk', carries: message => message.type === 'result', path: ['terminal_reason'], kind: 'string' },
  { read: 'non-null stop reason of a result', source: 'sdk', carries: message => message.type === 'result' && message.stop_reason != null, path: ['stop_reason'], kind: 'string' },
  { read: 'api_error_status of a failed result', source: 'sdk', carries: message => message.type === 'result' && message.is_error === true, path: ['api_error_status'], kind: 'number' },
  { read: 'name of a tools/call', source: 'mcp', carries: () => true, path: ['name'], kind: 'string' },
  { read: 'arguments of a tools/call', source: 'mcp', carries: () => true, path: ['arguments'], kind: 'object' },
  { read: 'tool use id in the _meta of a tools/call', source: 'mcp', carries: () => true, path: ['_meta', TOOL_USE_ID_META], kind: 'string' },
  { read: 'content of a tool result', source: 'mcp-result', carries: () => true, path: ['result', 'content'], kind: 'array' },
  { read: 'isError of a failed tool result', source: 'mcp-result', carries: line => line.result.isError !== undefined, path: ['result', 'isError'], kind: 'boolean' },
]

/** Wire fields src/ reads that no recording carries yet. A recording that gains one must move it into FIELDS_READ. */
export const UNRECORDED = [
  { read: 'errors of a result', source: 'sdk', carries: message => message.type === 'result', path: ['errors'] },
  { read: 'overageInUse of the rate limit report', source: 'sdk', carries: message => message.type === 'rate_limit_event', path: ['rate_limit_info', 'overageInUse'] },
  { read: 'overageResetsAt of the rate limit report', source: 'sdk', carries: message => message.type === 'rate_limit_event', path: ['rate_limit_info', 'overageResetsAt'] },
]

export const recordedLines = () => readdirSync(FIXTURES).filter(file => file.endsWith('.jsonl')).sort()
  .flatMap(file => load(file.replace(/\.jsonl$/, '')).map(line => ({ file, line })))

/** The class of a message: what the recordings are grouped by, down to the block and delta type of a stream event. */
export const classOf = message => {
  if (message.type === 'stream_event') {
    const { event } = message
    const inner = event?.type === 'content_block_start' ? event.content_block?.type
      : event?.type === 'content_block_delta' ? event.delta?.type
        : undefined
    return ['stream_event', event?.type, inner].filter(part => part !== undefined).join('/')
  }
  if (message.type === 'user' && message.isReplay === true) return 'user/isReplay'
  return message.type === 'system' || message.type === 'result' ? `${message.type}/${message.subtype}` : String(message.type)
}

/** Every key path of a message with the type held there. Arrays are leaves: their elements are not part of the shape. */
const shapeOf = (value, prefix = '') => Object.entries(value).flatMap(([key, inner]) => {
  const path = prefix === '' ? key : `${prefix}.${key}`
  const entry = `${path}:${kindOf(inner)}`
  return kindOf(inner) === 'object' && Object.keys(inner).length > 0 ? [entry, ...shapeOf(inner, path)] : [entry]
})

export const streamClassesOf = messages => messages.filter(message => message.type === 'stream_event').map(classOf)

/** The class pairs a run of stream events passes through. A turn begins with `^`, and a message_stop ends it. */
export const transitionsOf = classes => {
  let before = '^'
  return classes.map(kind => {
    const transition = `${before} -> ${kind}`
    before = kind === 'stream_event/message_stop' ? '^' : kind
    return transition
  })
}

export const recordings = new Map()
for (const { file, line } of recordedLines()) {
  recordings.set(file, [...(recordings.get(file) ?? []), line])
}

export const recorded = (() => {
  const shapes = new Map()
  const always = new Map()
  const transitions = new Set()
  for (const lines of recordings.values()) {
    const messages = lines.filter(line => line.kind === 'sdk').map(line => line.message)
    for (const message of messages) {
      const kind = classOf(message)
      const shape = new Set(shapeOf(message))
      shapes.set(kind, new Set([...(shapes.get(kind) ?? []), ...shape]))
      always.set(kind, always.has(kind) ? new Set([...always.get(kind)].filter(entry => shape.has(entry))) : shape)
    }
    for (const transition of transitionsOf(streamClassesOf(messages))) transitions.add(transition)
  }
  return { shapes, always, transitions }
})()

const ROOT = join(import.meta.dirname, '..', '..')
const TYPINGS = readFileSync(join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts'), 'utf8')

export const typingOf = name => {
  const start = TYPINGS.indexOf(`export declare type ${name} = {`)
  assert.notEqual(start, -1, `${name} is gone from the SDK typings`)
  return TYPINGS.slice(start, TYPINGS.indexOf('\n};', start))
}

/** What the SDK typings say about a message of a class no recording holds: its keys, and its type and subtype. */
const typingProblems = (message, name) => {
  const block = typingOf(name)
  const keys = new Set([...block.matchAll(/^ {4}(\w+)\??:/gm)].map(found => found[1]))
  const problems = Object.keys(message).filter(key => !keys.has(key)).map(key => `${name} in the SDK typings has no ${key}`)
  for (const key of ['type', 'subtype']) {
    if (key in message && !new RegExp(`^ {4}${key}: [^;]*'${message[key]}'`, 'm').test(block)) {
      problems.push(`${name} in the SDK typings does not allow the ${key} ${message[key]}`)
    }
  }
  return problems
}

/**
 * Message classes the helpers send and no recording holds. A recording is of a healthy run (and one HTTP failure),
 * so these cannot be in it; the SDK typings stand in for the wire.
 */
export const UNRECORDED_CLASSES = [
  { kind: 'result/error_max_turns', typing: 'SDKResultError', reason: 'the CLI ends a query for its own reasons: no recorded run did' },
  { kind: 'result/error_during_execution', typing: 'SDKResultError', reason: 'the CLI ends a query for its own reasons: no recorded run did' },
  { kind: 'tool_progress', typing: 'SDKToolProgressMessage', reason: 'sent every 30 s while a tool call runs: the recorded tool calls answered at once' },
]

/**
 * Classes the fake sends with only the fields the adapter reads and the tests use, not the sixty a result or
 * a rate-limit report carries. A stream event, which is most of what the fake sends, must carry every key
 * that all recorded messages of its class carry.
 */
const PARTIAL_BY_DESIGN = ['result/success', 'rate_limit_event', 'system/init', 'assistant']

/** Every way a message can differ from the wire the recordings and typings show: an empty list conforms. */
export const problemsWith = message => {
  const kind = classOf(message)
  const shape = recorded.shapes.get(kind)
  if (shape === undefined) {
    const declared = UNRECORDED_CLASSES.find(entry => entry.kind === kind)
    return declared === undefined
      ? [`${kind}: no recording holds this class of message, and it is not declared as unrecorded`]
      : typingProblems(message, declared.typing)
  }
  const problems = shapeOf(message).filter(entry => !shape.has(entry)).map(entry => `${kind}: ${entry} is in no recorded message of this class`)
  if (!PARTIAL_BY_DESIGN.includes(kind)) {
    const present = new Set(shapeOf(message))
    for (const entry of recorded.always.get(kind)) if (!present.has(entry)) problems.push(`${kind}: ${entry} is in every recorded message of this class and not in this one`)
  }
  for (const { read, source, carries, path, kind: expected } of FIELDS_READ) {
    if (source === 'sdk' && carries(message) && kindOf(valueAt(message, path)) !== expected) {
      problems.push(`${kind}: the ${read} is ${kindOf(valueAt(message, path))}, the adapter reads ${expected}`)
    }
  }
  return problems
}
