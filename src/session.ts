/**
 * One CLI query, held open across the harness calls that a tool round needs.
 *
 * THE SHAPE OF THE PROBLEM. Both sides drive tools, and they disagree about who
 * blocks. The harness treats a tool round as two calls: `stream()` ends with a
 * `tool-calls` finish, the harness runs the tools, and it calls `stream()` again
 * with the results appended to the messages. The CLI treats it as one call that
 * never ended: it invokes our MCP tool and its query sits blocked inside that
 * handler until the handler returns.
 *
 * So the query cannot be closed when the first `stream()` returns; it has to be
 * parked, with the MCP handler still awaiting, and resumed when the results
 * arrive on the next call. That is what this holds.
 *
 * A RESULT CAN ARRIVE BEFORE ITS HANDLER, and the two facts that follow from
 * that drive the whole design here. The harness answers a call the moment it
 * has the answer; the CLI dispatches its MCP calls when it gets to them, one
 * at a time. Neither order is guaranteed and both really happen.
 *
 *   1. Delivery is written into `delivered` when no handler is waiting yet, and
 *      `awaitResult` looks there first. Assuming an order here deadlocks the
 *      pair.
 *   2. What the round is waiting FOR is `expected`, not `outstanding`. Expected
 *      ids are recorded when the adapter reports the calls to the harness,
 *      which is a fact about what was said rather than a race against the
 *      child. Gating on the dispatched set instead loses every result whose
 *      handler had not run yet, and those results never come round again: the
 *      harness appends each one once.
 *
 * @module dsh-claude-bridge/session
 */

import type { McpResult } from './tools.ts'

/** One tool call the CLI made and the harness has not answered yet. */
type Waiter = (result: McpResult) => void

/**
 * Where a session is in its life. A closed session has been ended and takes no
 * further waiters, and it cannot carry a cancel guard, because the guard lives
 * only in the open state.
 */
type State =
  /** `unwatch` detaches the cancel guard, and is present only while one is armed. */
  | { kind: 'open'; unwatch?: () => void }
  | { kind: 'closed' }

/** What the CLI's handler is answered with once the harness has ended its call. */
const ended = (): McpResult => ({
  content: [{ type: 'text', text: 'the harness ended this call' }],
  isError: true,
})

/**
 * Longest to wait for a child to acknowledge an interrupt before abandoning it.
 *
 * `interrupt()` resolves on a matching control response, on a write failure, or
 * when the child exits. A child that is alive but wedged sends none of those,
 * and the await is on the path that every teardown runs through, so an
 * unbounded one takes `stream()` and `dispose()` down with it.
 */
const INTERRUPT_TIMEOUT_MS = 5_000

