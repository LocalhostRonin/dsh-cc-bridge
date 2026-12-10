/**
 * The live compatibility test, tested offline: the rule it holds the bridge to, the invariants (each shown able to fail on a
 * mutant trace), the parsers at its boundaries, the driver against a fake dsh, the record and the guard on what the README
 * may claim, and the opt-in guard that keeps it out of npm test and CI. Nothing here reaches the account or installs dsh.
 *
 * Run with: node --experimental-test-module-mocks --test tests/live-compat.test.mjs
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import semver from 'semver'
import { describePlan, fingerprintOf, planFor, seenOf } from '../src/continuity.ts'
import { MODELS } from '../src/models.ts'
import { startDsh } from '../scripts/live-compat/acp.ts'
import { claimsProblems } from '../scripts/live-compat/claims.ts'
import {
  parseAcpLine, parseDecisionLine, parseModelOptions, parseObserverLine, parseTranscript,
} from '../scripts/live-compat/events.ts'
import { evaluate, expectedPerStep, verdictsOf } from '../scripts/live-compat/invariants.ts'
import { DEFAULT_VERSIONS, exitCodeOf, parseArgs } from '../scripts/live-compat/main.ts'
import {
  formatRecord, mergeResult, parseRecord, renderMarkdown, renderSummary, statusOf, toRecordResult, updateRecordFile,
} from '../scripts/live-compat/record.ts'
import { expectedAfter, expectedDecisions } from '../scripts/live-compat/rule.ts'
import { play, sliceOf } from '../scripts/live-compat/run.ts'
import {
  CHECK_IDS, MODEL, MODEL_NAME, PROVIDER, REQUEST_CAP, buildScenario, plannedRequests, requestsOf,
} from '../scripts/live-compat/scenario.ts'
import {
  RUN_PREFIX, acquireLock, assertIsolated, descendantsOf, encodeCwd, factsOf, killGroup, ownTranscriptDir, parsePs, removeOwnTranscripts, sweepStale,
} from '../scripts/live-compat/sandbox.ts'
import { dynamicImportsOf, staticImportsOf } from './support/import-scan.mjs'

const TEST_TIMEOUT_MS = 20_000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'live-compat.mjs')
const FAKE_DSH = join(import.meta.dirname, 'support', 'fake-dsh.mjs')
const QUINT = readFileSync(join(ROOT, 'specs', 'session-continuity', 'session.qnt'), 'utf8')

const SEED = 'a1b2c3'
const SCENARIO = buildScenario(SEED, '/work')
const WORD = `PLUM-${SEED}`
const TOKEN_A = `TOKEN-A-${SEED}`
const TOKEN_B = `TOKEN-B-${SEED}`

test('the scenario is data: seven steps, nine requests, under the cap, on a 5.5 model that MODELS names', () => {
  assert.equal(SCENARIO.steps.length, 7)
  assert.equal(plannedRequests(SCENARIO), 9)
  assert.ok(plannedRequests(SCENARIO) <= REQUEST_CAP)
  assert.match(MODEL, /^claude-[a-z]+-5-5$/)
  assert.equal(MODELS.find(entry => entry.id === MODEL)?.name, MODEL_NAME)
  assert.deepEqual(SCENARIO.steps.map(step => requestsOf(step)), [1, 1, 1, 2, 2, 1, 1])
  assert.deepEqual([...new Set(SCENARIO.steps.map(step => step.check))].toSorted(), CHECK_IDS.filter(id => id !== 'load' && id !== 'ambient').toSorted())
})

test('every nonce is unique, none is inside another, and each appears once in its own prompt', () => {
  const nonces = SCENARIO.steps.map(step => step.nonce)
  assert.equal(new Set(nonces).size, nonces.length)
  for (const nonce of nonces) assert.equal(nonces.filter(other => other.includes(nonce)).length, 1)
  for (const step of SCENARIO.steps) assert.equal(step.prompt.split(step.nonce).length - 1, 1)
})

test('the witnesses and invariants the scenario and the checks name exist in session.qnt', () => {
  const witnesses = new Set(SCENARIO.steps.flatMap(step => step.witnesses))
  assert.deepEqual([...witnesses].toSorted(), ['wAbortFlight', 'wDeliver', 'wResumeAcrossTurns'])
  for (const name of [...witnesses, 'SEEN_MATCHES', 'NO_LOST_RESULT', 'NO_SEND_AFTER_OUTPUT_ON_FALLBACK', 'ONE_HOLDER', 'NO_STRAY_TURN']) {
    assert.match(QUINT, new RegExp(`^ {2}val ${name}\\b`, 'm'), name)
  }
})

/** Every abstract situation the oracle covers, built the way continuity.test.mjs builds them, and what planFor says. */
test('the oracle equals planFor on every abstract situation', () => {
  const user = text => ({ role: 'user', parts: [`<user>\n${text}\n</user>`] })
  const assistant = text => ({ role: 'assistant', parts: [`<assistant>\n${text}\n</assistant>`] })
  const tool = id => ({ role: 'tool', id, parts: [`<tool_result id="${id}"></tool_result>`], result: { content: [] } })
  const input = { model: MODEL, effort: undefined, cwd: '/work', instructions: [], system: undefined, tools: [] }
  const fingerprint = fingerprintOf(input)
  const seen = [user('one'), assistant('two')]
  const record = state => ({ fingerprint, query: { alive: true, answered: new Set() }, cliSession: 'cli-1', seen: seenOf(seen), state, sentCalls: [], awaitAck: new Map() })
  const planned = (previous, history) => {
    const plan = planFor(previous === 'none' || previous === 'aborted' ? undefined : record(previous === 'tool-calls' ? { kind: 'parked', calls: ['c1'] } : { kind: 'idle' }), fingerprint, history)
    return `${plan.mode}/${plan.reason}`
  }
  const describe = expected => `${expected.mode}/${expected.reason}`
  assert.equal(planned('none', [...seen, user('three')]), describe(expectedAfter('none')))
  assert.equal(planned('aborted', [...seen, user('three')]), describe(expectedAfter('aborted')))
  assert.equal(planned('clean-end', [...seen, user('three')]), describe(expectedAfter('clean-end')))
  assert.equal(planned('tool-calls', [...seen, tool('c1')]), describe(expectedAfter('tool-calls')))
  assert.deepEqual(expectedDecisions('none', ['clean-end', 'tool-calls', 'tool-calls', 'clean-end']).map(describe),
    ['fresh/no-record', 'resume/prefix', 'deliver/prefix', 'deliver/prefix'])
  assert.deepEqual(expectedDecisions('aborted', ['clean-end']).map(describe), ['fresh/no-record'])
})

/** What describePlan prints for each shape of plan parses back to the same decision: a log-format change fails here, offline. */
test('every plan describePlan prints parses into the decision it describes', () => {
  const fresh = reason => ({ mode: 'fresh', reason })
  const continued = (mode, from) => ({ mode, reason: 'prefix', record: { seen: { length: from } } })
  const plans = [
    fresh('no-record'), fresh('running'), fresh('query-gone'), fresh('answered-by-cli'), fresh('results-mismatch'), fresh('tail-empty'),
    fresh('tail-not-user'), fresh('no-session'), fresh('miss-fallback'), fresh('fingerprint:model,tools'), fresh('chain-mismatch:3'),
    continued('resume', 14), continued('deliver', 0),
  ]
  for (const plan of plans) {
    const parsed = parseDecisionLine(describePlan(plan, 'xxxxa1b2c3d4'))
    assert.ok(parsed.ok, JSON.stringify(plan))
    assert.deepEqual([parsed.value.mode, parsed.value.reason, parsed.value.from, parsed.value.session], [plan.mode, plan.reason, plan.mode === 'fresh' ? undefined : plan.record.seen.length, 'a1b2c3d4'])
  }
})

