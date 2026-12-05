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
import { getEventListeners } from 'node:events'
import { BridgeSession, SessionStore, UserInput } from '../src/session.ts'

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

  // The harness answered before the child got round to asking.
  assert.equal(session.deliver('toolu_1', RESULT('early')), false)
  const got = await within(session.awaitResult('toolu_1'))
  assert.deepEqual(got, RESULT('early'))
})

test('a handler that parks before its result is resolved by delivery', async () => {
  const session = new BridgeSession()

  const parked = session.awaitResult('toolu_1')
  assert.equal(session.deliver('toolu_1', RESULT('late')), true)
  assert.deepEqual(await within(parked), RESULT('late'))
})

test('a session with no tool server names a tool as the CLI reported it', () => {
  assert.equal(new BridgeSession().toolNames('mcp__harness-tools__alpha'), 'mcp__harness-tools__alpha')
})

test('kill() aborts the child at once and a killed session is no longer alive', () => {
  const session = new BridgeSession()
  let aborts = 0
  session.abort = () => { aborts += 1 }
  assert.equal(session.alive, true, 'a live child takes the results')

  session.kill()
  assert.equal(aborts, 1)
  assert.equal(session.alive, false, 'results for a dead child start a fresh query')
})

test('kill() on a session whose child has no abort route only marks it', () => {
  const session = new BridgeSession()
  session.kill()
  assert.equal(session.alive, false)
})

test('the results of a round are collectable by handlers that have not run yet', async () => {
  const session = new BridgeSession()

  session.deliver('toolu_1', RESULT('one'))
  session.deliver('toolu_2', RESULT('two'))

  assert.deepEqual(await within(session.awaitResult('toolu_1')), RESULT('one'))
  assert.deepEqual(await within(session.awaitResult('toolu_2')), RESULT('two'))
})

