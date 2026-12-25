/**
 * The continuity rules, without a CLI: what a record fingerprints, how a history is compared with what the CLI session
 * saw, which plan follows, and how the messages the CLI sends are read.
 *
 * Run with: node --experimental-test-module-mocks --test tests/continuity.test.mjs
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import {
  ResumeMiss, answeredCalls, cleanResult, describePlan, divergence, fingerprintOf, fresh, initSession,
  isResumeMiss, planFor, replayedUuid, replyUuid, rewound, seenOf,
} from '../src/continuity.ts'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const user = text => ({ role: 'user', parts: [`<user>\n${text}\n</user>`] })
const assistant = text => ({ role: 'assistant', parts: [`<assistant>\n${text}\n</assistant>`] })
const tool = (id, text = id) => ({ role: 'tool', id, parts: [`<tool_result id="${id}">${text}</tool_result>`], result: { content: [{ type: 'text', text }] } })

const INPUT = {
  model: 'claude-haiku-4-5', effort: undefined, cwd: '/work', instructions: ['be brief'], system: undefined,
  tools: [{ name: 'alpha', description: 'the alpha tool', parameters: { type: 'object', properties: {} } }],
}

const FINGERPRINT = fingerprintOf(INPUT)

/** A live query as the plans see it: alive, and having answered the calls in `answered`. */
const queryOf = (answered = [], alive = true) => ({ alive, answered: new Set(answered) })

const recordOf = (entries, state, extra = {}) => ({
  fingerprint: FINGERPRINT,
  query: queryOf(),
  cliSession: 'cli-1',
  seen: seenOf(entries),
  state,
  sentCalls: [],
  awaitAck: new Map(),
  ...extra,
})

const IDLE = { kind: 'idle' }
const parked = (...calls) => ({ kind: 'parked', calls })

const SEEN = [user('one'), assistant('two')]

test('the fingerprint changes in exactly the field that changed', () => {
  const changes = {
    model: { model: 'claude-sonnet-5-5' },
    effort: { effort: 'high' },
    cwd: { cwd: '/elsewhere' },
    instructions: { instructions: ['be verbose'] },
    system: { system: 'append this' },
    tools: { tools: [] },
  }
  for (const [field, change] of Object.entries(changes)) {
    const changed = fingerprintOf({ ...INPUT, ...change })
    const differing = Object.keys(changed).filter(key => changed[key] !== FINGERPRINT[key])
    assert.deepEqual(differing, [field])
  }
})

test('the fingerprint tells apart what a plain concatenation would not, and an absent option from an empty one', () => {
  assert.notEqual(fingerprintOf({ ...INPUT, instructions: ['a', 'b'] }).instructions, fingerprintOf({ ...INPUT, instructions: ['ab'] }).instructions)
  assert.notEqual(fingerprintOf({ ...INPUT, system: '' }).system, FINGERPRINT.system)
  assert.notEqual(fingerprintOf({ ...INPUT, effort: 'null' }).effort, FINGERPRINT.effort)
})

test('a tool\'s description and schema are in the fingerprint', () => {
  const [alpha] = INPUT.tools
  assert.notEqual(fingerprintOf({ ...INPUT, tools: [{ ...alpha, description: 'changed' }] }).tools, FINGERPRINT.tools)
  assert.notEqual(fingerprintOf({ ...INPUT, tools: [{ ...alpha, parameters: { type: 'object', properties: { a: {} } } }] }).tools, FINGERPRINT.tools)
})

test('what the session saw is the role and a digest of the text', () => {
  const [one, two, result] = seenOf([user('one'), assistant('two'), tool('toolu_A')])
  assert.deepEqual([one.role, two.role, result.role], ['user', 'assistant', 'tool'])
  assert.match(one.digest, /^[0-9a-f]{64}$/)
  assert.notEqual(one.digest, seenOf([user('two')])[0].digest)
  assert.notEqual(seenOf([user('x')])[0].digest, seenOf([assistant('x')])[0].digest, 'the role is part of the digest')
})