test('a line that is not a decision is a parse error, never a skip', () => {
  for (const line of [
    'claude-bridge session: mode=fresh reason=no-record from=3 session=a1b2c3d4',
    'claude-bridge session: mode=resume reason=prefix session=a1b2c3d4',
    'claude-bridge session: mode=sideways reason=prefix from=1 session=a1b2c3d4',
    'claude-bridge session: mode=fresh reason=no-record session=short',
    'claude-bridge cli: id=a1b2c3d4',
  ]) {
    const parsed = parseDecisionLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'bridge-log')
  }
})

test('observer events parse, and anything else is a parse error', () => {
  assert.deepEqual(parseObserverLine('{"t":"observer-up"}').value, { t: 'observer-up' })
  assert.deepEqual(parseObserverLine('{"t":"log","level":"info","logger":"claude-bridge","text":"x"}').value, { t: 'log', level: 'info', logger: 'claude-bridge', text: 'x' })
  assert.deepEqual(parseObserverLine('{"t":"chunk","attempt":"a","kind":"text-delta"}').value, { t: 'chunk', attempt: 'a', kind: 'text-delta' })
  assert.deepEqual(parseObserverLine('{"t":"frame","frame":"end","attempt":"a","outcome":"committed"}').value, { t: 'frame', frame: 'end', attempt: 'a', outcome: 'committed' })
  assert.deepEqual(parseObserverLine('{"t":"frame","frame":"start","attempt":"a"}').value.outcome, undefined)
  for (const line of ['not json', '[]', '{}', '{"t":"mystery"}', '{"t":"log","level":"info"}', '{"t":"chunk","attempt":"a"}', '{"t":"frame","frame":"end"}']) {
    const parsed = parseObserverLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'observer')
  }
})

test('ACP messages parse into responses, failures, updates and requests, and anything else is a parse error', () => {
  const parse = value => parseAcpLine(JSON.stringify(value))
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }).value, { kind: 'response', id: 3, result: { stopReason: 'end_turn' } })
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 3, error: { code: -1, message: 'no' } }).value, { kind: 'failure', id: 3, message: 'no' })
  const update = body => parse({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: body } }).value.update
  assert.deepEqual(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }), { kind: 'message', text: 'hi' })
  assert.deepEqual(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } }), { kind: 'other', name: 'agent_message_chunk' })
  assert.deepEqual(update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'read' }), { kind: 'tool-call', id: 'c', title: 'read' })
  assert.deepEqual(update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' }), { kind: 'tool-update', id: 'c', status: 'completed' })
  assert.deepEqual(update({ sessionUpdate: 'usage_update' }), { kind: 'other', name: 'usage_update' })
  assert.deepEqual(parse({ jsonrpc: '2.0', method: 'other/note' }).value, { kind: 'update', update: { kind: 'other', name: 'other/note' } })
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { toolCall: { toolCallId: 'c' } } }).value, { kind: 'request', id: 'p1', method: 'session/request_permission', toolCallId: 'c' })
  for (const line of ['not json', '{"id":1}', '{"jsonrpc":"2.0","result":1}', '{"jsonrpc":"2.0","method":"session/update","params":{}}',
    '{"jsonrpc":"2.0","method":"session/update","params":{"update":{}}}', '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call"}}}',
    '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"c"}}}', '{"jsonrpc":"2.0","id":true,"method":"x"}']) {
    const parsed = parseAcpLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'acp')
  }
})

const MODEL_RESULT = {
  sessionId: 'abc',
  configOptions: [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: '["claude-bridge","claude-haiku-5-5"]',
    options: [{ group: 'claude-bridge', name: 'Claude', options: [{ value: '["claude-bridge","claude-fable-5-2"]', name: 'a' }, { value: '["claude-bridge","claude-haiku-5-5"]', name: 'b' }, { value: 'broken', name: 'c' }] }],
  }],
}

test('the model option of session/new gives the current model and what is offered', () => {
  assert.deepEqual(parseModelOptions(MODEL_RESULT).value, { provider: 'claude-bridge', model: 'claude-haiku-5-5', offered: ['claude-bridge/claude-fable-5-2', 'claude-bridge/claude-haiku-5-5'] })
  for (const result of [undefined, {}, { configOptions: [] }, { configOptions: [{ id: 'model', currentValue: 'x' }] }, { configOptions: [{ id: 'model', currentValue: '["one"]' }] }]) {
    const parsed = parseModelOptions(result)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.source, 'acp')
  }
  assert.deepEqual(parseModelOptions({ configOptions: [{ id: 'model', currentValue: '["p","m"]', options: 'none' }] }).value.offered, [])
})

const entry = body => JSON.stringify({ sessionId: 's', accountUuid: 'ACCOUNT-SECRET', organizationUuid: 'ORG-SECRET', ...body })
const textEntry = (type, text, extra = {}) => entry({ type, message: { role: type, content: text, model: type === 'assistant' ? MODEL : undefined }, ...extra })

test('a transcript keeps prompts, requests, models and tool ids, and nothing that names the account', () => {
  const lines = [
    entry({ type: 'summary', summary: 'ignored' }),
    textEntry('user', 'first prompt'),
    entry({ type: 'assistant', requestId: 'req_1', message: { role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'toolu_1', name: 'mcp__x__read', input: {} }] } }),
    entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, { type: 'text', text: 'second prompt' }] } }),
    entry({ type: 'assistant', requestId: 'req_2', message: { role: 'assistant', model: '<synthetic>', content: 'done' } }),
    '{"type":"user","message":{"content":"cut o',
  ]
  const parsed = parseTranscript('sess-1', lines.join('\n'))
  assert.ok(parsed.ok)
  const session = parsed.value
  assert.deepEqual([session.id, session.prompts, session.toolUses, session.toolResults, session.startsWithUser, session.truncatedTail],
    ['sess-1', ['first prompt', 'second prompt'], ['toolu_1'], ['toolu_1'], true, true])
  assert.deepEqual([...session.requests], [['req_1', MODEL], ['req_2', '<synthetic>']])
  assert.deepEqual([...session.models].toSorted(), ['<synthetic>', MODEL])
  assert.doesNotMatch(JSON.stringify([session, [...session.requests], [...session.models]]), /SECRET/)
})