test('close answers anything still parked rather than leaving it hanging', async () => {
  const session = new BridgeSession()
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
  const parked = session.awaitResult('toolu_1')
  await within(session.close())
  const answeredAtClose = await within(parked)

  const late = await within(session.awaitResult('toolu_2'))
  assert.deepEqual(late, answeredAtClose)
  assert.equal(late.isError, true)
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

test('close answers a parked handler before it waits on the child, so a child that never acknowledges does not delay it', async () => {
  const session = new BridgeSession()
  let acknowledge
  session.interrupt = () => new Promise(resolve => { acknowledge = resolve })
  const parked = session.awaitResult('toolu_1')

  const closing = session.close()
  const answer = await within(parked)
  assert.equal(answer.isError, true, 'a handler parked before close began is answered while the interrupt is still unacknowledged')

  acknowledge()
  await within(closing)
})

/** A child as the session sees it: counts the interrupts and aborts it is given. */
const fakeChild = session => {
  const child = { interrupts: 0, aborts: 0 }
  session.interrupt = async () => { child.interrupts += 1 }
  session.abort = () => { child.aborts += 1 }
  return child
}

const abortListeners = signal => getEventListeners(signal, 'abort').length

/** A session as the adapter leaves it between two stream() calls: parked on one call, watching the turn's signal. */
const parkedSession = (store, key, toolUseId, signal) => {
  const session = store.open(key)
  const child = fakeChild(session)
  const handler = session.awaitResult(toolUseId)
  session.watchCancel(signal, () => {})
  return { session, child, handler }
}

test('closeAll ends every session once, parked or generating: children stopped, handlers answered, keys freed, listeners released', async () => {
  const store = new SessionStore()
  const turn = new AbortController()
  const parked = parkedSession(store, 'parked', 'toolu_P', turn.signal)
  const generating = store.open('generating')
  const generatingChild = fakeChild(generating)
  assert.equal(abortListeners(turn.signal), 1, 'the parked session watches the turn')

  await within(store.closeAll())

  assert.deepEqual(
    { parked: [parked.child.interrupts, parked.child.aborts], generating: [generatingChild.interrupts, generatingChild.aborts] },
    { parked: [1, 1], generating: [1, 1] },
    'each child is interrupted and aborted exactly once',
  )
  const answer = await within(parked.handler)
  assert.equal(answer.isError, true, 'the call the parked child was blocked on is answered, not stranded')
  assert.equal(abortListeners(turn.signal), 0, 'no abort listener outlives the plugin')
  assert.equal(store.get('parked'), undefined)
  assert.equal(store.get('generating'), undefined)
})

test('a claim is good only while it is the newest for its key and until it is redeemed, and closeAll voids every claim', async () => {
  const store = new SessionStore()
  const older = store.claim('S')
  const newer = store.claim('S')
  const elsewhere = store.claim('T')

  assert.equal(store.redeem('S', older), false, 'a newer claim for the key replaced it')
  assert.equal(store.redeem('S', newer), true)
  assert.equal(store.redeem('S', newer), false, 'a claim is spent once redeemed')

  await within(store.closeAll())
  assert.equal(store.redeem('T', elsewhere), false, 'a claim made before closeAll is void after it')
  assert.equal(store.redeem('T', store.claim('T')), true, 'the store takes claims again after closeAll')
})

test('a key reports the close in flight on it until the dropped session has ended, and a stale drop does not hold the key', async () => {
  const store = new SessionStore()
  assert.equal(store.pendingClose('S'), undefined, 'nothing is closing on a key nobody dropped')

  const session = store.open('S')
  let release
  session.interrupt = () => new Promise(resolve => { release = resolve })

  const dropping = store.drop('S')
  const pending = store.pendingClose('S')
  assert.notEqual(pending, undefined, 'the close is reported as soon as the drop starts')
  let ended = false
  const watching = pending.then(() => { ended = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.get('S'), undefined, 'the key is empty at once')
  assert.equal(ended, false, 'the dropped session is still being interrupted')

  release()
  await within(Promise.all([dropping, watching]))
  assert.equal(store.pendingClose('S'), undefined, 'nothing is closing once the session has ended')

  const stale = new BridgeSession()
  let releaseStale
  stale.interrupt = () => new Promise(resolve => { releaseStale = resolve })
  const live = store.open('S')
  const staleDrop = store.drop('S', stale)
  assert.equal(store.pendingClose('S'), undefined, 'a stale session ending is not the key being closed')
  assert.equal(store.get('S'), live, 'the live session keeps the key')
  releaseStale()
  await within(staleDrop)
})

test('a close that ends while a newer close is in flight on the key leaves the newer one reported', async () => {
  const store = new SessionStore()
  const older = store.open('S')
  let releaseOlder
  older.interrupt = () => new Promise(resolve => { releaseOlder = resolve })
  const olderDrop = store.drop('S')

  const newer = store.open('S')
  let releaseNewer
  newer.interrupt = () => new Promise(resolve => { releaseNewer = resolve })
  const newerDrop = store.drop('S')
  const pending = store.pendingClose('S')
  assert.notEqual(pending, undefined)

  releaseOlder()
  await within(olderDrop)
  assert.equal(store.pendingClose('S'), pending, 'the older close ending does not clear the record of the newer one')

  releaseNewer()
  await within(newerDrop)
  assert.equal(store.pendingClose('S'), undefined, 'nothing is closing once the newer session has ended')
})

test('closeAll answers every parked handler of a session, the dispatched call and the one the child has yet to ask for', async () => {
  const store = new SessionStore()
  const session = store.open('S')
  fakeChild(session)
  const dispatched = session.awaitResult('toolu_1')

  await within(store.closeAll())

  assert.equal((await within(dispatched)).isError, true)
  const late = await within(session.awaitResult('toolu_2'))
  assert.equal(late.isError, true, 'the call that arrives after teardown is answered at once, not parked')
})

test('closeAll is safe to repeat and to run on an empty store: no child is ended twice', async () => {
  const store = new SessionStore()
  await within(store.closeAll())

  const session = store.open('S')
  const child = fakeChild(session)
  await within(store.closeAll())
  await within(store.closeAll())
  assert.deepEqual([child.interrupts, child.aborts], [1, 1])
})

test('a session closed by closeAll and then dropped by its own finishing stream is not ended a second time', async () => {
  const store = new SessionStore()
  const session = store.open('S')
  const child = fakeChild(session)

  await within(store.closeAll())
  // The stream that was reading this child wakes up when the child dies and drops the session it holds.
  await within(store.drop('S', session))

  assert.deepEqual([child.interrupts, child.aborts], [1, 1])
})

test('a child that refuses the interrupt does not keep closeAll from ending the others', async () => {
  const store = new SessionStore()
  const refusing = store.open('refusing')
  let refusingAborted = false
  refusing.interrupt = () => Promise.reject(new Error('the control request failed'))
  refusing.abort = () => { refusingAborted = true }
  const healthy = store.open('healthy')
  const child = fakeChild(healthy)

  await within(store.closeAll())

  assert.equal(refusingAborted, true, 'the abort route runs when the interrupt fails')
  assert.deepEqual([child.interrupts, child.aborts], [1, 1])
})

test('closing a parked session releases its abort listener, so a later abort of the turn ends nothing twice', async () => {
  const store = new SessionStore()
  const turn = new AbortController()
  const { child } = parkedSession(store, 'S', 'toolu_P', turn.signal)

  await within(store.closeAll())
  assert.equal(abortListeners(turn.signal), 0)
  turn.abort()
  assert.deepEqual([child.interrupts, child.aborts], [1, 1])
})

test('dropping a key nobody holds does nothing, and leaves the sessions that are held alone', async () => {
  const store = new SessionStore()
  const held = store.open('held')
  const child = fakeChild(held)

  await within(store.drop('nobody'))

  assert.equal(store.get('held'), held)
  assert.deepEqual([child.interrupts, child.aborts], [0, 0])
})

/**
 * A child that speaks when told to. Like the SDK's generator, a second `next()` made while the first is
 * unanswered queues behind it, so every extra pull is a message somebody would not receive.
 */
const scriptedChild = () => {
  const spoken = []
  const pending = []
  const child = {
    nexts: 0,
    iterator: {
      next: () => {
        child.nexts += 1
        if (spoken.length > 0) return Promise.resolve({ done: false, value: spoken.shift() })
        return new Promise((resolve, reject) => pending.push({ resolve, reject }))
      },
    },
    say: value => {
      const waiter = pending.shift()
      if (waiter === undefined) spoken.push(value)
      else waiter.resolve({ done: false, value })
    },
    end: () => { for (const waiter of pending.splice(0)) waiter.resolve({ done: true, value: undefined }) },
    fail: error => { for (const waiter of pending.splice(0)) waiter.reject(error) },
  }
  return child
}

const sessionOver = child => {
  const session = new BridgeSession()
  session.iterator = child.iterator
  return session
}

const BEAT = 'beat'
const isBeat = message => message === BEAT

test('a session with no child hands out no reading, and one whose child was closed under a reader still lets it hold', async () => {
  assert.equal(new BridgeSession().startReading(), undefined)

  const child = scriptedChild()
  const session = sessionOver(child)
  const reading = session.startReading()
  await within(session.close())

  assert.equal(session.holds(reading), true, 'a reader winds down on its own, as it did before readings')
  assert.equal(session.startReading(), undefined, 'nobody new may start reading a closed session')
})

test('a new reading supersedes the old one at once: its pending read ends, and it reads nothing more', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  const older = session.startReading()
  const pending = session.read(older)

  const newest = session.startReading()

  assert.equal(await within(pending), undefined, 'the superseded read has to end, not wait on the child')
  assert.deepEqual([session.holds(older), session.holds(newest)], [false, true])
  assert.equal(await within(session.read(older)), undefined, 'a superseded reader cannot pull again')
  assert.equal(child.nexts, 1)
})

test('the message a superseded reader was waiting for goes to the newest reader, from the same pull', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  const older = session.startReading()
  const pendingOlder = session.read(older)
  const newest = session.startReading()
  const pendingNewest = session.read(newest)

  child.say('first')

  assert.deepEqual(await within(pendingNewest), { done: false, value: 'first' })
  assert.equal(await within(pendingOlder), undefined)
  assert.equal(child.nexts, 1, 'a second pull would have queued behind the first and lost a message')
  assert.equal(session.accept(newest), true)

  const following = session.read(newest)
  child.say('second')
  assert.deepEqual(await within(following), { done: false, value: 'second' })
  assert.equal(child.nexts, 2)
})

test('a reader superseded after its read resolved cannot accept the message, and it stays for the newest reader', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  const older = session.startReading()
  const pending = session.read(older)
  child.say('late')
  assert.deepEqual(await within(pending), { done: false, value: 'late' })

  const newest = session.startReading()

  assert.equal(session.accept(older), false, 'the older reader may not take what the newest is owed')
  assert.deepEqual(await within(session.read(newest)), { done: false, value: 'late' })
  assert.equal(session.accept(newest), true)
  assert.equal(child.nexts, 1)
})