const picture = (digest, mediaType = 'image/png') => ({ mediaType, data: 'ignored', digest })
const shown = (...parts) => ({ role: 'user', parts: ['<user>\n', ...parts, '\n</user>'] })

test('an image is part of an entry: its bytes and media type change the digest, its base64 text does not', () => {
  const [base] = seenOf([shown(picture('aa'))])
  assert.equal(seenOf([shown(picture('aa'))])[0].digest, base.digest, 'the same bytes are the same entry')
  assert.equal(seenOf([shown({ ...picture('aa'), data: 'another encoding of nothing that matters' })])[0].digest, base.digest, 'the digest is of the bytes, which are summed once')
  assert.notEqual(seenOf([shown(picture('bb'))])[0].digest, base.digest, 'other bytes')
  assert.notEqual(seenOf([shown(picture('aa', 'image/jpeg'))])[0].digest, base.digest, 'another media type')
  assert.notEqual(seenOf([shown('<user>\n')])[0].digest, base.digest, 'text is not an image')
  assert.notEqual(seenOf([shown(picture('aa'), picture('aa'))])[0].digest, base.digest, 'a second image')
  assert.notEqual(seenOf([{ role: 'user', parts: [picture('aa'), '<user>\n\n</user>'] }])[0].digest, base.digest, 'the same pieces in another order')
})

test('a history whose image changed parts from what the session saw at that entry, and a same-bytes history does not', () => {
  const seen = seenOf([user('one'), shown(picture('aa'))])
  assert.equal(divergence(seen, [user('one'), shown(picture('aa')), user('more')]), -1)
  assert.equal(divergence(seen, [user('one'), shown(picture('bb'))]), 1)
  assert.equal(divergence(seen, [user('one'), shown('[image omitted to fit request image limits]')]), 1, 'an image dsh offloaded since')
})

test('a history that extends what the session saw has no divergence, and one that parts names where', () => {
  const seen = seenOf(SEEN)
  assert.equal(divergence(seen, [...SEEN, user('three')]), -1)
  assert.equal(divergence(seen, SEEN), -1)
  assert.equal(divergence(seen, [user('one'), assistant('changed'), user('three')]), 1)
  assert.equal(divergence(seen, [user('changed'), assistant('two')]), 0)
  assert.equal(divergence(seen, [user('one')]), 1, 'a history shorter than what the session saw parts from it where it ends')
  assert.equal(divergence(seen, []), 0)
})

test('the text split across entries differently is not the same history', () => {
  assert.equal(divergence(seenOf([user('ab')]), [user('a'), user('b')]), 0)
  assert.equal(divergence(seenOf([user('a'), user('b')]), [user('ab')]), 0)
})

test('a run of results is one place in the history, compared as a set: the order the host appended them in is its own', () => {
  const seen = seenOf([user('go'), assistant('calls'), tool('toolu_A'), tool('toolu_B'), assistant('done')])
  assert.equal(divergence(seen, [user('go'), assistant('calls'), tool('toolu_B'), tool('toolu_A'), assistant('done')]), -1)
  assert.equal(divergence(seen, [user('go'), assistant('calls'), tool('toolu_A'), assistant('done')]), 2, 'a result missing')
  assert.equal(divergence(seen, [user('go'), assistant('calls'), tool('toolu_A'), tool('toolu_C'), assistant('done')]), 2, 'a result of another call')
  assert.equal(divergence(seen, [user('go'), assistant('calls'), tool('toolu_A', 'other'), tool('toolu_B'), assistant('done')]), 2, 'a result that says something else')
  assert.equal(divergence(seen, [user('go'), assistant('calls'), tool('toolu_A'), tool('toolu_B'), tool('toolu_C'), assistant('done')]), 4, 'a result added to the run parts at the next place')
})

test('no record is a fresh query', () => {
  assert.deepEqual(planFor(undefined, FINGERPRINT, SEEN), fresh('no-record'))
})

test('a record whose query is still running is a fresh query', () => {
  assert.deepEqual(planFor(recordOf(SEEN, { kind: 'running' }), FINGERPRINT, [...SEEN, user('three')]), fresh('running'))
})