test('a transcript that starts with an assistant entry says so, and a malformed entry is a parse error', () => {
  assert.equal(parseTranscript('s', [textEntry('assistant', 'x', { requestId: 'r' }), textEntry('user', 'y')].join('\n')).value.startsWithUser, false)
  for (const lines of [
    ['not json', textEntry('user', 'y')],
    [entry({ type: 'user' })],
    [entry({ type: 'assistant', message: { content: 'x' } })],
    [entry({ type: 'user', message: { content: [{ type: 'tool_result' }] } })],
    [entry({ type: 'assistant', requestId: 'r', message: { model: MODEL, content: [{ type: 'tool_use' }] } })],
  ]) {
    const parsed = parseTranscript('s', lines.join('\n'))
    assert.equal(parsed.ok, false, lines.join('|'))
    assert.equal(parsed.error.source, 'transcript')
  }
  assert.doesNotMatch(parseTranscript('s', ['not json', textEntry('user', 'y')].join('\n')).error.why, /SECRET/)
})

const decision = (mode, reason, from) => ({ mode, reason, from, session: 'deadbeef' })
const FRESH = decision('fresh', 'no-record', undefined)
const RESUME = decision('resume', 'prefix', 5)
const DELIVER = decision('deliver', 'prefix', 7)

const stepTrace = (index, patch) => ({
  index, stopReason: 'end_turn', reply: '', decisions: [], attempts: 1, textDeltas: 0, toolCalls: [], toolDone: [], toolOrder: [],
  deltasAtCancel: undefined, holdersAtCancel: undefined, holdersAfter: 0, ...patch,
})

const reading = (...ids) => ({ toolCalls: ids.map(id => ({ id, title: 'read' })), toolDone: ids.map(id => ({ id, status: 'completed' })) })

const userBlock = nonce => `<user>\n[ref ${nonce}] a prompt\n</user>`
const nonceOf = index => SCENARIO.steps[index - 1].nonce

const cliSession = (id, { nonces, replay = false, requests, toolUses = [], toolResults = toolUses, models = [MODEL], startsWithUser = true }) => ({
  id,
  prompts: replay
    ? [`<dsh_instructions>x</dsh_instructions>\n<conversation>\n${nonces.map(index => `${userBlock(nonceOf(index))}\n<assistant>\nI saw [ref ${nonceOf(index)}]\n</assistant>`).join('\n')}\n</conversation>`]
    : nonces.map(index => userBlock(nonceOf(index))),
  requests: new Map(requests.map(request => [request, MODEL])),
  models: new Set(models),
  toolUses,
  toolResults,
  startsWithUser,
  truncatedTail: false,
})

const goldenSteps = () => [
  stepTrace(1, { decisions: [FRESH] }),
  stepTrace(2, { decisions: [RESUME] }),
  stepTrace(3, { decisions: [RESUME], reply: `WORD ${WORD}` }),
  stepTrace(4, { attempts: 2, decisions: [RESUME, DELIVER], ...reading('t1'), toolOrder: ['call', 'done'], reply: `SEEN ${TOKEN_A}` }),
  stepTrace(5, { attempts: 2, decisions: [RESUME, DELIVER], ...reading('t2', 't3'), toolOrder: ['call', 'call', 'done', 'done'], reply: `BOTH ${TOKEN_A} ${TOKEN_B}` }),
  stepTrace(6, { stopReason: 'cancelled', decisions: [RESUME], textDeltas: 5, deltasAtCancel: 3, holdersAtCancel: 1 }),
  stepTrace(7, { decisions: [FRESH], reply: `WORD ${WORD}` }),
]

const golden = () => ({
  live: true,
  loaded: { provider: PROVIDER, model: MODEL, offered: [`${PROVIDER}/${MODEL}`] },
  steps: goldenSteps(),
  stoppedBecause: undefined,
  parseErrors: [],
  bridgeLogs: [],
  sessions: [
    cliSession('11111111-aaaa', { nonces: [1, 2, 3, 4, 5, 6], requests: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], toolUses: ['u1', 'u2', 'u3'] }),
    cliSession('22222222-bbbb', { nonces: [1, 2, 3, 4, 5, 6, 7], replay: true, requests: ['r9'] }),
  ],
})

const mutant = edit => {
  const trace = structuredClone(golden())
  edit(trace)
  return trace
}

const invariantsOf = trace => [...new Set(evaluate(SCENARIO, trace).map(item => item.invariant))].toSorted()

test('the golden trace has no finding and every check passes', () => {
  assert.deepEqual(evaluate(SCENARIO, golden()), [])
  assert.deepEqual(verdictsOf(SCENARIO, golden(), []).map(result => [result.id, result.verdict]), CHECK_IDS.map(id => [id, 'pass']))
  assert.deepEqual(expectedPerStep(golden().steps), [['fresh/no-record'], ['resume/prefix'], ['resume/prefix'], ['resume/prefix', 'deliver/prefix'], ['resume/prefix', 'deliver/prefix'], ['resume/prefix'], ['fresh/no-record']])
})

