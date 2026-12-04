/**
 * The parking and delivery contract, tested without a CLI.
 *
 * Every case here is one of the two orders the harness and the child can arrive
 * in. They are not hypothetical orderings: the harness answers as soon as it
 * has an answer, and the child dispatches its calls one at a time, so both
 * orders happen on ordinary turns.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeSession, SessionStore } from '../src/session.ts'

const TEST_TIMEOUT_MS = 3000
/** close() abandons a silent interrupt after 5s; this is the most it may take. */
const CLOSE_BUDGET_MS = 10_000
const test = (name, body, timeout = TEST_TIMEOUT_MS) => nodeTest(name, { timeout }, body)

/**
 * Fail instead of hanging when an await that should settle does not.
 *
 * The timer is deliberately not unref'd. The bridge's own teardown timer is, and
 * Node 22's runner lets a file's process exit while a test awaits nothing but
 * unref'd timers, which cancels that test and every one after it.
 */
const within = (promise, ms = 1000) => {
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms)
  })
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer))
}

const RESULT = text => ({ content: [{ type: 'text', text }] })

test('a result that arrives before its handler is held, not dropped', async () => {
  const session = new BridgeSession()
  session.expect(['toolu_1'])

  // The harness answered before the child got round to asking.
  assert.equal(session.deliver('toolu_1', RESULT('early')), false)
  const got = await within(session.awaitResult('toolu_1'))
  assert.deepEqual(got, RESULT('early'))
})

test('a handler that parks before its result is resolved by delivery', async () => {
  const session = new BridgeSession()
  session.expect(['toolu_1'])

  const parked = session.awaitResult('toolu_1')
  assert.equal(session.deliver('toolu_1', RESULT('late')), true)
  assert.deepEqual(await within(parked), RESULT('late'))
})

test('awaitingResults is true from the announcement alone', () => {
  const session = new BridgeSession()
  assert.equal(session.awaitingResults, false)

  // The window this covers is the whole bug: the calls have been reported to
  // the harness, and the child has dispatched none of them yet.
  session.expect(['toolu_1', 'toolu_2'])
  assert.equal(session.awaitingResults, true)
  assert.equal(session.outstanding.size, 0)
})

test('a round stays open until every announced call is answered', async () => {
  const session = new BridgeSession()
  session.expect(['toolu_1', 'toolu_2'])

  session.deliver('toolu_1', RESULT('one'))
  assert.equal(session.awaitingResults, true, 'one of two answered is still a live round')

  session.deliver('toolu_2', RESULT('two'))
  assert.equal(session.awaitingResults, false)

  // Both are still collectable by handlers that have not run yet.
  assert.deepEqual(await within(session.awaitResult('toolu_1')), RESULT('one'))
  assert.deepEqual(await within(session.awaitResult('toolu_2')), RESULT('two'))
})

test('close answers anything still parked rather than leaving it hanging', async () => {
  const session = new BridgeSession()
  session.expect(['toolu_1'])
  const parked = session.awaitResult('toolu_1')

  await within(session.close())
  const answer = await within(parked)
  assert.equal(answer.isError, true)
})

test('close returns promptly when the child never acknowledges the interrupt', async () => {
  const session = new BridgeSession()
  let aborted = false
  // A child that is alive but wedged: the control request is never answered.
  session.interrupt = () => new Promise(() => {})
  session.abort = () => { aborted = true }

  const started = process.hrtime.bigint()
  await within(session.close(), CLOSE_BUDGET_MS)
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

  assert.ok(elapsedMs < CLOSE_BUDGET_MS, `close took ${elapsedMs.toFixed(0)}ms`)
  assert.equal(aborted, true, 'the abort route runs when the interrupt does not land')
}, CLOSE_BUDGET_MS + TEST_TIMEOUT_MS)

test('dropping a stale session does not evict the one holding the key', async () => {
  const store = new SessionStore()
  const first = store.open('S')
  let firstClosed = false
  first.interrupt = async () => { firstClosed = true }

  // A second call takes the key; the first is now stale.
  const second = store.open('S')
  assert.equal(store.get('S'), second)

  // The stale one finishing must not take the live one's key with it.
  await within(store.drop('S', first))
  assert.equal(firstClosed, true, 'the stale session is still closed')
  assert.equal(store.get('S'), second, 'the live session keeps the key')
})

test('dropping the current holder releases the key', async () => {
  const store = new SessionStore()
  const session = store.open('S')
  await within(store.drop('S', session))
  assert.equal(store.get('S'), undefined)
})

test('a handler that registers after close is answered with the close text, not parked', async () => {
  const session = new BridgeSession()
  session.expect(['toolu_1'])
  const parked = session.awaitResult('toolu_1')
  await within(session.close())
  const answeredAtClose = await within(parked)

  const late = await within(session.awaitResult('toolu_2'))
  assert.deepEqual(late, answeredAtClose)
  assert.equal(late.isError, true)
  assert.equal(session.awaitingResults, false, 'a closed session expects nothing from the harness')
})

test('close ends the session before it waits on the child', async () => {
  const session = new BridgeSession()
  let acknowledge
  session.interrupt = () => new Promise(resolve => { acknowledge = resolve })

  const closing = session.close()
  // The interrupt is outstanding, so the child may still be dispatching calls.
  const late = await within(session.awaitResult('toolu_1'))
  assert.equal(late.isError, true)

  acknowledge()
  await within(closing)
})