test('closing the session ends the read a reader is waiting on at once, without waiting for the child to end', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  const reading = session.startReading()
  const pending = session.read(reading)

  const closing = session.close()

  assert.equal(await within(pending), undefined, 'the child has said nothing and has not ended, and the read must still end')
  await within(closing)
  assert.equal(child.nexts, 1)
})

test('a reader between reads when its session closes gets nothing more from the child', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  const reading = session.startReading()
  const first = session.read(reading)
  child.say('one')
  assert.deepEqual(await within(first), { done: false, value: 'one' })
  assert.equal(session.accept(reading), true)

  await within(session.close())

  assert.equal(await within(session.read(reading)), undefined, 'a closed session hands out nothing')
  assert.equal(child.nexts, 1, 'the closed child was not pulled again')
})

test('a parked session whose child ends or dies while nothing reads it is no longer alive', async () => {
  const endings = [['ends', child => child.end()], ['dies', child => child.fail(new Error('Claude Code process terminated by signal SIGKILL'))]]
  for (const [way, end] of endings) {
    const child = scriptedChild()
    const session = sessionOver(child)
    session.watchParked(isBeat)
    assert.equal(session.alive, true, 'a silent child is waiting for the results')

    end(child)
    await Promise.resolve()

    assert.equal(session.alive, false, `results for a child that ${way} start a fresh query`)
    assert.equal(child.nexts, 1, 'one look at the silence')
  }
})