/** One mutant per invariant: each breaks the golden trace one way, and the invariant of that name, and no other, reports it. */
const MUTANTS = [
  ['the CLI forked on resume (SEEN of step 2 onward in a second session)', 'ONE_SESSION (live)', trace => {
    trace.sessions[0] = cliSession('11111111-aaaa', { nonces: [1], requests: ['r1'] })
    trace.sessions.splice(1, 0, cliSession('33333333-cccc', { nonces: [1, 2, 3, 4, 5, 6], requests: ['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], toolUses: ['u1', 'u2', 'u3'] }))
  }],
  ['a deliver became a resume', 'SEEN_MATCHES', trace => { trace.steps[3].decisions = [RESUME, RESUME] }],
  ['the call after the cancel resumed', 'SEEN_MATCHES', trace => { trace.steps[6].decisions = [RESUME] }],
  ['a prompt reached the CLI session twice', 'SEEN_MATCHES', trace => { trace.sessions[0].prompts.push(userBlock(nonceOf(3))) }],
  ['the history after the cancel lacks the interrupted prompt', 'SEEN_MATCHES', trace => {
    trace.sessions[1] = cliSession('22222222-bbbb', { nonces: [1, 2, 3, 4, 5, 7], replay: true, requests: ['r9'] })
  }],
  ['the CLI answered with no dsh attempt behind it', 'NO_STRAY_TURN', trace => { trace.sessions[0].requests.set('r99', MODEL) }],
  ['an assistant entry came first in a session', 'NO_STRAY_TURN', trace => { trace.sessions[0].startsWithUser = false }],
  ['a call fell back to a fresh query after output', 'NO_SEND_AFTER_OUTPUT_ON_FALLBACK', trace => { trace.steps[2].decisions = [decision('fresh', 'miss-fallback', undefined)] }],
  ['a CLI process was left running after a turn', 'ONE_HOLDER', trace => { trace.steps[2].holdersAfter = 1 }],
  ['two CLI processes held the session at the cancel', 'ONE_HOLDER', trace => { trace.steps[5].holdersAtCancel = 2 }],
  ['a tool result never reached dsh', 'NO_LOST_RESULT', trace => { trace.steps[3].toolDone = [] }],
  ['the CLI session has a tool_use without a tool_result', 'NO_LOST_RESULT', trace => { trace.sessions[0].toolResults = ['u1', 'u2'] }],
  ['the session after the cancel is the cancelled one', 'ABORT_STARTS_FRESH (live)', trace => {
    trace.sessions = [cliSession('11111111-aaaa', { nonces: [1, 2, 3, 4, 5, 6, 7], requests: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'], toolUses: ['u1', 'u2', 'u3'] })]
  }],
  ['a request ran on another model', 'MODEL_IS_HAIKU (live)', trace => { trace.sessions[0].models.add('claude-sonnet-4-6') }],
  ['the bridge was not the provider', 'LOADED (live)', trace => { trace.loaded = { provider: 'deepseek-official', model: MODEL, offered: [] } }],
  ['a turn ended in max_tokens', 'STEP_ENDS (live)', trace => { trace.steps[1].stopReason = 'max_tokens' }],
  ['a reply lost what the tool returned', 'REPLY_CARRIES_DATA (live)', trace => { trace.steps[3].reply = 'I could not read it' }],
  ['the cancel was answered with another stop reason', 'ABORT_REACHES_CLI (live)', trace => { trace.steps[5].stopReason = 'refusal' }],
  ['dsh sent a line the parsers do not know', 'BOUNDARY (live)', trace => { trace.parseErrors = [{ source: 'observer', why: 'not an observer event' }] }],
  ['the bridge logged a warning', 'BRIDGE_LOG (live)', trace => { trace.bridgeLogs = ['claude-bridge: a warning'] }],
  ['more requests than the cap', 'WITHIN_BUDGET (live)', trace => { trace.steps[0].attempts = REQUEST_CAP + 1 }],
]

for (const [what, invariant, edit] of MUTANTS) {
  test(`the invariants have teeth: ${what} is reported as ${invariant}`, () => {
    const trace = mutant(edit)
    const names = invariantsOf(trace)
    assert.ok(names.includes(invariant), `${invariant} not in ${names.join(', ')}`)
    assert.equal(verdictsOf(SCENARIO, trace, evaluate(SCENARIO, trace)).some(result => result.verdict === 'fail' || result.verdict === 'inconclusive'), true)
  })
}

test('each fail mutant that breaks one rule is reported by that invariant alone', () => {
  const alone = ['a deliver became a resume', 'the call after the cancel resumed', 'a prompt reached the CLI session twice', 'a CLI process was left running after a turn',
    'a tool result never reached dsh', 'the CLI session has a tool_use without a tool_result', 'a request ran on another model', 'a turn ended in max_tokens']
  for (const [what, invariant, edit] of MUTANTS.filter(([what]) => alone.includes(what))) {
    assert.deepEqual(invariantsOf(mutant(edit)), [invariant], what)
  }
})

test('an invariant without "(live)" in its name is one of session.qnt', () => {
  const names = new Set(MUTANTS.flatMap(([, , edit]) => evaluate(SCENARIO, mutant(edit)).map(item => item.invariant)))
  for (const name of [...names].filter(candidate => !candidate.endsWith('(live)'))) assert.match(QUINT, new RegExp(`^ {2}val ${name}\\b`, 'm'), name)
})

test('a model that did not do what a step needs leaves the check inconclusive, never passed or failed', () => {
  const sequential = mutant(trace => {
    trace.steps[4] = stepTrace(5, { attempts: 3, decisions: [RESUME, DELIVER, DELIVER], ...reading('t2', 't3'), toolOrder: ['call', 'done', 'call', 'done'], reply: `BOTH ${TOKEN_A} ${TOKEN_B}` })
    trace.sessions[0].requests.set('r10', MODEL)
  })
  const found = evaluate(SCENARIO, sequential)
  assert.deepEqual(found.map(item => [item.invariant, item.verdict]), [['PARALLEL_ROUND (live)', 'inconclusive']])
  assert.deepEqual(verdictsOf(SCENARIO, sequential, found).map(result => [result.id, result.verdict]),
    [['load', 'pass'], ['continuity', 'pass'], ['tool-round', 'pass'], ['parallel-tools', 'inconclusive'], ['cancel', 'pass'], ['ambient', 'pass']])
  const finished = mutant(trace => { trace.steps[5].stopReason = 'end_turn'; trace.steps[5].deltasAtCancel = undefined })
  assert.ok(evaluate(SCENARIO, finished).some(item => item.invariant === 'ABORT_REACHES_CLI (live)' && item.verdict === 'inconclusive'))
  const noTool = mutant(trace => { trace.steps[3] = stepTrace(4, { decisions: [RESUME], reply: `SEEN ${TOKEN_A}` }) })
  assert.ok(evaluate(SCENARIO, noTool).some(item => item.invariant === 'TOOLS_CALLED (live)' && item.verdict === 'inconclusive'))
  const other = mutant(trace => { trace.steps[3].toolCalls = [{ id: 't1', title: 'bash' }] })
  assert.ok(evaluate(SCENARIO, other).some(item => item.invariant === 'TOOLS_CALLED (live)'))
  const noChild = mutant(trace => { trace.steps[5].holdersAtCancel = 0 })
  assert.ok(evaluate(SCENARIO, noChild).some(item => item.invariant === 'ONE_HOLDER' && item.verdict === 'inconclusive'))
})

test('a check that did not get to run is inconclusive and says why; a failure outranks it', () => {
  const stopped = mutant(trace => { trace.steps = trace.steps.slice(0, 3); trace.stoppedBecause = 'step 4: boom'; trace.sessions = [cliSession('11111111-aaaa', { nonces: [1, 2, 3], requests: ['r1', 'r2', 'r3'] })] })
  const results = verdictsOf(SCENARIO, stopped, evaluate(SCENARIO, stopped))
  assert.deepEqual(results.map(result => [result.id, result.verdict]),
    [['load', 'pass'], ['continuity', 'pass'], ['tool-round', 'inconclusive'], ['parallel-tools', 'inconclusive'], ['cancel', 'inconclusive'], ['ambient', 'pass']])
  assert.deepEqual(results.find(result => result.id === 'cancel').reasons, ['not reached: step 4: boom'])
  const unloaded = mutant(trace => { trace.loaded = undefined; trace.steps = []; trace.sessions = [] })
  assert.equal(verdictsOf(SCENARIO, unloaded, evaluate(SCENARIO, unloaded)).find(result => result.id === 'load').verdict, 'fail')
  const wrong = mutant(trace => { trace.steps[1].decisions = [FRESH]; trace.steps[5].stopReason = 'end_turn' })
  assert.equal(verdictsOf(SCENARIO, wrong, evaluate(SCENARIO, wrong)).find(result => result.id === 'continuity').verdict, 'fail')
})

test('without CLI evidence (the driver check) the session invariants say nothing and the bridge is not required to be loaded', () => {
  const driver = mutant(trace => { trace.live = false; trace.sessions = undefined; trace.loaded = { provider: 'livecompat-stub', model: 'stub-1', offered: [] }; trace.steps[3].reply = '' })
  assert.deepEqual(evaluate(SCENARIO, driver), [])
})

const OBS = event => ({ src: 'obs', event })
const ACP = message => ({ src: 'acp', message })
const LOG = (text, level = 'info', logger = 'claude-bridge') => OBS({ t: 'log', level, logger, text })
const UPDATE = update => ACP({ kind: 'update', update })

test('a stretch of the event log becomes a slice: decisions, attempts, deltas, tool lifecycle, reply and every kind of problem', () => {
  const slice = sliceOf([
    LOG('claude-bridge session: mode=resume reason=prefix from=5 session=deadbeef'),
    OBS({ t: 'frame', frame: 'start', attempt: 'a1', outcome: undefined }),
    OBS({ t: 'chunk', attempt: 'a1', kind: 'reasoning-delta' }),
    OBS({ t: 'chunk', attempt: 'a1', kind: 'text-delta' }),
    UPDATE({ kind: 'tool-call', id: 'c1', title: 'read' }),
    UPDATE({ kind: 'tool-update', id: 'c1', status: 'in_progress' }),
    UPDATE({ kind: 'tool-update', id: 'c1', status: 'completed' }),
    UPDATE({ kind: 'message', text: 'ab' }),
    UPDATE({ kind: 'message', text: 'cd' }),
    ACP({ kind: 'response', id: 1, result: {} }),
    LOG('claude-bridge: surprising'),
    LOG('claude-bridge failed', 'error'),
    LOG('a dsh warning', 'warn', 'acp'),
    LOG('a dsh note', 'info', 'acp'),
    { src: 'error', error: { source: 'observer', why: 'junk' } },
    OBS({ t: 'observer-up' }),
  ])
  assert.deepEqual(slice.decisions.map(item => [item.mode, item.from]), [['resume', 5]])
  assert.deepEqual([slice.attempts, slice.textDeltas, slice.reply], [1, 1, 'abcd'])
  assert.deepEqual(slice.toolCalls, [{ id: 'c1', title: 'read' }])
  assert.deepEqual(slice.toolDone, [{ id: 'c1', status: 'completed' }])
  assert.deepEqual(slice.toolOrder, ['call', 'done'])
  assert.deepEqual(slice.bridgeLogs, ['claude-bridge failed'])
  assert.deepEqual(slice.otherLogs, ['acp: a dsh warning'])
  assert.deepEqual(slice.parseErrors.map(error => error.source), ['bridge-log', 'observer'])
})

const withTemp = async body => {
  const dir = mkdtempSync(join(tmpdir(), 'live-compat-test-'))
  try {
    return await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const fakeSandbox = (dir, flaw) => {
  const work = join(dir, 'work')
  mkdirSync(work)
  const dshBin = join(dir, 'dsh')
  writeFileSync(dshBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_DSH}" "$@"\n`)
  chmodSync(dshBin, 0o755)
  const env = { ...process.env }
  if (flaw === undefined) delete env.FAKE_DSH_FLAW
  else env.FAKE_DSH_FLAW = flaw
  return { root: dir, work, dshRoot: join(dir, 'dsh-root'), dshBin, env, patch: join(dir, 'patch.yml') }
}

/** The driver and the player, against a fake dsh that makes the rule's decisions: the whole path but the real dsh and the real CLI. */
const playFake = async (flaw, cap = REQUEST_CAP) => {
  const dir = mkdtempSync(join(tmpdir(), 'live-compat-test-'))
  const dsh = startDsh(fakeSandbox(dir, flaw), () => {}, false)
  try {
    await dsh.start()
    const model = await dsh.newSession(dir)
    const played = await play(dsh, SCENARIO, cap)
    const all = sliceOf(dsh.seen)
    const trace = { live: false, loaded: model, steps: played.steps, stoppedBecause: played.stoppedBecause, parseErrors: all.parseErrors, bridgeLogs: all.bridgeLogs, sessions: undefined }
    return { trace, findings: evaluate(SCENARIO, trace), stopped: await dsh.stop(), seen: dsh.seen }
  } finally {
    await dsh.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the driver plays the scenario through a fake dsh and the invariants find nothing', async () => {
  const { trace, findings, stopped, seen } = await playFake(undefined)
  assert.deepEqual(findings, [])
  assert.equal(trace.stoppedBecause, undefined)
  assert.deepEqual(trace.steps.map(step => step.stopReason), ['end_turn', 'end_turn', 'end_turn', 'end_turn', 'end_turn', 'cancelled', 'end_turn'])
  assert.deepEqual(trace.steps.map(step => step.attempts), [1, 1, 1, 2, 2, 1, 1])
  assert.deepEqual(trace.steps[4].toolOrder, ['call', 'call', 'done', 'done'])
  assert.ok(trace.steps[5].deltasAtCancel >= 3)
  assert.equal(trace.steps[5].holdersAtCancel, undefined)
  assert.deepEqual(verdictsOf(SCENARIO, trace, findings).map(result => result.verdict), CHECK_IDS.map(() => 'pass'))
  assert.equal(stopped.exitCode, 0)
  assert.ok(seen.some(item => item.src === 'acp' && item.message.kind === 'request'))
})

test('the driver sees a fake dsh that resumes after a cancel, and the invariants say so', async () => {
  const { findings } = await playFake('resume-after-cancel')
  assert.deepEqual(findings.map(item => [item.invariant, item.step, item.expected, item.observed]), [['SEEN_MATCHES', 7, 'fresh/no-record', 'resume/prefix']])
})

test('the driver leaves a cancel that never took effect inconclusive', async () => {
  const { findings } = await playFake('no-cancel')
  assert.ok(findings.some(item => item.invariant === 'ABORT_REACHES_CLI (live)' && item.verdict === 'inconclusive'))
  assert.equal(findings.some(item => item.verdict === 'fail'), false)
})

test('a line from fd 3 that is no event is a parse error, never skipped', async () => {
  const { findings } = await playFake('garbage')
  assert.ok(findings.some(item => item.invariant === 'BOUNDARY (live)'))
})

test('the player stops before a step that would take the run past the cap', async () => {
  const { trace } = await playFake(undefined, 5)
  assert.equal(trace.steps.length, 4)
  assert.match(trace.stoppedBecause, /^budget: step 5 needs 2 more requests and 5 of 5 are used$/)
})

test('a dsh that dies mid-run ends the run with the reason, not a hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-compat-test-'))
  const sandbox = fakeSandbox(dir)
  writeFileSync(sandbox.dshBin, '#!/bin/sh\nexit 3\n')
  const dsh = startDsh(sandbox, () => {}, false)
  try {
    await assert.rejects(dsh.start(), /deadline|exited/)
  } finally {
    await dsh.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

const RESULT = {
  dsh: '0.2.2-rc.5', dshLlm: '0.2.2-rc.5', cordis: '4.1.0', bridgeVersion: '0.2.0', bridgeCommit: 'a'.repeat(40), sdk: '0.3.336', cli: '2.1.0',
  node: '25.5.0', model: MODEL, date: '2026-12-10', requests: 9, status: 'pass', checks: Object.fromEntries(CHECK_IDS.map(id => [id, 'pass'])),
}
const RECORD = { schema: 1, results: [RESULT] }

test('a record parses, is written back the same, and every malformed field is named', () => {
  assert.deepEqual(parseRecord(formatRecord(RECORD)), { record: RECORD, problems: [] })
  assert.deepEqual(parseRecord('{"schema":1,"results":[]}').problems, [])
  const problems = text => parseRecord(JSON.stringify(text)).problems
  assert.deepEqual(problems({ schema: 2, results: [] }), ['the record is not {"schema": 1, "results": [...]}'])
  assert.deepEqual(problems({ schema: 1, results: [], extra: 1 }), ['the record is not {"schema": 1, "results": [...]}'])
  assert.deepEqual(parseRecord('nope').problems, ['the record is not JSON'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, dsh: '', bridgeCommit: 'abc', date: 'today', requests: -1, status: 'ok' }] }),
    ['results[0].dsh is not a non-empty string', 'results[0].bridgeCommit is not a 40-character commit', 'results[0].date is not a YYYY-MM-DD date', 'results[0].requests is not a count', 'results[0].status is not pass, fail or inconclusive'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { load: 'pass' } }] }), ['results[0].checks does not hold exactly load, continuity, tool-round, parallel-tools, cancel, ambient'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { ...RESULT.checks, cancel: 'maybe' } }] }), ['results[0].checks.cancel is not pass, fail or inconclusive'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { ...RESULT.checks, cancel: 'inconclusive' } }] }), ['results[0] has status pass with a check that did not pass'])
  assert.deepEqual(problems({ schema: 1, results: [RESULT, RESULT] }), ['dsh 0.2.2-rc.5 has more than one result'])
  assert.deepEqual(problems({ schema: 1, results: [7] }), ['results[0] is not an object'])
})

