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
 * A RESULT CAN ARRIVE BEFORE ITS HANDLER. The harness may deliver a result
 * before the CLI has got round to invoking the tool, so delivery writes into
 * `delivered` and the handler checks there first rather than assuming it will
 * be the one waiting. Assuming an order here deadlocks the pair.
 *
 * @module dsh-claude-bridge/session
 */

import type { McpResult } from './tools.ts'

/** One tool call the CLI made and the harness has not answered yet. */
type Waiter = (result: McpResult) => void

export class BridgeSession {
  /** Handlers parked inside the CLI's query, by tool-use id. */
  private readonly waiting = new Map<string, Waiter>()
  /** Results that arrived before the handler that wants them. */
  private readonly delivered = new Map<string, McpResult>()
  /** Tool-use ids the CLI has asked for and the harness has not yet answered. */
  readonly outstanding = new Set<string>()

  /** The live query, held so a later call can resume rather than restart it. */
  iterator: AsyncIterator<unknown> | undefined
  /** Ends the CLI child when this session is abandoned. */
  interrupt: (() => Promise<void>) | undefined
  /** Maps a tool name the CLI reported back to the harness's own. */
  toolNames: ((sdkName: string) => string) | undefined

  /**
   * Wait for the harness to answer one call. Called from inside the MCP handler,
   * so this promise is what keeps the CLI's query parked.
   */
  awaitResult(toolUseId: string): Promise<McpResult> {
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
    if (waiter === undefined) {
      this.delivered.set(toolUseId, result)
      return false
    }
    this.waiting.delete(toolUseId)
    waiter(result)
    return true
  }

  /** Whether this session is mid tool round and expects results. */
  get awaitingResults(): boolean {
    return this.waiting.size > 0 || this.outstanding.size > 0
  }

  /** End the CLI child and drop everything parked on it. */
  async close(): Promise<void> {
    // Anything still parked is answered rather than left hanging: an unresolved
    // MCP handler keeps the child alive and the interrupt below never lands.
    for (const [id, waiter] of this.waiting) {
      waiter({ content: [{ type: 'text', text: 'the harness ended this call' }], isError: true })
      this.waiting.delete(id)
    }
    this.waiting.clear()
    this.delivered.clear()
    this.outstanding.clear()
    const stop = this.interrupt
    this.interrupt = undefined
    this.iterator = undefined
    if (stop !== undefined) await stop().catch(() => {})
  }
}

/** Sessions by harness session id, so one conversation keeps one CLI query. */
export class SessionStore {
  private readonly sessions = new Map<string, BridgeSession>()

  get(key: string): BridgeSession | undefined {
    return this.sessions.get(key)
  }

  open(key: string): BridgeSession {
    const session = new BridgeSession()
    this.sessions.set(key, session)
    return session
  }

  async drop(key: string): Promise<void> {
    const session = this.sessions.get(key)
    if (session === undefined) return
    this.sessions.delete(key)
    await session.close()
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(key => this.drop(key)))
  }
}
