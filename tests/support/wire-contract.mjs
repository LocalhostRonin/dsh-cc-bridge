/**
 * What the recorded SDK streams say about the wire: where they are, how to read them, and which fields
 * the adapter reads from them. Shared by the replay test, which holds the recordings to this contract,
 * and by the FakeQuery conformance test, which holds the fake to it.
 */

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
  ...[['status', 'string'], ['rateLimitType', 'string'], ['overageStatus', 'string'], ['isUsingOverage', 'boolean'], ['resetsAt', 'number']]
    .map(([field, kind]) => ({ read: `${field} of the rate limit report`, source: 'sdk', carries: message => message.type === 'rate_limit_event', path: ['rate_limit_info', field], kind })),
  { read: 'subtype of a result', source: 'sdk', carries: message => message.type === 'result', path: ['subtype'], kind: 'string' },
  { read: 'is_error of a result', source: 'sdk', carries: message => message.type === 'result', path: ['is_error'], kind: 'boolean' },
  { read: 'result text of a result', source: 'sdk', carries: message => message.type === 'result', path: ['result'], kind: 'string' },
  { read: 'terminal_reason of a result', source: 'sdk', carries: message => message.type === 'result', path: ['terminal_reason'], kind: 'string' },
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