const RUN = {
  mode: 'live', model: MODEL, date: '2026-12-10', planned: 9, attempts: 9, transcriptRequests: 9, findings: [], decisionLines: ['claude-bridge session: mode=fresh reason=no-record session=deadbeef'], notes: ['a note | with a pipe'],
  facts: { dsh: '0.2.2-rc.5', dshLlm: '0.2.2-rc.5', cordis: '4.1.0', bridgeVersion: '0.2.0', bridgeCommit: 'a'.repeat(40), bridgeDirty: false, sdk: '0.3.336', cli: '2.1.0', node: '25.5.0' },
  checks: CHECK_IDS.map(id => ({ id, verdict: 'pass', reasons: [] })),
  steps: [{ index: 1, kind: 'send', check: 'continuity', expected: ['fresh/no-record'], observed: ['fresh/no-record'], stopReason: 'end_turn', attempts: 1, cliSession: '11111111' }],
}

test('only an all-pass live run on a clean tree becomes a record entry, merged by dsh version in version order', () => {
  assert.deepEqual(toRecordResult(RUN), { ...RESULT, cli: '2.1.0' })
  assert.throws(() => toRecordResult({ ...RUN, mode: 'driver-check' }), /only a live run can be recorded/)
  assert.throws(() => toRecordResult({ ...RUN, facts: { ...RUN.facts, bridgeDirty: true } }), /tracked files differ/)
  const earlier = { ...RESULT, dsh: '0.2.1-rc.2' }
  const later = { ...RESULT, dsh: '0.2.10' }
  const merged = mergeResult(mergeResult(mergeResult(RECORD, later), earlier), { ...RESULT, requests: 8 })
  assert.deepEqual(merged.results.map(result => [result.dsh, result.requests]), [['0.2.1-rc.2', 9], ['0.2.2-rc.5', 8], ['0.2.10', 9]])
})