test('a changed configuration is a fresh query that names the fields, checked before the entries', () => {
  const record = recordOf(SEEN, IDLE)
  assert.deepEqual(planFor(record, fingerprintOf({ ...INPUT, model: 'claude-sonnet-5-5' }), [...SEEN, user('three')]), fresh('fingerprint:model'))
  assert.deepEqual(planFor(record, fingerprintOf({ ...INPUT, effort: 'low', system: 's' }), [user('changed')]), fresh('fingerprint:effort,system'))
})

test('an entry that differs from the one the session saw names its position', () => {
  const record = recordOf(SEEN, IDLE)
  assert.deepEqual(planFor(record, FINGERPRINT, [user('one'), assistant('changed'), user('three')]), fresh('chain-mismatch:1'))
  assert.deepEqual(planFor(record, FINGERPRINT, [user('one')]), fresh('chain-mismatch:1'))
})

test('an idle record with only user entries after what the session saw resumes its CLI session with them', () => {
  const record = recordOf(SEEN, IDLE)
  const added = [user('three'), user('four')]
  assert.deepEqual(planFor(record, FINGERPRINT, [...SEEN, ...added]), {
    mode: 'resume', reason: 'prefix', record, cliSession: 'cli-1', users: added,
  })
})

test('an idle record with nothing new, something other than user entries, or no CLI session is a fresh query', () => {
  assert.deepEqual(planFor(recordOf(SEEN, IDLE), FINGERPRINT, SEEN), fresh('tail-empty'))
  assert.deepEqual(planFor(recordOf(SEEN, IDLE), FINGERPRINT, [...SEEN, user('three'), assistant('four')]), fresh('tail-not-user'))
  assert.deepEqual(planFor(recordOf(SEEN, IDLE), FINGERPRINT, [...SEEN, tool('toolu_X')]), fresh('tail-not-user'))
  assert.deepEqual(planFor(recordOf(SEEN, IDLE, { cliSession: undefined }), FINGERPRINT, [...SEEN, user('three')]), fresh('no-session'))
})

const ROUND = [user('go'), assistant('calls')]

test('a parked record is delivered the exact set of results of its calls, in any order, with the user entries that follow them', () => {
  const record = recordOf(ROUND, parked('toolu_A', 'toolu_B'))
  for (const results of [[tool('toolu_A'), tool('toolu_B')], [tool('toolu_B'), tool('toolu_A')]]) {
    const plan = planFor(record, FINGERPRINT, [...ROUND, ...results])
    assert.deepEqual([plan.mode, plan.reason, plan.results, plan.users], ['deliver', 'prefix', results, []])
  }
  const injected = planFor(record, FINGERPRINT, [...ROUND, tool('toolu_A'), tool('toolu_B'), user('time'), user('date')])
  assert.deepEqual([injected.mode, injected.users], ['deliver', [user('time'), user('date')]])
  assert.equal(injected.record, record)
})

test('results that are not exactly those of the parked calls are a fresh query', () => {
  const record = recordOf(ROUND, parked('toolu_A', 'toolu_B'))
  const refused = {
    'one result missing': [tool('toolu_A')],
    'a result given twice': [tool('toolu_A'), tool('toolu_A')],
    'a result of a call nothing announced': [tool('toolu_A'), tool('toolu_Z')],
    'a user entry before the results': [user('time'), tool('toolu_A'), tool('toolu_B')],
    'an assistant entry among them': [tool('toolu_A'), assistant('x')],
    'an extra result': [tool('toolu_A'), tool('toolu_B'), tool('toolu_C')],
    'nothing': [],
  }
  for (const [what, added] of Object.entries(refused)) {
    assert.deepEqual(planFor(record, FINGERPRINT, [...ROUND, ...added]), fresh('results-mismatch'), what)
  }
  assert.deepEqual(planFor(record, FINGERPRINT, [...ROUND, tool('toolu_A'), tool('toolu_B'), assistant('x')]), fresh('results-mismatch'), 'anything after the results that is not a user entry')
})