/** Resolve when `work` settles or when the timeout elapses, whichever is first. */
const withTimeout = async (work: Promise<void>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms)
    // A pending teardown timer must not be the reason the process stays up.
    timer.unref?.()
  })
  try {
    await Promise.race([work.catch(() => {}), expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class BridgeSession {
  private state: State = { kind: 'open' }
  /** Handlers parked inside the CLI's query, by tool-use id. */
  private readonly waiting = new Map<string, Waiter>()
  /** Results that arrived before the handler that wants them. */
  private readonly delivered = new Map<string, McpResult>()
  /** Tool-use ids the CLI has asked for and the harness has not yet answered. */
  readonly outstanding = new Set<string>()
  /**
   * Tool-use ids reported to the harness for the round now parked.
   *
   * This is the round's identity: it is written when the calls are announced,
   * so it does not depend on how far the child has got through dispatching
   * them. Emptied as each result lands.
   */
  readonly expected = new Set<string>()

  /** The live query, held so a later call can resume rather than restart it. */
  iterator: AsyncIterator<unknown> | undefined
  /** Ends the CLI child when this session is abandoned. */
  interrupt: (() => Promise<void>) | undefined
  /** Aborts the child directly, for the case where it is not answering. */
  abort: (() => void) | undefined
  /** Maps a tool name the CLI reported back to the harness's own. */
  toolNames: ((sdkName: string) => string) | undefined

  /** Record the calls just reported to the harness as this round's expected set. */
  expect(ids: Iterable<string>): void {
    for (const id of ids) this.expected.add(id)
  }

  /**
   * Wait for the harness to answer one call. Called from inside the MCP handler,
   * so this promise is what keeps the CLI's query parked.
   */
  awaitResult(toolUseId: string): Promise<McpResult> {
    // The child can dispatch a call after the harness has ended the round, in
    // the window while close() still waits on the interrupt. Parking it would
    // hold the query open for a result that is never coming.
    if (this.state.kind === 'closed') return Promise.resolve(ended())
    this.outstanding.add(toolUseId)
    const early = this.delivered.get(toolUseId)
    if (early !== undefined) {
      this.delivered.delete(toolUseId)
      this.outstanding.delete(toolUseId)
      return Promise.resolve(early)
    }
    return new Promise<McpResult>(resolve => { this.waiting.set(toolUseId, resolve) })
  }

  /**
   * Hand one result back to the CLI.
   *
   * @returns whether anything was waiting for it. A false here is not an error:
   *   it means the result outran the call, and it is held for the handler.
   */
  deliver(toolUseId: string, result: McpResult): boolean {
    const waiter = this.waiting.get(toolUseId)
    this.outstanding.delete(toolUseId)
    this.expected.delete(toolUseId)
    if (waiter === undefined) {
      this.delivered.set(toolUseId, result)
      return false
    }
    this.waiting.delete(toolUseId)
    waiter(result)
    return true
  }

  /**
   * Whether this session is mid tool round and expects results.
   *
   * Answered from what was announced, so it is already true in the window
   * between reporting a call and the child dispatching it.
   */
  get awaitingResults(): boolean {
    return this.expected.size > 0 || this.waiting.size > 0 || this.outstanding.size > 0
  }

  /**
   * Run `onCancel` when `signal` aborts, for as long as this round stays parked.
   *
   * The harness aborts one signal for a whole turn, and a tool round is the
   * stretch of that turn where no `stream()` is reading the child. Without this
   * the child sits idle until the next prompt or shutdown.
   */
  watchCancel(signal: AbortSignal | undefined, onCancel: () => void): void {
    if (this.state.kind === 'closed' || signal === undefined) return
    this.unwatchCancel()
    // A cancel that landed before the guard was armed will not fire again.
    if (signal.aborted) { onCancel(); return }
    signal.addEventListener('abort', onCancel, { once: true })
    this.state = { kind: 'open', unwatch: () => signal.removeEventListener('abort', onCancel) }
  }

  /** Disarm the cancel guard, as when the parked round resumes. */
  unwatchCancel(): void {
    if (this.state.kind !== 'open') return
    this.state.unwatch?.()
    this.state = { kind: 'open' }
  }

  /** End the CLI child and drop everything parked on it. */
  async close(): Promise<void> {
    // Closed first, before any await: the child may dispatch calls while the
    // interrupt below is outstanding, and they must be answered, not parked.
    this.unwatchCancel()
    this.state = { kind: 'closed' }
    // Anything still parked is answered rather than left hanging: an unresolved
    // MCP handler keeps the child alive and the interrupt below never lands.
    for (const [id, waiter] of this.waiting) {
      waiter(ended())
      this.waiting.delete(id)
    }
    this.waiting.clear()
    this.delivered.clear()
    this.outstanding.clear()
    this.expected.clear()
    const stop = this.interrupt
    const kill = this.abort
    this.interrupt = undefined
    this.abort = undefined
    this.iterator = undefined
    if (stop !== undefined) await withTimeout(stop(), INTERRUPT_TIMEOUT_MS)
    // Whether the interrupt landed or timed out, the child is not wanted. Abort
    // is the one teardown that does not need the child's cooperation.
    kill?.()
  }
}

/** Sessions by harness session id, so one conversation keeps one CLI query. */
export class SessionStore {
  private readonly sessions = new Map<string, BridgeSession>()

  get(key: string): BridgeSession | undefined {
    return this.sessions.get(key)
  }

  /** Take the key for a new session, returning it. Any prior holder is the caller's to close. */
  open(key: string): BridgeSession {
    const session = new BridgeSession()
    this.sessions.set(key, session)
    return session
  }

  /**
   * Close one session and release its key.
   *
   * IDENTITY, NOT JUST THE KEY. A second call can arrive on a session id that
   * already has a live query, and when it does the two overlap under one key.
   * Removing by key alone lets whichever finishes first evict the other's live
   * session and interrupt a child that is still mid-answer, so `session` is
   * checked against the current holder before the key is released.
   */
  async drop(key: string, session?: BridgeSession): Promise<void> {
    const held = this.sessions.get(key)
    const target = session ?? held
    if (target === undefined) return
    if (held === target) this.sessions.delete(key)
    await target.close()
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(key => this.drop(key)))
  }
}