test('the record file is replaced atomically and only when both the file and the entry are valid', () => withTemp(dir => {
  const path = join(dir, 'live-compat.json')
  writeFileSync(path, formatRecord({ schema: 1, results: [] }))
  updateRecordFile(path, RESULT)
  assert.deepEqual(parseRecord(readFileSync(path, 'utf8')).record, RECORD)
  assert.deepEqual(readdirSync(dir), ['live-compat.json'])
  writeFileSync(path, 'broken')
  assert.throws(() => updateRecordFile(path, RESULT), /is not a valid record/)
  assert.equal(readFileSync(path, 'utf8'), 'broken')
}))

test('the statuses, the report and the summary say what ran', () => {
  const verdict = (...verdicts) => verdicts.map((value, index) => ({ id: CHECK_IDS[index], verdict: value, reasons: [] }))
  assert.equal(statusOf(verdict('pass', 'pass')), 'pass')
  assert.equal(statusOf(verdict('pass', 'inconclusive')), 'inconclusive')
  assert.equal(statusOf(verdict('inconclusive', 'fail')), 'fail')
  const markdown = renderMarkdown(RUN)
  assert.match(markdown, /# live-compat: dsh 0\.2\.2-rc\.5 \(live\)/)
  assert.match(markdown, /requests: planned 9, dsh attempts 9, CLI transcript 9/)
  assert.match(markdown, /\| 1 \| send \| continuity \| fresh\/no-record \| fresh\/no-record \| end_turn \| 1 \| 11111111 \|/)
  assert.match(markdown, /a note \| with a pipe/)
  assert.match(renderMarkdown({ ...RUN, facts: { ...RUN.facts, bridgeDirty: true }, decisionLines: [], notes: [], transcriptRequests: undefined }), /tracked files modified[\s\S]*CLI transcript not read[\s\S]*\nnone\n/)
  assert.match(renderSummary([RUN, { ...RUN, checks: verdict('fail') }]), /\| 0\.2\.2-rc\.5 \| live \| PASS \| 9 \|[\s\S]*\| FAIL \| 9 \| FAIL \| NONE \|/)
})

const CLAIM_MODELS = { [MODEL]: MODEL_NAME }
const CLAIMS = {
  record: RECORD, readme: '# Title\n\nNothing about tests.\n', docs: { 'docs/how-it-works.md': 'The bridge was tested against `@deepseek-ai/dsh-llm` 0.2.1-rc.2.' },
  peers: { '@deepseek-ai/cordis': '*', '@deepseek-ai/dsh-llm': '*' }, pinnedDshLlm: '0.2.1-rc.2', modelNames: CLAIM_MODELS,
  range: { satisfies: (version, range) => semver.satisfies(version, range, { includePrerelease: true }), branches: range => new Range(range).set.map(set => set.map(comparator => comparator.value).join(' ')) },
}
const { Range } = semver

const claims = (change = {}) => claimsProblems({ ...CLAIMS, ...change })
const readmeWith = line => `# Title\n\n${line}\n`

test('the claims guard accepts a README that claims nothing, wildcard peers, and a line the record backs', () => {
  assert.deepEqual(claims(), [])
  assert.deepEqual(claims({ record: { schema: 1, results: [] } }), [])
  assert.deepEqual(claims({ readme: readmeWith(`Tested with dsh 0.2.2-rc.5 on ${MODEL_NAME} (commit ${'a'.repeat(7)}).`) }), [])
  assert.deepEqual(claims({ readme: readmeWith(`Tested with dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4 on ${MODEL_NAME} (commit ${'a'.repeat(40)}).`), record: { schema: 1, results: ['0.2.1-rc.2', '0.2.2-rc.5', '0.2.3-alpha.4'].map(dsh => ({ ...RESULT, dsh })) } }), [])
})

test('the claims guard reports a README that claims more than the record shows', () => {
  const line = (versions, model = MODEL_NAME, commit = 'a'.repeat(7)) => readmeWith(`Tested with dsh ${versions} on ${model} (commit ${commit}).`)
  assert.deepEqual(claims({ readme: line('0.2.3-alpha.4') }), ['README says dsh 0.2.3-alpha.4 was tested; the record has no result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5 and 0.2.1-rc.2') }), ['README says dsh 0.2.1-rc.2 was tested; the record has no result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5'), record: { schema: 1, results: [{ ...RESULT, status: 'inconclusive', checks: { ...RESULT.checks, cancel: 'inconclusive' } }] } }), ['README says dsh 0.2.2-rc.5 was tested; the record has a inconclusive result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5', 'Claude Opus 5.5') }), [`README says dsh 0.2.2-rc.5 was tested on Claude Opus 5.5; the record says ${MODEL_NAME}`])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5', MODEL_NAME, 'b'.repeat(7)) }), ['README names commit bbbbbbb for dsh 0.2.2-rc.5; the record says aaaaaaa'])
  assert.deepEqual(claims({ readme: `${line('0.2.2-rc.5')}\n${line('0.2.2-rc.5')}` }), ['README has more than one "Tested with" line'])
  assert.equal(claims({ readme: readmeWith('Tested against every dsh since 0.1.') }).length, 1)
  assert.match(claims({ readme: readmeWith('We tested on a few versions of dsh.') })[0], /in a form this guard cannot check/)
})