test('a parked record whose query is gone, or whose call the CLI answered itself, is a fresh query', () => {
  const results = [...ROUND, tool('toolu_A')]
  assert.deepEqual(planFor(recordOf(ROUND, parked('toolu_A'), { query: queryOf([], false) }), FINGERPRINT, results), fresh('query-gone'))
  assert.deepEqual(planFor(recordOf(ROUND, parked('toolu_A'), { query: queryOf(['toolu_A']) }), FINGERPRINT, results), fresh('answered-by-cli'))
})

test('the decision is described by its mode, reason and how much the session had, with only the tail of the key', () => {
  const record = recordOf(SEEN, IDLE)
  assert.equal(describePlan(fresh('no-record'), 'session-6f1e4a9c-b2d7-4e55-8a31-0c9d7e2b5a14'), 'claude-bridge session: mode=fresh reason=no-record session=7e2b5a14')
  assert.equal(describePlan(planFor(record, FINGERPRINT, [...SEEN, user('three')]), 'S'), 'claude-bridge session: mode=resume reason=prefix from=2 session=S')
  const delivery = planFor(recordOf(ROUND, parked('toolu_A')), FINGERPRINT, [...ROUND, tool('toolu_A')])
  assert.equal(describePlan(delivery, 'S'), 'claude-bridge session: mode=deliver reason=prefix from=2 session=S')
  assert.equal(describePlan(fresh('fingerprint:model,tools'), 'k'), 'claude-bridge session: mode=fresh reason=fingerprint:model,tools session=k')
})

// A request the host runs again must continue the same CLI session and reach it once: a plain resume would keep the
// failed turn in that session, so the prompt would arrive twice. The session is taken back to the last clean reply.
const REPLY = '00000000-0000-4000-a000-000000000001'
const ANCHOR = { at: REPLY, seen: SEEN.length }

test('a record goes back to its last clean reply, and the plan resumes the CLI session there with all that came after', () => {
  const failed = recordOf([...SEEN, user('three')], { kind: 'running' }, {
    anchor: ANCHOR, sentCalls: ['toolu_A'], awaitAck: new Map([['uuid', [user('four')]]]),
  })
  const back = rewound(failed)
  assert.deepEqual(back.seen, seenOf(SEEN))
  assert.deepEqual([back.sentCalls, back.awaitAck.size, back.cliSession, back.anchor], [[], 0, 'cli-1', ANCHOR])
  const added = [user('three'), assistant('calls'), tool('toolu_A')]
  const plan = planFor(back, FINGERPRINT, [...SEEN, ...added])
  assert.deepEqual(plan, { mode: 'resume', reason: 'rewind', record: back, cliSession: 'cli-1', at: REPLY, entries: added })
  assert.equal(describePlan(plan, 'S'), 'claude-bridge session: mode=resume reason=rewind from=2 session=S')
})

test('a record with no clean reply to go back to, or no CLI session, cannot be taken back', () => {
  assert.equal(rewound(recordOf(SEEN, { kind: 'running' })), undefined)
  assert.equal(rewound(recordOf(SEEN, { kind: 'running' }, { anchor: ANCHOR, cliSession: undefined })), undefined)
})

test('a record taken back still starts fresh when the history before the reply changed, or nothing follows it', () => {
  const back = rewound(recordOf([...SEEN, user('three')], { kind: 'running' }, { anchor: ANCHOR }))
  assert.deepEqual(planFor(back, FINGERPRINT, [user('one'), assistant('changed'), user('three')]), fresh('chain-mismatch:1'))
  assert.deepEqual(planFor(back, FINGERPRINT, SEEN), fresh('tail-empty'))
  assert.deepEqual(planFor(back, fingerprintOf({ ...INPUT, system: 's' }), [...SEEN, user('three')]), fresh('fingerprint:system'))
})