test('a message the child sends while parked is kept for the reader from the same pull, and the session stays alive', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  session.watchParked(isBeat)

  child.say('early')
  await Promise.resolve()
  assert.equal(session.alive, true, 'a child that speaks is not one that ended')

  const reading = session.startReading()
  assert.deepEqual(await within(session.read(reading)), { done: false, value: 'early' })
  assert.equal(child.nexts, 1, 'the reader took the watch\'s message instead of pulling again')
  assert.equal(session.accept(reading), true)

  child.say('late')
  assert.deepEqual(await within(session.read(reading)), { done: false, value: 'late' })
  assert.equal(child.nexts, 2, 'the message was handed over once: the next read is a new pull')
})

test('a child that ends after a reader took over is that reader\'s to report, not the session\'s', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  session.watchParked(isBeat)

  const reading = session.startReading()
  const pending = session.read(reading)
  child.end()

  assert.deepEqual(await within(pending), { done: true, value: undefined })
  assert.equal(session.alive, true, 'the reader, not the watch, answers for what the child did')
  assert.equal(child.nexts, 1)
})

test('a session with no child, or one that was closed, watches nothing', async () => {
  new BridgeSession().watchParked(isBeat)

  const child = scriptedChild()
  const session = sessionOver(child)
  await within(session.close())
  session.watchParked(isBeat)
  assert.equal(child.nexts, 0)
})

test('a parked session keeps watching past heartbeats and finds the end that follows them', async () => {
  const endings = [['ends', child => child.end()], ['dies', child => child.fail(new Error('Claude Code process terminated by signal SIGKILL'))]]
  for (const [way, end] of endings) {
    const child = scriptedChild()
    const session = sessionOver(child)
    session.watchParked(isBeat)

    child.say(BEAT)
    await Promise.resolve()
    child.say(BEAT)
    await Promise.resolve()
    assert.equal(session.alive, true, 'heartbeats are not an end')
    assert.equal(child.nexts, 3, 'the watch looked again after each heartbeat')

    end(child)
    await Promise.resolve()

    assert.equal(session.alive, false, `a child that ${way} after its heartbeats is found`)
    assert.equal(child.nexts, 3)
  }
})

test('a parked session stops watching at the first message that is not a heartbeat, and leaves it for the reader', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  session.watchParked(isBeat)

  child.say(BEAT)
  await Promise.resolve()
  child.say('early')
  await Promise.resolve()
  child.say(BEAT)
  child.end()
  await Promise.resolve()
  assert.equal(child.nexts, 2, 'the watch pulled no further than the message the reader must see')

  const reading = session.startReading()
  assert.deepEqual(await within(session.read(reading)), { done: false, value: 'early' })
  assert.equal(session.accept(reading), true)
  assert.equal(child.nexts, 2)
  assert.deepEqual(await within(session.read(reading)), { done: false, value: BEAT })
  assert.equal(session.alive, true, 'the end behind a message is the reader\'s to find')
})