test('the claims guard reports a docs sentence and peer ranges the record does not back', () => {
  const sentence = version => ({ 'docs/how-it-works.md': `The bridge was tested against \`@deepseek-ai/dsh-llm\` ${version}. More.` })
  assert.deepEqual(claims({ docs: sentence('0.2.2-rc.5') }), [])
  assert.deepEqual(claims({ docs: sentence('0.9.0') }), ['docs/how-it-works.md says the bridge was tested against dsh-llm 0.9.0; the record and the pin say 0.2.1-rc.2, 0.2.2-rc.5'])
  const peers = range => ({ '@deepseek-ai/cordis': '*', '@deepseek-ai/dsh-llm': range })
  assert.deepEqual(claims({ peers: peers('>=0.2.2-rc.5') }), [])
  assert.deepEqual(claims({ peers: peers('0.2.2-rc.5 || ^0.3.0') }), ['the @deepseek-ai/dsh-llm range "0.2.2-rc.5 || ^0.3.0" has the alternative ">=0.3.0 <0.4.0-0", which no passing result in the record satisfies'])
  const failing = { schema: 1, results: [RESULT, { ...RESULT, dsh: '0.2.3-alpha.4', dshLlm: '0.2.3-alpha.4', status: 'fail', checks: { ...RESULT.checks, cancel: 'fail' } }] }
  assert.deepEqual(claims({ record: failing, peers: peers('>=0.2.2-rc.5') }), ['the @deepseek-ai/dsh-llm range ">=0.2.2-rc.5" admits 0.2.3-alpha.4, which failed in the record (dsh 0.2.3-alpha.4)'])
  assert.deepEqual(claims({ peers: { '@deepseek-ai/cordis': '*' } }), ['package.json has no peer dependency on @deepseek-ai/dsh-llm'])
})

test('the committed README, docs, peers and record agree', () => {
  const record = parseRecord(readFileSync(join(ROOT, 'docs', 'live-compat.json'), 'utf8'))
  assert.deepEqual(record.problems, [])
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const docs = Object.fromEntries(['how-it-works.md', 'troubleshooting.md'].map(file => [`docs/${file}`, readFileSync(join(ROOT, 'docs', file), 'utf8')]))
  assert.deepEqual(claims({ record: record.record, readme: readFileSync(join(ROOT, 'README.md'), 'utf8'), docs, peers: pkg.peerDependencies, pinnedDshLlm: pkg.devDependencies['@deepseek-ai/dsh-llm'] }), [])
  assert.ok(Object.keys(docs).every(name => /was tested against/.test(docs[name])), 'a docs page no longer states what it was tested against, so the guard holds nothing')
})

test('options parse, defaults hold, and anything unknown or contradictory is refused with the usage', () => {
  const now = new Date('2026-12-10T12:34:56Z')
  const parsed = parseArgs([], {}, now)
  assert.deepEqual(parsed.versions, DEFAULT_VERSIONS)
  assert.match(parsed.resultsDir, /dsh-bridge-live-compat-results-20261210T123456$/)
  assert.deepEqual([parsed.driverCheck, parsed.writeRecord, parsed.keepTranscripts], [false, false, false])
  assert.deepEqual(parseArgs([], { BRIDGE_LIVE_COMPAT_VERSIONS: '0.2.2-rc.5, 0.2.3' }, now).versions, ['0.2.2-rc.5', '0.2.3'])
  assert.deepEqual(parseArgs(['--versions', '0.3.0', '--results-dir', '/x', '--driver-check', '--keep-transcripts'], { BRIDGE_LIVE_COMPAT_VERSIONS: '9.9.9' }, now),
    { versions: ['0.3.0'], resultsDir: '/x', driverCheck: true, writeRecord: false, keepTranscripts: true })
  for (const args of [['--versions'], ['--results-dir', '--driver-check'], ['--nope'], ['--driver-check', '--write-record'], ['--versions', 'latest']]) {
    assert.match(parseArgs(args, {}, now), /usage: BRIDGE_LIVE_COMPAT=1 npm run test:live-compat/, args.join(' '))
  }
})

test('the exit code is 0 for all pass, 3 for inconclusive, 1 for a failure or a broken run', () => {
  const run = verdict => ({ ...RUN, checks: CHECK_IDS.map(id => ({ id, verdict: id === 'cancel' ? verdict : 'pass', reasons: [] })) })
  assert.equal(exitCodeOf([run('pass')], false), 0)
  assert.equal(exitCodeOf([run('pass'), run('inconclusive')], false), 3)
  assert.equal(exitCodeOf([run('inconclusive'), run('fail')], false), 1)
  assert.equal(exitCodeOf([run('pass')], true), 1)
})

test('encoding a working directory, finding its transcripts and removing only those', () => withTemp(dir => {
  assert.equal(encodeCwd('/private/tmp/x_y.z/work'), '-private-tmp-x-y-z-work')
  const projects = join(dir, 'projects')
  const work = join(dir, `${RUN_PREFIX}AbC123`, 'v1', 'work')
  const own = join(projects, encodeCwd(work))
  const other = join(projects, '-Users-someone-project')
  for (const path of [own, other]) mkdirSync(path, { recursive: true })
  assert.equal(ownTranscriptDir(projects, work), own)
  assert.equal(ownTranscriptDir(join(dir, 'missing'), work), undefined)
  assert.equal(ownTranscriptDir(projects, join(dir, 'not-ours', 'v1', 'work')), undefined)
  const renamed = join(projects, `-other-spelling${encodeCwd(work.split('/').slice(-3).join('/'))}`)
  rmSync(own, { recursive: true })
  mkdirSync(renamed)
  assert.equal(ownTranscriptDir(projects, work), renamed)
  mkdirSync(join(projects, `-yet-another${encodeCwd(work.split('/').slice(-3).join('/'))}`))
  assert.equal(ownTranscriptDir(projects, work), undefined)
  rmSync(join(projects, `-yet-another${encodeCwd(work.split('/').slice(-3).join('/'))}`), { recursive: true })
  assert.equal(removeOwnTranscripts(projects, work), true)
  assert.equal(existsSync(renamed), false)
  assert.equal(existsSync(other), true)
  assert.equal(removeOwnTranscripts(projects, work), false)
}))