test('the reply a session can be taken back to is named by an assistant message, and by nothing else', () => {
  assert.equal(replyUuid({ type: 'assistant', uuid: REPLY, message: { content: [] } }), REPLY)
  for (const other of [
    { type: 'user', uuid: REPLY }, { type: 'stream_event', uuid: REPLY }, { type: 'assistant' }, { type: 'assistant', uuid: 7 }, null, 'assistant',
  ]) {
    assert.equal(replyUuid(other), undefined, JSON.stringify(other))
  }
})

test('a result is a clean end only as success, not an error, completed', () => {
  const clean = { type: 'result', subtype: 'success', is_error: false, result: '', terminal_reason: 'completed' }
  assert.equal(cleanResult(clean), true)
  for (const spoiled of [
    { subtype: 'error_during_execution' }, { is_error: true }, { terminal_reason: 'max_turns' }, { type: 'assistant' }, { terminal_reason: undefined },
  ]) {
    assert.equal(cleanResult({ ...clean, ...spoiled }), false, JSON.stringify(spoiled))
  }
  for (const other of [undefined, null, 'result', 3]) assert.equal(cleanResult(other), false)
})

test('the session id of an init message is told from everything else', () => {
  const init = { type: 'system', subtype: 'init', session_id: 'cli-1' }
  assert.equal(initSession(init), 'cli-1')
  for (const other of [
    { ...init, session_id: '' }, { ...init, session_id: 3 }, { ...init, subtype: 'status' }, { ...init, type: 'result' }, null, undefined, 'init',
  ]) {
    assert.equal(initSession(other), undefined, JSON.stringify(other))
  }
})

test('the uuid of a replayed user message is told from a user message that is not a replay', () => {
  const echo = { type: 'user', isReplay: true, uuid: 'u-1' }
  assert.equal(replayedUuid(echo), 'u-1')
  for (const other of [
    { ...echo, isReplay: false }, { type: 'user', uuid: 'u-1' }, { ...echo, uuid: 3 }, { ...echo, type: 'assistant' }, null, 'echo',
  ]) {
    assert.equal(replayedUuid(other), undefined, JSON.stringify(other))
  }
})

test('the calls a user message answers are the ids of its tool_result blocks', () => {
  const answering = content => ({ type: 'user', message: { role: 'user', content } })
  assert.deepEqual(answeredCalls(answering([
    { type: 'tool_result', tool_use_id: 'toolu_A' }, { type: 'text', text: 'x' }, { type: 'tool_result', tool_use_id: 'toolu_B' },
  ])), ['toolu_A', 'toolu_B'])
  assert.deepEqual(answeredCalls(answering([{ type: 'tool_result' }, { type: 'tool_result', tool_use_id: 3 }, 'text', null])), [])
  assert.deepEqual(answeredCalls(answering('plain text')), [])
  assert.deepEqual(answeredCalls({ type: 'user', message: null }), [])
  assert.deepEqual(answeredCalls({ type: 'assistant', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_A' }] } }), [])
  assert.deepEqual(answeredCalls(undefined), [])
})

test('the result the CLI sends for a session, or a message in it, that it does not have is told from every other result', () => {
  const missing = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: 1234'] }
  assert.equal(isResumeMiss(missing), true)
  // CLI 2.1.354, asked to resume at a message the session does not hold, refuses before any request.
  assert.equal(isResumeMiss({ ...missing, errors: [`No message found with message.uuid of: ${REPLY}`] }), true)
  for (const other of [
    { ...missing, errors: ['API Error: 500'] }, { ...missing, errors: [] }, { ...missing, errors: 'No conversation found with session ID: 1' },
    { ...missing, errors: [3] }, { ...missing, is_error: false }, { ...missing, subtype: 'success' }, { ...missing, type: 'assistant' }, null,
  ]) {
    assert.equal(isResumeMiss(other), false, JSON.stringify(other))
  }
})

test('a miss is an error of its own, so nothing else can be taken for one', () => {
  const miss = new ResumeMiss()
  assert.ok(miss instanceof Error)
  assert.equal(miss.name, 'ResumeMiss')
  assert.match(miss.message, /no session to resume/)
})