test('a reader that starts while the watch holds a heartbeat gets that heartbeat from the same pull, and the watch looks no further', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  session.watchParked(isBeat)

  child.say(BEAT)
  const reading = session.startReading()
  await Promise.resolve()
  assert.equal(child.nexts, 1, 'the reader owns the pull from here on, so the watch does not look again')
  assert.deepEqual(await within(session.read(reading)), { done: false, value: BEAT })
  assert.equal(child.nexts, 1)
})

test('a session closed while the watch holds a heartbeat does not look at its child again', async () => {
  const child = scriptedChild()
  const session = sessionOver(child)
  session.watchParked(isBeat)

  child.say(BEAT)
  await within(session.close())
  assert.equal(child.nexts, 1)
})

const INPUT = text => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null })

test('an input stream hands out the messages written to it in order, whether they were written before or after the read', async () => {
  const input = new UserInput()
  const reader = input[Symbol.asyncIterator]()
  input.write(INPUT('first'))
  input.write(INPUT('second'))
  assert.equal((await within(reader.next())).value.message.content[0].text, 'first')
  assert.equal((await within(reader.next())).value.message.content[0].text, 'second')

  const waiting = reader.next()
  input.write(INPUT('third'))
  assert.equal((await within(waiting)).value.message.content[0].text, 'third')
})

test('ending the input stream releases a read that waits and drops what was not read, and a write after the end is lost', async () => {
  const input = new UserInput()
  const reader = input[Symbol.asyncIterator]()
  const waiting = reader.next()
  input.end()
  assert.deepEqual(await within(waiting), { value: undefined, done: true })

  input.write(INPUT('late'))
  assert.deepEqual(await within(reader.next()), { value: undefined, done: true })

  const unread = new UserInput()
  unread.write(INPUT('never read'))
  unread.end()
  assert.deepEqual(await within(unread[Symbol.asyncIterator]().next()), { value: undefined, done: true })
})

test('ending the input stream with no read waiting is harmless, and the SDK returning from its read ends the stream too', async () => {
  const input = new UserInput()
  input.end()
  const reader = input[Symbol.asyncIterator]()
  assert.deepEqual(await within(reader.next()), { value: undefined, done: true })

  const returned = new UserInput()
  const returning = returned[Symbol.asyncIterator]()
  assert.deepEqual(await within(returning.return()), { value: undefined, done: true })
  returned.write(INPUT('after return'))
  assert.deepEqual(await within(returning.next()), { value: undefined, done: true })
})

test('a handler the child has asked for is taken, whether its result was waiting or not, and one it never asked for is not', async () => {
  const session = new BridgeSession()
  session.deliver('toolu_1', RESULT('early'))
  assert.equal(session.taken.has('toolu_1'), false, 'a delivered result is not a call the child asked for')

  await within(session.awaitResult('toolu_1'))
  const parked = session.awaitResult('toolu_2')
  assert.deepEqual([...session.taken], ['toolu_1', 'toolu_2'])
  session.deliver('toolu_2', RESULT('late'))
  await within(parked)
  assert.equal(session.taken.has('toolu_3'), false)
})

test('a call that arrives after close is not taken: nothing will answer it with a result', async () => {
  const session = new BridgeSession()
  await within(session.close())
  await within(session.awaitResult('toolu_1'))
  assert.equal(session.taken.has('toolu_1'), false)
})

test('the calls the child answered itself are kept as they are noted, and none is answered twice', () => {
  const session = new BridgeSession()
  session.noteAnswered(['toolu_1'])
  session.noteAnswered(['toolu_1', 'toolu_2'])
  assert.deepEqual([...session.answered], ['toolu_1', 'toolu_2'])
})

test('a session is alive until it is killed or closed, and closing it ends its input stream', async () => {
  const session = new BridgeSession()
  assert.equal(session.alive, true)
  const reader = session.input[Symbol.asyncIterator]()
  const waiting = reader.next()

  await within(session.close())
  assert.equal(session.alive, false)
  assert.deepEqual(await within(waiting), { value: undefined, done: true }, 'the CLI is told its input is over')
})