test('the sandbox refuses an environment that would reach outside it or leave the login', () => {
  const root = '/tmp/sb'
  const env = { HOME: process.env.HOME, DSH_HOME: `${root}/home`, DSH_AGENTS_HOME: `${root}/agents`, XDG_CONFIG_HOME: `${root}/xdg` }
  const sandbox = { root, work: `${root}/work`, dshRoot: `${root}/dsh`, dshBin: `${root}/dsh/bin`, patch: `${root}/p.yml`, env }
  assertIsolated(sandbox)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, DSH_HOME: '/Users/someone/.dsh' } }), /DSH_HOME is not inside the sandbox/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, XDG_CONFIG_HOME: `${root}-evil/xdg` } }), /XDG_CONFIG_HOME is not inside/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, DSH_AGENTS_HOME: undefined } }), /DSH_AGENTS_HOME is not inside the sandbox: unset/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, HOME: '/elsewhere' } }), /HOME differs/)
})

test('the facts name the dsh, dsh-llm, cordis, SDK and CLI versions the sandbox holds, and the bridge commit', () => withTemp(dir => {
  const write = (path, fields) => {
    mkdirSync(join(dir, ...path.slice(0, -1)), { recursive: true })
    writeFileSync(join(dir, ...path), JSON.stringify(fields))
  }
  write(['dsh', 'node_modules', '@deepseek-ai', 'dsh-llm', 'package.json'], { version: '1.2.3-rc.4' })
  write(['dsh', 'node_modules', '@deepseek-ai', 'cordis', 'package.json'], { version: '4.5.6' })
  const sandbox = { root: dir, work: join(dir, 'work'), dshRoot: join(dir, 'dsh'), dshBin: 'dsh', patch: 'p.yml', env: { DSH_HOME: join(dir, 'home') } }
  const facts = factsOf(ROOT, sandbox, '1.2.3-rc.4', false)
  assert.deepEqual([facts.dsh, facts.dshLlm, facts.cordis, facts.sdk, facts.cli, facts.node], ['1.2.3-rc.4', '1.2.3-rc.4', '4.5.6', 'n/a', 'n/a', process.versions.node])
  assert.match(facts.bridgeCommit, /^[0-9a-f]{40}$/)
  assert.equal(facts.bridgeVersion, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
  assert.equal(typeof facts.bridgeDirty, 'boolean')
  assert.throws(() => factsOf(ROOT, sandbox, '1.2.3-rc.4', true), /its Agent SDK was not found beside it/)
  write(['home', 'profiles', 'acp', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'], { version: '0.3.336', claudeCodeVersion: '2.1.336' })
  assert.deepEqual([factsOf(ROOT, sandbox, '1.2.3-rc.4', true).sdk, factsOf(ROOT, sandbox, '1.2.3-rc.4', true).cli], ['0.3.336', '2.1.336'])
}))

test('ps output becomes a process table, and descendants are found through any depth', () => {
  const rows = parsePs('  1     0 /sbin/launchd\n 10     1 /usr/bin/node\n 11    10 /x/claude\n 12    11 /bin/sh\n 20     1 /x/claude\nnot a row\n')
  assert.deepEqual(rows.map(row => [row.pid, row.ppid, row.comm]), [[1, 0, 'launchd'], [10, 1, 'node'], [11, 10, 'claude'], [12, 11, 'sh'], [20, 1, 'claude']])
  assert.deepEqual(descendantsOf(rows, 10).map(row => row.pid), [11, 12])
  assert.deepEqual(descendantsOf(rows, 99), [])
})

test('a run directory whose owner is dead is swept with its transcripts and its process group; a live one is left alone', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  try {
    const projects = join(dir, 'claude', 'projects')
    const survivor = spawnSync(process.execPath, ['-e', ''])
    assert.equal(survivor.status, 0)
    const stale = join(dir, `${RUN_PREFIX}dead01`)
    const live = join(dir, `${RUN_PREFIX}live01`)
    const results = join(dir, 'dsh-bridge-live-compat-results-1')
    for (const path of [stale, live, results]) mkdirSync(join(path, 'v1', 'work'), { recursive: true })
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [], works: [join(stale, 'v1', 'work')] }))
    writeFileSync(join(live, 'owner.json'), JSON.stringify({ pid: process.pid, groups: [], works: [] }))
    mkdirSync(join(projects, encodeCwd(join(stale, 'v1', 'work'))), { recursive: true })
    assert.deepEqual(await sweepStale(dir), [stale])
    assert.deepEqual([existsSync(stale), existsSync(live), existsSync(results)], [false, true, true])
    assert.deepEqual(readdirSync(projects), [])
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
}))

test('the lock is taken once, refused while its holder lives, and taken over from a dead one', () => withTemp(dir => {
  const release = acquireLock(dir)
  assert.throws(() => acquireLock(dir), /another live-compat run is in progress \(pid \d+\)/)
  release()
  assert.equal(existsSync(join(dir, 'dsh-bridge-live-compat.lock')), false)
  const dead = spawnSync(process.execPath, ['-e', ''])
  writeFileSync(join(dir, 'dsh-bridge-live-compat.lock'), String(dead.pid))
  acquireLock(dir)()
}))

test('a process group is ended, and ending one that is gone is not an error', async () => {
  const child = (await import('node:child_process')).spawn('/bin/sh', ['-c', 'sleep 30 & sleep 30'], { detached: true, stdio: 'ignore' })
  const gone = new Promise(resolve => child.once('exit', resolve))
  await killGroup(child.pid)
  await gone
  await killGroup(child.pid)
})

const runEntry = (value, ...args) => {
  const env = { PATH: process.env.PATH }
  if (value !== undefined) env.BRIDGE_LIVE_COMPAT = value
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 5_000 })
}

test('the entry script refuses with exit 2 and says how to opt in unless BRIDGE_LIVE_COMPAT is exactly 1', () => {
  for (const value of [undefined, '', '0', 'true', 'yes', '11', ' 1']) {
    const run = runEntry(value, '--driver-check')
    assert.equal(run.status, 2, JSON.stringify(value))
    assert.equal(run.stdout, '', JSON.stringify(value))
    assert.match(run.stderr, /live-compat refused/)
    assert.match(run.stderr, /BRIDGE_LIVE_COMPAT=1 npm run test:live-compat/)
  }
})

test('the entry script imports nothing before its guard has run, and then only the main module', () => {
  const source = readFileSync(SCRIPT, 'utf8')
  assert.deepEqual(staticImportsOf(source), [])
  const guard = source.indexOf('const refusal = refusalReason()')
  assert.ok(guard > 0)
  const dynamicImports = dynamicImportsOf(source)
  assert.deepEqual(dynamicImports.map(item => item.specifier), ['./live-compat/main.ts'])
  for (const { start, inRun } of dynamicImports) assert.ok(inRun && start < guard)
})

test('no other npm script and no CI step runs the live compatibility test, and nothing in npm test imports the account-reaching modules', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts['test:live-compat'], 'node scripts/live-compat.mjs')
  for (const [name, command] of Object.entries(scripts)) {
    if (name !== 'test:live-compat' && name !== 'check') assert.doesNotMatch(command, /live-compat/, name)
  }
  assert.match(scripts.check, /^tsc -p tsconfig\.json --noEmit && tsc -p scripts\/live-compat\/tsconfig\.json$/)
  const workflows = join(ROOT, '.github', 'workflows')
  for (const file of readdirSync(workflows)) assert.doesNotMatch(readFileSync(join(workflows, file), 'utf8'), /live-compat|BRIDGE_LIVE_COMPAT/i, file)
})
